//! `bun test --cache`: the key of a test file's cached result, and the results stored under it.
//!
//! The key has three parts, each usable without the next:
//! - `FileDeps`: what a test file depends on. It knows nothing of flags or of Bun itself.
//! - `global_key`: what every file of the run shares (the Bun build, the flags that change how a test runs,
//!   the lockfile, bunfig, the preloads, the `.env` files and the environment variables that are tracked).
//! - `file_key`: both, hashed, with the configuration files above the modules and the snapshot file.
//!
//! A file whose inputs cannot all be named has no key: it runs every time and is never stored.
//!
//! No absolute path is hashed, so a copy of the project elsewhere has the same keys.
//!
//! `Cache` is one run's view of the directory: `replay_hits` before the files run, `after_file` after each one.

use core::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use bstr::BStr;

use bun_collections::StringHashMap;
use bun_core::{Global, Output, env, env_var, strings};
use bun_io::Write as _;
use bun_jsc::runtime_transpiler_cache::RuntimeTranspilerCache;
use bun_jsc::virtual_machine::VirtualMachine;
use bun_paths::Path;
use bun_ptr::Interned;
use bun_resolver::fs::FileSystem;
use bun_sha_hmac::SHA256;

use crate::Command;
use crate::cli::test::module_graph_scan::{ContentHash, Contents, ModuleGraphScan, Untracked};
use crate::cli::test::parallel::runner::execution_flags;
use crate::cli::test_command::{CommandLineReporter, find_files_of_preloads};
use crate::test_runner::jest::Summary;
use crate::test_runner::snapshot::snapshot_file_path_of;

pub(crate) type Key = [u8; SHA256::DIGEST];

/// Bump when what is hashed, or how, changes.
const KEY_FORMAT: &[u8] = b"bun-test-cache v2";
const DEFAULT_SUBDIR: &[u8] = b"@test@";

/// The subdirectory of the cache directory. Bump with `ENTRY_FORMAT`.
const ENTRIES_SUBDIR: &[u8] = b"v1";
const ENTRY_FORMAT: &[u8] = b"bun-test-cache-entry 1";
/// The last line of an entry: one that lacks it was cut short.
const ENTRY_END: &[u8] = b"end";

/// The first directory, from the project up, that has one of these has the versions of what `node_modules` holds.
const LOCKFILES: [&[u8]; 5] = [
    b"bun.lock",
    b"bun.lockb",
    b"package-lock.json",
    b"yarn.lock",
    b"pnpm-lock.yaml",
];
const PACKAGE_JSON: &[u8] = b"package.json";
/// What the resolver reads in each directory from a module up to the root.
const CONFIG_FILES: [&[u8]; 3] = [PACKAGE_JSON, b"tsconfig.json", b"jsconfig.json"];

/// The environment variables whose values are in every key. `[test] cacheEnv` adds to them.
const TRACKED_ENV: [&[u8]; 6] = [
    b"NODE_ENV",
    b"TZ",
    b"CI",
    b"LANG",
    b"FORCE_COLOR",
    b"NO_COLOR",
];
const TRACKED_ENV_PREFIXES: [&[u8]; 3] = [b"LC_", b"BUN_", b"NODE_"];
/// Where the cache is and whether it explains itself say nothing of a result.
const UNTRACKED_ENV: [&[u8]; 2] = [b"BUN_TEST_CACHE_DIR", b"BUN_DEBUG_TEST_CACHE"];

/// Why a file has no key, for `BUN_DEBUG_TEST_CACHE`.
type Uncacheable = String;

/// `--cache`, `--no-cache` or `[test] cache`. A `--parallel` worker has no cache: its coordinator does.
fn is_requested(ctx: &Command::ContextData) -> bool {
    ctx.test_options.cache == Some(true) && !ctx.test_options.test_worker
}

/// Why this run neither reads nor writes the cache, although it was asked to.
///
/// Either a cached file would lack what the run is for (coverage, a report, a profile, a debugger), or a pass
/// of this run says nothing of the next (a random order), or the mode has no cache yet.
fn bypass_reason(ctx: &Command::ContextData, vm: &VirtualMachine) -> Option<&'static str> {
    use bun_options_types::context::HotReload;
    let (opts, runtime) = (&ctx.test_options, &ctx.runtime_options);
    let reasons = [
        (
            crate::cli::run_compiled::is_requested(ctx)
                || crate::cli::run_compiled::runs_compiled_code(),
            "--aot",
        ),
        (opts.coverage.enabled, "--coverage"),
        (opts.update_snapshots, "--update-snapshots"),
        (opts.repeat_count > 1, "--rerun-each"),
        (opts.randomize && opts.seed_is_drawn, "--randomize"),
        (opts.parallel > 0, "--parallel"),
        (
            opts.reporters.junit || opts.reporter_outfile.is_some(),
            "--reporter",
        ),
        (
            ctx.debug.hot_reload != HotReload::None || ctx.debug.watch_flag,
            "--watch",
        ),
        // The flag itself is gone from `ctx`: the VM took it.
        (vm.is_inspector_enabled(), "--inspect"),
        (
            runtime.cpu_prof.enabled || runtime.heap_prof.enabled,
            "--cpu-prof",
        ),
    ];
    (reasons.iter()).find_map(|&(applies, flag)| applies.then_some(flag))
}

/// `None`: there is nowhere to cache, or `BUN_TEST_CACHE_DIR` is `""` or `0`.
fn cache_dir() -> Option<Path> {
    match env_var::BUN_TEST_CACHE_DIR.get() {
        Some(dir) if dir.is_empty() || dir == b"0" => None,
        Some(dir) => Some(Path::resolve(&[
            FileSystem::get().top_level_dir(),
            &bun_paths::portable::from_portable(dir),
        ])),
        None => RuntimeTranspilerCache::global_cache_subdir(DEFAULT_SUBDIR),
    }
}

/// Every field is prefixed with its length, so no two lists of fields hash the same bytes.
struct KeyHasher(SHA256);

impl KeyHasher {
    fn new() -> Self {
        Self(SHA256::init())
    }

    fn count(&mut self, n: u64) {
        self.0.update(&n.to_le_bytes());
    }

    fn field(&mut self, bytes: &[u8]) {
        self.count(bytes.len() as u64);
        self.0.update(bytes);
    }

    /// A file that is not there is not an empty one.
    fn file(&mut self, name: &[u8], contents: Option<&ContentHash>) {
        self.field(name);
        match contents {
            Some(hash) => self.field(hash),
            None => self.count(u64::MAX),
        }
    }

    /// Ends a list: no field is this long.
    fn end(&mut self) {
        self.count(u64::MAX - 1);
    }

    fn finish(mut self) -> Key {
        let mut key: Key = [0; SHA256::DIGEST];
        self.0.r#final(&mut key);
        key
    }
}

fn relative_to_root(top_level_dir: &[u8], path: &[u8]) -> Box<[u8]> {
    Path::relative(top_level_dir, path)
        .into_portable()
        .to_vec()
        .into_boxed_slice()
}

/// `Ok(None)`: no file is there.
fn hash_file(path: &[u8]) -> bun_sys::Result<Option<ContentHash>> {
    use bun_sys::E;
    match bun_sys::stat(&Path::from(path)) {
        // Reading a FIFO would wait for its writer.
        Ok(stat) if !bun_sys::is_regular_file(stat.st_mode as _) => return Ok(None),
        Ok(_) => {}
        Err(err) if matches!(err.get_errno(), E::ENOENT | E::ENOTDIR) => return Ok(None),
        Err(err) => return Err(err),
    }
    let contents = bun_sys::File::read_from(bun_sys::Fd::cwd(), path)?;
    let mut hash: ContentHash = [0; SHA256::DIGEST];
    SHA256::hash(&contents, &mut hash);
    Ok(Some(hash))
}

/// The files outside the module graph that the keys of a run hash, each read once.
struct Inputs<'a> {
    vm: &'a VirtualMachine,
    top_level_dir: &'a [u8],
    /// By absolute path. `None`: no file is there.
    files: HashMap<Box<[u8]>, Option<ContentHash>>,
    /// By directory: the `CONFIG_FILES` in it, and the files that those extend, there or not.
    configs: HashMap<Box<[u8]>, Rc<[Box<[u8]>]>>,
}

impl<'a> Inputs<'a> {
    fn new(vm: &'a VirtualMachine, top_level_dir: &'a [u8]) -> Self {
        Inputs {
            vm,
            top_level_dir,
            files: HashMap::new(),
            configs: HashMap::new(),
        }
    }

    fn relative(&self, path: &[u8]) -> Box<[u8]> {
        relative_to_root(self.top_level_dir, path)
    }

    fn file(&mut self, path: &[u8]) -> Result<Option<ContentHash>, Uncacheable> {
        if let Some(known) = self.files.get(path) {
            return Ok(*known);
        }
        let hash = hash_file(path).map_err(|err| {
            format!(
                "cannot read {}: {}",
                BStr::new(&self.relative(path)),
                BStr::new(err.name())
            )
        })?;
        self.files.insert(path.into(), hash);
        Ok(hash)
    }

    fn tsconfig_extends_chain(&self, tsconfig: &[u8]) -> Vec<Box<[u8]>> {
        let mut unread_log = bun_ast::Log::init();
        // SAFETY: the resolver and `unread_log` outlive the guard.
        let _log_scope = unsafe {
            bun_resolver::Resolver::scoped_log(
                &raw mut (*self.vm.transpiler.as_ptr()).resolver,
                core::ptr::NonNull::from(&mut unread_log),
            )
        };
        (self.vm.transpiler)
            .with_mut(|transpiler| transpiler.resolver.tsconfig_extends_chain(tsconfig))
    }

    fn configs_in(&mut self, dir: &[u8]) -> Result<Rc<[Box<[u8]>]>, Uncacheable> {
        if let Some(known) = self.configs.get(dir) {
            return Ok(Rc::clone(known));
        }
        let mut found: Vec<Box<[u8]>> = Vec::new();
        for name in CONFIG_FILES {
            let path = Path::from_parts(&[dir, name]);
            if self.file(path.as_bytes())?.is_none() {
                continue;
            }
            found.push(path.as_bytes().into());
            if name != PACKAGE_JSON {
                found.extend(self.tsconfig_extends_chain(path.as_bytes()));
            }
        }
        let found: Rc<[Box<[u8]>]> = found.into();
        self.configs.insert(dir.into(), Rc::clone(&found));
        Ok(found)
    }

    /// What the resolver and the transpiler read to load the modules in `dirs`: the package.json, tsconfig.json
    /// and jsconfig.json of each directory from theirs up to the root, with what those extend. Sorted, and
    /// relative to the project root.
    fn config_files(&mut self, dirs: &BTreeSet<Box<[u8]>>) -> Result<Vec<ConfigFile>, Uncacheable> {
        let mut paths: BTreeSet<Box<[u8]>> = BTreeSet::new();
        let mut visited: BTreeSet<&[u8]> = BTreeSet::new();
        for dir in dirs {
            for ancestor in bun_paths::ancestors(&**dir) {
                // So were the directories above it.
                if !visited.insert(ancestor) {
                    break;
                }
                paths.extend(self.configs_in(ancestor)?.iter().cloned());
            }
        }
        let mut files = Vec::with_capacity(paths.len());
        for path in &paths {
            files.push((self.relative(path), self.file(path)?));
        }
        files.sort_unstable();
        Ok(files)
    }

    /// `--tsconfig-override` replaces the configuration files of every directory.
    fn tsconfig_override(&mut self, path: &[u8]) -> Result<Vec<ConfigFile>, Uncacheable> {
        let mut files = vec![(self.relative(path), self.file(path)?)];
        for extended in self.tsconfig_extends_chain(path) {
            files.push((self.relative(&extended), self.file(&extended)?));
        }
        Ok(files)
    }

    /// The lockfiles of the nearest directory that has any, by name.
    fn lockfiles(&mut self) -> Result<Vec<(&'static [u8], ContentHash)>, Uncacheable> {
        for dir in bun_paths::ancestors(self.top_level_dir) {
            let mut found = Vec::new();
            for name in LOCKFILES {
                if let Some(hash) = self.file(Path::from_parts(&[dir, name]).as_bytes())? {
                    found.push((name, hash));
                }
            }
            if !found.is_empty() {
                return Ok(found);
            }
        }
        Ok(Vec::new())
    }
}

/// Relative to the project root, with `/`. `None`: it is extended, and is not there.
type ConfigFile = (Box<[u8]>, Option<ContentHash>);

fn is_tracked_env(name: &[u8], cache_env: &[Box<[u8]>]) -> bool {
    if UNTRACKED_ENV.contains(&name) {
        return false;
    }
    TRACKED_ENV.contains(&name)
        || (TRACKED_ENV_PREFIXES.iter()).any(|prefix| name.starts_with(prefix))
        || (cache_env.iter()).any(|glob| bun_glob::r#match(glob, name).matches())
}

/// What every file of the run shares.
struct RunKey {
    key: Key,
    /// Without one, nothing says which version of a package a file imports.
    has_lockfile: bool,
}

fn global_key(
    ctx: &Command::ContextData,
    inputs: &mut Inputs<'_>,
    scan: &ModuleGraphScan,
    preloads: &[Box<[u8]>],
) -> Result<RunKey, Uncacheable> {
    let mut hasher = KeyHasher::new();
    hasher.field(KEY_FORMAT);
    hasher.field(Global::package_json_version_with_revision.as_bytes());
    hasher.field(env::OS.npm_name().as_bytes());
    hasher.field(env::ARCH.npm_name().as_bytes());
    if env::IS_DEBUG {
        // Every rebuild of a debug build has the same version and revision.
        let stat = (bun_core::self_exe_path().ok())
            .and_then(|exe| bun_sys::stat(exe).ok())
            .ok_or("this build of Bun cannot be told from another")?;
        let mtime = bun_sys::stat_mtime(&stat);
        hasher.count(stat.st_size as u64);
        hasher.count(mtime.sec as u64);
        hasher.count(mtime.nsec as u64);
    }
    let top_level_dir = inputs.top_level_dir;
    // A seed is drawn for every run. Without `--randomize` only `describe.shuffle` reads it, and
    // with the seed in the key no run would have the key of another.
    let skips_seed = ctx.test_options.seed_is_drawn && !ctx.test_options.randomize;
    let flags = execution_flags(ctx);
    let mut previous: &[u8] = b"";
    for flag in flags.iter() {
        if skips_seed && flag.starts_with(b"--seed=") {
            continue;
        }
        if previous == b"--tsconfig-override" {
            hasher.field(&relative_to_root(top_level_dir, flag));
        } else {
            hasher.field(flag);
        }
        previous = flag;
    }
    hasher.end();

    let cwd = (ctx.args.absolute_working_dir.as_deref()).unwrap_or(top_level_dir);
    let project_bunfig = match &ctx.test_options.config_file {
        Some(named) => Path::from(&**named),
        None => Path::from_parts(&[cwd, b"bunfig.toml"]),
    };
    // Where `--config` points is a flag of the run, not an input: only what the file says is.
    hasher.file(b"bunfig.toml", inputs.file(&project_bunfig)?.as_ref());
    let user_bunfig = match bun_bunfig::arguments::get_home_config_path() {
        Some(path) => inputs.file(&path)?,
        None => None,
    };
    hasher.file(b".bunfig.toml", user_bunfig.as_ref());

    let lockfiles = inputs.lockfiles()?;
    for (name, hash) in &lockfiles {
        hasher.file(name, Some(hash));
    }
    hasher.end();
    let has_lockfile = !lockfiles.is_empty();

    if let Some(tsconfig) = &ctx.args.tsconfig_override {
        for (path, hash) in inputs.tsconfig_override(tsconfig)? {
            hasher.file(&path, hash.as_ref());
        }
    }
    hasher.end();

    for (name, file) in ctx.preloads.iter().zip(preloads) {
        if !bun_paths::is_absolute(file) {
            return Err(format!("preload \"{}\" was not found", BStr::new(name)));
        }
        if strings::contains(file, bun_paths::NODE_MODULES_NEEDLE) {
            if !has_lockfile {
                return Err(format!(
                    "preload \"{}\" is a package and there is no lockfile",
                    BStr::new(name)
                ));
            }
            hasher.count(0);
            continue;
        }
        let deps = file_deps(scan, top_level_dir, file)?;
        deps.require_lockfile(has_lockfile)?;
        let configs = inputs.config_files(&deps.dirs)?;
        hash_deps(&mut hasher, &deps, &configs);
    }
    hasher.end();

    for name in bun_dotenv::Loader::default_file_names() {
        let path = Path::from_parts(&[cwd, name]);
        hasher.file(name, inputs.file(&path)?.as_ref());
    }
    // The variables of the process and of the `.env` files that were loaded.
    let loader: &bun_dotenv::Loader = inputs.vm.transpiler.get().env();
    let mut env_files: Vec<&[u8]> = loader.custom_file_names().collect();
    env_files.sort_unstable();
    for name in env_files {
        let path = Path::resolve(&[cwd, name]);
        hasher.file(name, inputs.file(&path)?.as_ref());
    }
    hasher.end();

    let cache_env = &ctx.test_options.cache_env;
    let mut variables: Vec<(&[u8], &[u8])> = (loader.map.map.iter())
        .filter(|(name, _)| is_tracked_env(name, cache_env))
        .map(|(name, value)| (&**name, &*value.value))
        .collect();
    variables.sort_unstable();
    for (name, value) in variables {
        hasher.field(name);
        hasher.field(value);
    }
    hasher.end();

    Ok(RunKey {
        key: hasher.finish(),
        has_lockfile,
    })
}

/// What a test file depends on: itself and the local modules it imports, transitively.
struct FileDeps {
    /// Relative to the project root, with `/`.
    test_file: Box<[u8]>,
    /// Sorted by path, which is relative to the project root, with `/`. Has the test file.
    modules: Vec<(Box<[u8]>, ContentHash)>,
    /// A package that one of the modules imports from `node_modules`, and that module.
    package: Option<(Box<[u8]>, Box<[u8]>)>,
    /// The directories of the modules, as absolute paths. Not hashed: `Inputs::config_files` reads them.
    dirs: BTreeSet<Box<[u8]>>,
}

impl FileDeps {
    fn require_lockfile(&self, has_lockfile: bool) -> Result<(), Uncacheable> {
        match &self.package {
            Some((package, importer)) if !has_lockfile => Err(format!(
                "{} imports \"{}\" and there is no lockfile",
                BStr::new(importer),
                BStr::new(package)
            )),
            _ => Ok(()),
        }
    }
}

/// `Err`: the graph does not have everything the file loads.
fn file_deps(
    scan: &ModuleGraphScan,
    top_level_dir: &[u8],
    test_file: &[u8],
) -> Result<FileDeps, Uncacheable> {
    let entry = scan
        .index_of(test_file)
        .ok_or("it is not in the module graph")?;
    let mut seen = vec![false; scan.len()];
    let mut stack = vec![entry];
    seen[entry as usize] = true;
    let mut deps = FileDeps {
        test_file: relative_to_root(top_level_dir, test_file),
        modules: Vec::new(),
        package: None,
        dirs: BTreeSet::new(),
    };
    while let Some(index) = stack.pop() {
        if let Some(path) = scan.file(index) {
            let relative = relative_to_root(top_level_dir, path);
            let shown = BStr::new(&relative);
            let hash = scan
                .content_hash(index)
                .ok_or_else(|| format!("cannot read {shown}"))?;
            if let Some(notes) = scan.notes(index) {
                match &notes.untracked {
                    Some(Untracked::DynamicSpecifier) => {
                        return Err(format!(
                            "import() or require() of a computed specifier in {shown}"
                        ));
                    }
                    Some(Untracked::DependsOnMoreThanSource) => {
                        return Err(format!("macro or import.meta.glob() in {shown}"));
                    }
                    Some(Untracked::Unresolved(specifier)) => {
                        return Err(format!(
                            "cannot resolve \"{}\" from {shown}",
                            BStr::new(specifier)
                        ));
                    }
                    Some(Untracked::HasErrors) => {
                        return Err(format!("{shown} could not be parsed"));
                    }
                    None => {}
                }
                if deps.package.is_none()
                    && let Some(package) = &notes.package
                {
                    deps.package = Some((package.clone(), relative.clone()));
                }
            }
            if let Some(dir) = bun_paths::dirname(path)
                && !deps.dirs.contains(dir)
            {
                deps.dirs.insert(dir.into());
            }
            deps.modules.push((relative, *hash));
        }
        for &dep in scan.imports(index) {
            if !core::mem::replace(&mut seen[dep as usize], true) {
                stack.push(dep);
            }
        }
    }
    deps.modules.sort_unstable();
    // One file under two loaders is in the graph twice.
    deps.modules.dedup();
    Ok(deps)
}

fn hash_deps(hasher: &mut KeyHasher, deps: &FileDeps, configs: &[ConfigFile]) {
    hasher.field(&deps.test_file);
    hasher.count(deps.modules.len() as u64);
    for (path, hash) in &deps.modules {
        hasher.field(path);
        hasher.field(hash);
    }
    for (path, hash) in configs {
        hasher.file(path, hash.as_ref());
    }
    hasher.end();
}

fn file_key(
    global: &RunKey,
    inputs: &mut Inputs<'_>,
    scan: &ModuleGraphScan,
    test_file: &[u8],
) -> Result<Key, Uncacheable> {
    let deps = file_deps(scan, inputs.top_level_dir, test_file)?;
    deps.require_lockfile(global.has_lockfile)?;
    let configs = inputs.config_files(&deps.dirs)?;
    let snapshot = inputs.file(&snapshot_file_path_of(test_file))?;
    let mut hasher = KeyHasher::new();
    hasher.field(&global.key);
    hash_deps(&mut hasher, &deps, &configs);
    hasher.file(b"snapshot", snapshot.as_ref());
    Ok(hasher.finish())
}

/// What `bun test` counted for one file, as stored.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Entry {
    pub(crate) pass: u32,
    pub(crate) skip: u32,
    pub(crate) todo: u32,
    pub(crate) expectations: u32,
    pub(crate) skipped_because_label: u32,
    /// How long the file took when it ran. Written for whoever reads the entry; a hit does not need it.
    pub(crate) elapsed_ns: u64,
}

/// The most that the counts of an entry, and of a run with what it replays, add up to. A file on disk can say
/// anything, and the summary adds its counters without checking.
const MAX_COUNTS: u64 = (u32::MAX / 2) as u64;

impl Entry {
    fn counts(&self) -> u64 {
        [
            self.pass,
            self.skip,
            self.todo,
            self.expectations,
            self.skipped_because_label,
        ]
        .iter()
        .map(|&count| u64::from(count))
        .sum()
    }

    /// Lines of `name value`, so that an entry can be read in an editor.
    fn encode(&self, key: &Key, test_file: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let _ = writeln!(out, "{}", BStr::new(ENTRY_FORMAT));
        let _ = writeln!(out, "key {}", bun_core::fmt::hex_lower(key));
        // Last on its line, so a space in the path is no trouble. A path with a newline is not stored.
        let _ = writeln!(out, "file {}", BStr::new(test_file));
        let _ = writeln!(out, "pass {}", self.pass);
        let _ = writeln!(out, "skip {}", self.skip);
        let _ = writeln!(out, "todo {}", self.todo);
        let _ = writeln!(out, "expectations {}", self.expectations);
        let _ = writeln!(out, "filtered {}", self.skipped_because_label);
        let _ = writeln!(out, "elapsed_ns {}", self.elapsed_ns);
        let _ = writeln!(out, "{}", BStr::new(ENTRY_END));
        out
    }

    /// `None`: not an entry of this format for `key`. The file then runs, and its entry is written again.
    fn decode(bytes: &[u8], key: &Key) -> Option<Entry> {
        fn number<T: core::str::FromStr>(value: &[u8]) -> Option<T> {
            core::str::from_utf8(value).ok()?.parse().ok()
        }
        let body = bytes.strip_suffix(b"\n")?;
        let mut lines = strings::split(body, b"\n");
        if lines.next()? != ENTRY_FORMAT {
            return None;
        }
        let hex = format!("{}", bun_core::fmt::hex_lower(key));
        let mut entry = Entry::default();
        // One bit per line that has to be there.
        let mut seen = 0u8;
        let mut ended = false;
        for line in lines {
            if ended {
                return None;
            }
            if line == ENTRY_END {
                ended = true;
                continue;
            }
            let (name, value) = strings::split_once_char(line, b' ')?;
            let bit = match name {
                b"key" if value == hex.as_bytes() => 0,
                b"key" => return None,
                b"pass" => {
                    entry.pass = number(value)?;
                    1
                }
                b"skip" => {
                    entry.skip = number(value)?;
                    2
                }
                b"todo" => {
                    entry.todo = number(value)?;
                    3
                }
                b"expectations" => {
                    entry.expectations = number(value)?;
                    4
                }
                b"filtered" => {
                    entry.skipped_because_label = number(value)?;
                    5
                }
                // `file` and `elapsed_ns` are for the reader. A later Bun may say more in the same format.
                _ => continue,
            };
            if seen & (1 << bit) != 0 {
                return None;
            }
            seen |= 1 << bit;
        }
        (ended && seen == 0b11_1111 && entry.counts() <= MAX_COUNTS).then_some(entry)
    }
}

/// What a file has to be compared with once it has run.
pub(crate) struct BeforeFile {
    summary: Summary,
    unhandled_errors: u32,
    snapshots: SnapshotUse,
    started_ns: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SnapshotUse {
    /// `toMatchFileSnapshot()`: the file it reads is not in the key.
    files_read: usize,
    /// Snapshots that were written: the snapshot file is no longer the one in the key.
    added: usize,
    /// Inline snapshots that the end of the run writes into the test file.
    inline_to_write: usize,
}

impl SnapshotUse {
    fn of(reporter: &CommandLineReporter) -> Self {
        (reporter.jest).with_snapshots(|snapshots| SnapshotUse {
            files_read: snapshots.file_snapshots_read,
            added: snapshots.added,
            inline_to_write: snapshots.inline_snapshots_to_write_count(),
        })
    }
}

fn now_ns() -> u64 {
    bun_core::Timespec::now(bun_core::TimespecMockMode::ForceRealTime).ns()
}

/// One run's view of the cache directory.
pub(crate) struct Cache {
    /// `<cache dir>/v1`. Made by the first store.
    entries_dir: Path,
    /// By absolute path. A file that is not here always runs and is not stored.
    keys: StringHashMap<Key>,
    hits: Cell<u32>,
    /// A store failed. The run goes on without storing: the warning is printed once.
    cannot_store: Cell<bool>,
    /// `describe.shuffle` reads a seed that this run drew and that is not in the key.
    seed_is_drawn: bool,
    explain: bool,
}

impl Cache {
    /// `None`: the run has no cache.
    #[optimize(size)]
    pub(crate) fn begin(
        ctx: &Command::Context,
        vm: &VirtualMachine,
        test_files: &[Interned],
    ) -> Option<Cache> {
        if !is_requested(ctx) {
            return None;
        }
        let explain = env_var::BUN_DEBUG_TEST_CACHE.get().unwrap_or(false);
        if let Some(flag) = bypass_reason(ctx, vm) {
            if explain {
                explain_line(format_args!("cache bypass {flag}"));
                Output::flush();
            }
            return None;
        }
        if test_files.is_empty() {
            return None;
        }
        let top_level_dir = FileSystem::get().top_level_dir();
        let dir = cache_dir();
        if explain {
            let shown = dir.as_ref().map_or(&b"-"[..], |dir| dir.as_bytes());
            explain_line(format_args!("cache dir {}", BStr::new(shown)));
        }

        let mut inputs = Inputs::new(vm, top_level_dir);
        let shared = match &dir {
            None => Err(Uncacheable::from("there is no cache directory")),
            Some(_) => (|| {
                let preloads = find_files_of_preloads(vm, &ctx.preloads);
                let entry_points = (test_files.iter().map(|path| path.as_bytes()))
                    // A preload in a package is as the lockfile says.
                    .chain(preloads.iter().map(|path| &**path).filter(|path| {
                        bun_paths::is_absolute(path)
                            && !strings::contains(path, bun_paths::NODE_MODULES_NEEDLE)
                    }))
                    .collect::<Vec<&[u8]>>();
                let scan = ModuleGraphScan::run(ctx, vm, &entry_points, Contents::Hash)
                    .map_err(|_| Uncacheable::from("the module graph could not be built"))?;
                let global = global_key(ctx, &mut inputs, &scan, &preloads)?;
                Ok((scan, global))
            })(),
        };

        let mut keys = StringHashMap::default();
        for test_file in test_files {
            let key = match &shared {
                Ok((scan, global)) => file_key(global, &mut inputs, scan, test_file.as_bytes()),
                Err(why) => Err(why.clone()),
            };
            if explain {
                let relative = relative_to_root(top_level_dir, test_file.as_bytes());
                let relative = BStr::new(&relative);
                match &key {
                    Ok(key) => explain_line(format_args!(
                        "cache key {relative} {}",
                        bun_core::fmt::hex_lower(key)
                    )),
                    Err(why) => {
                        explain_line(format_args!("cache key {relative} -"));
                        explain_line(format_args!("cache skip {relative} ({why})"));
                    }
                }
            }
            if let Ok(key) = key {
                bun_core::handle_oom(keys.put(test_file.as_bytes(), key));
            }
        }
        if explain {
            Output::flush();
        }
        Some(Cache {
            entries_dir: Path::from_parts(&[dir?.as_bytes(), ENTRIES_SUBDIR]),
            keys,
            hits: Cell::new(0),
            cannot_store: Cell::new(false),
            seed_is_drawn: ctx.test_options.seed_is_drawn,
            explain,
        })
    }

    pub(crate) fn hits(&self) -> u32 {
        self.hits.get()
    }

    /// `<entries dir>/<first byte of the key>`, and the entry in it.
    fn entry_path(&self, key: &Key) -> (Path, Path) {
        let hex = format!("{}", bun_core::fmt::hex_lower(key));
        let dir = Path::from_parts(&[self.entries_dir.as_bytes(), &hex.as_bytes()[..2]]);
        let entry = Path::from_parts(&[dir.as_bytes(), hex.as_bytes()]);
        (dir, entry)
    }

    /// `Err`: why the file has to run, or `None` if `begin` has said why it has no key.
    fn lookup(&self, test_file: &[u8]) -> Result<Entry, Option<&'static str>> {
        let key = self.keys.get(test_file).ok_or(None)?;
        let (_, path) = self.entry_path(key);
        let bytes = bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes())
            .map_err(|_| Some("no entry"))?;
        Entry::decode(&bytes, key).ok_or(Some("the entry is not valid"))
    }

    /// Counts the files whose result is stored as if they had run, prints a line for each, and returns the
    /// others, which have to run.
    #[optimize(size)]
    pub(crate) fn replay_hits(
        &self,
        reporter: &CommandLineReporter,
        test_files: &[Interned],
    ) -> Vec<Interned> {
        let top_level_dir = FileSystem::get().top_level_dir();
        let quiet = reporter.reporters.dots || reporter.reporters.only_failures;
        let mut misses = Vec::with_capacity(test_files.len());
        // Of the hits so far: what runs after them is counted on top.
        let mut replayed: u64 = 0;
        for &test_file in test_files {
            let found = self.lookup(test_file.as_bytes()).and_then(|entry| {
                match replayed + entry.counts() <= MAX_COUNTS {
                    true => Ok(entry),
                    false => Err(Some("the run would count too many tests")),
                }
            });
            let entry = match found {
                Ok(entry) => entry,
                Err(why) => {
                    if self.explain
                        && let Some(why) = why
                    {
                        let relative = relative_to_root(top_level_dir, test_file.as_bytes());
                        explain_line(format_args!("cache miss {} ({why})", BStr::new(&relative)));
                    }
                    misses.push(test_file);
                    continue;
                }
            };
            replayed += entry.counts();
            reporter.update_summary(|summary| {
                summary.files += 1;
                summary.pass += entry.pass;
                summary.skip += entry.skip;
                summary.todo += entry.todo;
                summary.skipped_because_label += entry.skipped_because_label;
                summary.expectations += entry.expectations;
            });
            let title = Path::relative(top_level_dir, test_file.as_bytes());
            if self.explain {
                let relative = relative_to_root(top_level_dir, test_file.as_bytes());
                explain_line(format_args!("cache hit {}", BStr::new(&relative)));
            }
            if !quiet {
                if self.hits.get() == 0 {
                    bun_core::pretty_error!("<r>\n");
                }
                bun_core::pretty_error!(
                    "{} <d>(cached)<r> <green>{} pass<r>",
                    BStr::new(title.as_bytes()),
                    entry.pass
                );
                if entry.skip > 0 {
                    bun_core::pretty_error!(", <yellow>{} skip<r>", entry.skip);
                }
                if entry.todo > 0 {
                    bun_core::pretty_error!(", <magenta>{} todo<r>", entry.todo);
                }
                bun_core::pretty_error!("\n");
            }
            self.hits.set(self.hits.get() + 1);
        }
        Output::flush();
        misses
    }

    pub(crate) fn before_file(&self, reporter: &CommandLineReporter) -> BeforeFile {
        BeforeFile {
            summary: reporter.summary(),
            unhandled_errors: reporter.jest.unhandled_errors_between_tests.get(),
            snapshots: SnapshotUse::of(reporter),
            started_ns: now_ns(),
        }
    }

    /// Stores the result of `test_file`, which has just run, if it says what the next run of the same key
    /// would say.
    #[optimize(size)]
    pub(crate) fn after_file(
        &self,
        reporter: &CommandLineReporter,
        test_file: &[u8],
        before: BeforeFile,
    ) {
        if self.cannot_store.get() {
            return;
        }
        let Some(key) = self.keys.get(test_file) else {
            return;
        };
        let after = reporter.summary();
        let entry = Entry {
            pass: after.pass - before.summary.pass,
            skip: after.skip - before.summary.skip,
            todo: after.todo - before.summary.todo,
            expectations: after.expectations - before.summary.expectations,
            skipped_because_label: after.skipped_because_label
                - before.summary.skipped_because_label,
            elapsed_ns: now_ns().saturating_sub(before.started_ns),
        };
        let failed = after.fail != before.summary.fail
            || reporter.jest.unhandled_errors_between_tests.get() != before.unhandled_errors
            || after.files != before.summary.files + 1;
        let snapshots = SnapshotUse::of(reporter);
        let relative = relative_to_root(FileSystem::get().top_level_dir(), test_file);
        let reasons = [
            (failed, "it did not pass"),
            // "No test matched" is an error of the run, not a result of the file.
            (entry.pass + entry.skip + entry.todo == 0, "no test ran"),
            (
                after.retried != before.summary.retried,
                "a test passed only when it was retried",
            ),
            (
                snapshots.files_read != before.snapshots.files_read,
                "toMatchFileSnapshot() reads a file that is not in the key",
            ),
            (
                snapshots.added != before.snapshots.added
                    || snapshots.inline_to_write != before.snapshots.inline_to_write,
                "a snapshot was written",
            ),
            (
                self.seed_is_drawn && after.shuffled != before.summary.shuffled,
                "describe.shuffle() used a seed that was not given",
            ),
            (entry.counts() > MAX_COUNTS, "it counts too many tests"),
            (
                strings::contains_char(&relative, b'\n'),
                "its path has a newline",
            ),
        ];
        if let Some(why) = (reasons.iter()).find_map(|&(applies, why)| applies.then_some(why)) {
            if self.explain {
                explain_line(format_args!(
                    "cache nostore {} ({why})",
                    BStr::new(&relative)
                ));
                Output::flush();
            }
            return;
        }
        match self.write(key, &entry.encode(key, &relative)) {
            Ok(()) => {
                if self.explain {
                    explain_line(format_args!("cache store {}", BStr::new(&relative)));
                }
            }
            Err(err) => {
                self.cannot_store.set(true);
                bun_core::pretty_errorln!(
                    "<r><yellow>warn<r><d>:<r> test cache: results are not stored: {}",
                    err.with_path(self.entries_dir.as_bytes())
                );
                Output::flush();
            }
        }
    }

    /// A reader sees the entry whole or not at all: it is written under another name and renamed.
    fn write(&self, key: &Key, contents: &[u8]) -> bun_sys::Result<()> {
        let (dir, path) = self.entry_path(key);
        bun_sys::Dir::borrow(&bun_sys::Fd::cwd()).make_path(dir.as_bytes())?;
        let mut tmp_path = Path::from(path.as_bytes());
        let _ = write!(
            tmp_path,
            ".{:x}-{:x}.tmp",
            bun_core::fast_random(),
            now_ns()
        );
        let tmp = bun_sys::Tmpfile::create(bun_sys::Fd::cwd(), tmp_path)?;
        tmp.file.write_all(contents)?;
        tmp.finish(&path).map_err(|(err, _)| err)
    }
}

fn explain_line(line: core::fmt::Arguments<'_>) {
    let _ = writeln!(Output::error_writer(), "{line}");
}
