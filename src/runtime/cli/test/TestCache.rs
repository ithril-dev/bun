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
//! `Cache` is one run's view of the directory: `replay_hits` before the files run, then `after_file` after each
//! one that this process runs, or `store_from_worker` for each one that a worker of `--parallel` has run.
//!
//! `trim` and `clear` remove entries: the ones that no run has used for days, or all of them.

use core::cell::{Cell, RefCell};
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
use crate::cli::test::parallel::frame;
use crate::cli::test::parallel::runner::{decode_test_case, execution_flags};
use crate::cli::test_command::{
    CommandLineReporter, TestCaseReport, find_files_of_preloads, junit_file_name,
};
use crate::test_runner::execution::Result as TestResult;
use crate::test_runner::jest::Summary;
use crate::test_runner::snapshot::snapshot_file_path_of;

pub(crate) type Key = [u8; SHA256::DIGEST];

/// Bump when what is hashed, or how, changes.
const KEY_FORMAT: &[u8] = b"bun-test-cache v3";
const DEFAULT_SUBDIR: &[u8] = b"@test@";

/// The subdirectory of the cache directory. Bump with `ENTRY_FORMAT`.
const ENTRIES_SUBDIR: &[u8] = b"v2";
const ENTRY_FORMAT: &[u8] = b"bun-test-cache-entry 2";
/// The last line of an entry: one that lacks it was cut short.
const ENTRY_END: &[u8] = b"end";

const README: &[u8] = b"README";
const README_TEXT: &[u8] =
    b"This directory holds results of test files that passed under `bun test --cache`.
A file whose inputs have not changed since then is not run again: its stored result is shown.

Everything here can be deleted at any time: `bun test --clear-cache` does that.
Results that no run has used for five days are removed automatically.
";
/// In the directory of a format: the Unix time, in seconds, of the last `trim`.
const TRIM_FILE: &[u8] = b"trim.txt";
const TRIM_INTERVAL_SECONDS: i64 = 24 * 60 * 60;
/// An entry that no run has used for this long is removed.
const UNUSED_SECONDS: i64 = 5 * 24 * 60 * 60;
/// A hit says that an entry is in use by setting its modification time, unless that is this recent.
const TOUCH_INTERVAL_SECONDS: i64 = 60 * 60;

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
/// Either a cached file would lack what the run is for (coverage, a profile, a debugger), or a pass of this
/// run says nothing of the next (a random order), or the mode has no cache.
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
        // The modules that a change reloads are in the same process: no file starts over.
        (ctx.debug.hot_reload == HotReload::Hot, "--hot"),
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
    /// The directory of the lockfile, or else `top_level_dir`. The configuration files above it are not hashed:
    /// they are not the project's, and their paths would say how deep in the file system this checkout is.
    project_root: &'a [u8],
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
            project_root: bun_paths::without_trailing_sep(top_level_dir),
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
    /// and jsconfig.json of each directory from theirs up to the project root, with what those extend. A
    /// directory that the project root is in is left out. Sorted, and relative to the working directory.
    fn config_files(&mut self, dirs: &BTreeSet<Box<[u8]>>) -> Result<Vec<ConfigFile>, Uncacheable> {
        let mut paths: BTreeSet<Box<[u8]>> = BTreeSet::new();
        let mut visited: BTreeSet<&[u8]> = BTreeSet::new();
        for dir in dirs {
            for ancestor in bun_paths::ancestors(&**dir) {
                let holds_project = matches!(
                    bun_paths::strip_prefix(self.project_root, ancestor),
                    Some(below) if !below.is_empty()
                );
                // So were the directories above it.
                if holds_project || !visited.insert(ancestor) {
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

    /// The lockfiles of the nearest directory that has any, by name. That directory is the project root from here on.
    fn lockfiles(&mut self) -> Result<Vec<(&'static [u8], ContentHash)>, Uncacheable> {
        let top_level_dir = self.top_level_dir;
        for dir in bun_paths::ancestors(top_level_dir) {
            let mut found = Vec::new();
            for name in LOCKFILES {
                if let Some(hash) = self.file(Path::from_parts(&[dir, name]).as_bytes())? {
                    found.push((name, hash));
                }
            }
            if !found.is_empty() {
                self.project_root = dir;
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

/// How a test of a stored file ended. A file with any other ending is not stored.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Ending {
    Pass,
    Skip,
    Todo,
    /// `Result::SkippedBecauseLabel`: `-t` left it out.
    Filtered,
}

impl Ending {
    const ALL: [(Ending, &'static [u8], TestResult); 4] = [
        (Ending::Pass, b"pass", TestResult::Pass),
        (Ending::Skip, b"skip", TestResult::Skip),
        (Ending::Todo, b"todo", TestResult::Todo),
        (
            Ending::Filtered,
            b"filtered",
            TestResult::SkippedBecauseLabel,
        ),
    ];

    fn name(self) -> &'static [u8] {
        Self::ALL[self as usize].1
    }

    fn result(self) -> TestResult {
        Self::ALL[self as usize].2
    }
}

/// One test of a stored file, as the reporters saw it: what a JUnit report and the lists that end a long run
/// say of a file that is not run.
#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct TestRecord {
    ending: Ending,
    assertions: u32,
    elapsed_ns: u64,
    /// 0 unless the run that stored it wrote a JUnit report: only then are lines looked up.
    line: u32,
    name: Box<[u8]>,
    /// The named `describe` blocks around it, outermost first, with their lines.
    scopes: Vec<(Box<[u8]>, u32)>,
}

/// A space, `%` and what is not printable are `%XX`, so that a name is one word of a line. Nothing is `%`.
fn write_word(out: &mut Vec<u8>, bytes: &[u8]) {
    if bytes.is_empty() {
        out.push(b'%');
    }
    for &byte in bytes {
        match byte {
            b'%' | 0..=b' ' | 0x7f => {
                let _ = write!(out, "%{byte:02X}");
            }
            _ => out.push(byte),
        }
    }
}

fn read_word(word: &[u8]) -> Option<Box<[u8]>> {
    if word == b"%" {
        return Some(Box::default());
    }
    let mut bytes = Vec::with_capacity(word.len());
    let mut rest = word;
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let (hex, after) = rest.split_first_chunk::<2>()?;
        rest = after;
        // `from_str_radix` takes a sign.
        if !hex.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        bytes.push(u8::from_str_radix(core::str::from_utf8(hex).ok()?, 16).ok()?);
    }
    (!bytes.is_empty()).then(|| bytes.into_boxed_slice())
}

fn read_number<T: core::str::FromStr>(value: &[u8]) -> Option<T> {
    // `parse` takes a sign.
    if !value.first()?.is_ascii_digit() {
        return None;
    }
    core::str::from_utf8(value).ok()?.parse().ok()
}

impl TestRecord {
    /// `None`: not a test of a file that can be stored.
    fn of(test: &TestCaseReport<'_>) -> Option<TestRecord> {
        let (ending, ..) = (Ending::ALL.iter()).find(|(.., result)| *result == test.status)?;
        if test.failure.is_some() || !test.earlier_failures.is_empty() {
            return None;
        }
        Some(TestRecord {
            ending: *ending,
            assertions: test.assertions,
            elapsed_ns: test.elapsed_ns,
            line: test.line_number,
            name: test.name.into(),
            scopes: (test.scopes.iter())
                .map(|&(name, line)| (name.into(), line))
                .collect(),
        })
    }

    fn report<'a>(&'a self, file: &'a [u8]) -> TestCaseReport<'a> {
        TestCaseReport {
            file,
            scopes: (self.scopes.iter())
                .map(|(name, line)| (&**name, *line))
                .collect(),
            name: &self.name,
            status: self.ending.result(),
            assertions: self.assertions,
            elapsed_ns: self.elapsed_ns,
            line_number: self.line,
            failure: None,
            earlier_failures: Vec::new(),
        }
    }

    /// `test <ending> <assertions> <elapsed_ns> <line> <name>`, then `<line> <name>` for each scope.
    fn encode(&self, out: &mut Vec<u8>) {
        let _ = write!(
            out,
            "test {} {} {} {} ",
            BStr::new(self.ending.name()),
            self.assertions,
            self.elapsed_ns,
            self.line
        );
        write_word(out, &self.name);
        for (name, line) in &self.scopes {
            let _ = write!(out, " {line} ");
            write_word(out, name);
        }
        out.push(b'\n');
    }

    fn decode(value: &[u8]) -> Option<TestRecord> {
        let mut words = strings::split(value, b" ");
        let ending = words.next()?;
        let (ending, ..) = (Ending::ALL.iter()).find(|(_, name, _)| *name == ending)?;
        let mut record = TestRecord {
            ending: *ending,
            assertions: read_number(words.next()?)?,
            elapsed_ns: read_number(words.next()?)?,
            line: read_number(words.next()?)?,
            name: read_word(words.next()?)?,
            scopes: Vec::new(),
        };
        while let Some(line) = words.next() {
            record
                .scopes
                .push((read_word(words.next()?)?, read_number(line)?));
        }
        Some(record)
    }
}

/// What `bun test` counted for one file, as stored.
#[derive(Default, Clone, PartialEq, Eq, Debug)]
pub(crate) struct Entry {
    pub(crate) pass: u32,
    pub(crate) skip: u32,
    pub(crate) todo: u32,
    pub(crate) expectations: u32,
    pub(crate) skipped_because_label: u32,
    /// How long the file took when it ran.
    pub(crate) elapsed_ns: u64,
    /// The run that stored it wrote a JUnit report, so `tests` have their lines. A run that writes one needs them.
    pub(crate) has_lines: bool,
    /// As many of each ending as the counts say.
    pub(crate) tests: Vec<TestRecord>,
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

    /// Whether there is one test for each that was counted.
    fn has_its_tests(&self) -> bool {
        let of = |ending| {
            self.tests
                .iter()
                .filter(|test| test.ending == ending)
                .count() as u64
        };
        of(Ending::Pass) == u64::from(self.pass)
            && of(Ending::Skip) == u64::from(self.skip)
            && of(Ending::Todo) == u64::from(self.todo)
            && of(Ending::Filtered) == u64::from(self.skipped_because_label)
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
        let _ = writeln!(out, "lines {}", u8::from(self.has_lines));
        for test in &self.tests {
            test.encode(&mut out);
        }
        let _ = writeln!(out, "{}", BStr::new(ENTRY_END));
        out
    }

    /// `None`: not an entry of this format for `key`. The file then runs, and its entry is written again.
    fn decode(bytes: &[u8], key: &Key) -> Option<Entry> {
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
                    entry.pass = read_number(value)?;
                    1
                }
                b"skip" => {
                    entry.skip = read_number(value)?;
                    2
                }
                b"todo" => {
                    entry.todo = read_number(value)?;
                    3
                }
                b"expectations" => {
                    entry.expectations = read_number(value)?;
                    4
                }
                b"filtered" => {
                    entry.skipped_because_label = read_number(value)?;
                    5
                }
                b"test" => {
                    // Before any test is kept: a file on disk can have any number of these lines.
                    if seen != 0b11_1111 || entry.tests.len() as u64 >= entry.counts() {
                        return None;
                    }
                    entry.tests.push(TestRecord::decode(value)?);
                    continue;
                }
                b"elapsed_ns" => {
                    entry.elapsed_ns = read_number(value)?;
                    continue;
                }
                b"lines" => {
                    entry.has_lines = value == b"1";
                    continue;
                }
                // `file` is for the reader. A later Bun may say more in the same format.
                _ => continue,
            };
            if seen & (1 << bit) != 0 {
                return None;
            }
            seen |= 1 << bit;
        }
        let is_whole = ended && seen == 0b11_1111;
        (is_whole && entry.counts() <= MAX_COUNTS && entry.has_its_tests()).then_some(entry)
    }
}

/// What a file has to be compared with once it has run.
pub(crate) struct BeforeFile {
    summary: Summary,
    unhandled_errors: u32,
    snapshots: SnapshotUse,
    started_ns: u64,
}

/// Counted over the run so far.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct SnapshotUse {
    /// `toMatchFileSnapshot()`: the file it reads is not in the key.
    files_read: usize,
    /// Snapshots that were written: the snapshot file is no longer the one in the key.
    added: usize,
    /// Inline snapshots that the end of the run writes into the test file.
    inline_to_write: usize,
}

impl SnapshotUse {
    pub(crate) fn of(reporter: &CommandLineReporter) -> Self {
        (reporter.jest).with_snapshots(|snapshots| SnapshotUse {
            files_read: snapshots.file_snapshots_read,
            added: snapshots.added,
            inline_to_write: snapshots.inline_snapshots_to_write_count(),
        })
    }

    /// What a file did with snapshots that keeps its result from being stored, given the use before it ran. A
    /// worker of `--parallel` sends this in its `FileDone`.
    pub(crate) fn unstorable_since(self, before: SnapshotUse) -> u32 {
        let read_a_file = self.files_read != before.files_read;
        let wrote = self.added != before.added || self.inline_to_write != before.inline_to_write;
        u32::from(read_a_file) * Self::READ_A_FILE + u32::from(wrote) * Self::WROTE
    }

    const READ_A_FILE: u32 = 1;
    const WROTE: u32 = 2;
}

/// A file that has run, as the process that stores its result knows it.
struct Outcome {
    /// Of this file alone.
    counted: Summary,
    unhandled_errors: u32,
    elapsed_ns: u64,
    /// `SnapshotUse::unstorable_since`.
    snapshots: u32,
    /// `None`: one of them is not a test of a file that can be stored.
    tests: Option<Vec<TestRecord>>,
}

fn now_ns() -> u64 {
    bun_core::Timespec::now(bun_core::TimespecMockMode::ForceRealTime).ns()
}

fn unix_seconds() -> i64 {
    bun_core::time::milli_timestamp() / 1000
}

/// One run's view of the cache directory.
pub(crate) struct Cache {
    /// The cache directory.
    root: Path,
    /// `<cache dir>/v2`. Made by the first store.
    entries_dir: Path,
    /// By absolute path. A file that is not here always runs and is not stored.
    keys: StringHashMap<Key>,
    hits: Cell<u32>,
    /// A store failed. The run goes on without storing: the warning is printed once.
    cannot_store: Cell<bool>,
    has_looked_for_readme: Cell<bool>,
    /// `describe.shuffle` reads a seed that this run drew and that is not in the key.
    seed_is_drawn: bool,
    /// The run writes a JUnit report: the tests of an entry need their lines.
    needs_lines: bool,
    /// The tests of the file that this process is running.
    tests: RefCell<Option<Vec<TestRecord>>>,
    /// Under `--watch`: every file that a key has hashed, or looked for. A file that is not run is not loaded,
    /// so nothing else watches what it depends on.
    inputs: Vec<Box<[u8]>>,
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
        let mut watched: Vec<Box<[u8]>> = Vec::new();
        if vm.is_watcher_enabled() {
            watched.extend(inputs.files.into_keys());
            if let Ok((scan, _)) = &shared {
                watched.extend(scan.module_graph_files().map(Box::from));
            }
        }
        let root = dir?;
        Some(Cache {
            entries_dir: Path::from_parts(&[root.as_bytes(), ENTRIES_SUBDIR]),
            root,
            keys,
            hits: Cell::new(0),
            cannot_store: Cell::new(false),
            has_looked_for_readme: Cell::new(false),
            seed_is_drawn: ctx.test_options.seed_is_drawn,
            needs_lines: ctx.test_options.reporters.junit,
            tests: RefCell::new(Some(Vec::new())),
            inputs: watched,
            explain,
        })
    }

    pub(crate) fn hits(&self) -> u32 {
        self.hits.get()
    }

    /// Under `--watch`, what the watcher has to watch for the files that were not run.
    pub(crate) fn inputs(&self) -> impl Iterator<Item = &[u8]> {
        self.inputs.iter().map(|path| &**path)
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
        let entry = Entry::decode(&bytes, key).ok_or(Some("the entry is not valid"))?;
        if self.needs_lines && !entry.has_lines {
            return Err(Some("the entry has no line numbers for the JUnit report"));
        }
        Ok(entry)
    }

    /// Says that the entry is in use, for `trim`. Most hits write nothing.
    fn touch(&self, test_file: &[u8]) {
        let Some(key) = self.keys.get(test_file) else {
            return;
        };
        let (_, path) = self.entry_path(key);
        let Ok(stat) = bun_sys::stat(&path) else {
            return;
        };
        let now = unix_seconds();
        if now - bun_sys::stat_mtime(&stat).sec >= TOUCH_INTERVAL_SECONDS {
            let now = bun_sys::TimeLike { sec: now, nsec: 0 };
            let _ = bun_sys::utimens(&path, now, now);
        }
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
            self.touch(test_file.as_bytes());
            replayed += entry.counts();
            reporter.update_summary(|summary| {
                summary.files += 1;
                summary.pass += entry.pass;
                summary.skip += entry.skip;
                summary.todo += entry.todo;
                summary.skipped_because_label += entry.skipped_because_label;
                summary.expectations += entry.expectations;
            });
            let junit_name = junit_file_name(test_file.as_bytes());
            for test in &entry.tests {
                reporter.repeat_cached_test(&test.report(junit_name));
            }
            reporter.with_junit(|junit| {
                junit.file_start_unix_ms = bun_core::time::milli_timestamp();
                junit.next_file_is_cached = true;
                for test in &entry.tests {
                    (junit.record_test_case(&test.report(junit_name))).expect("oom");
                }
                (junit.end_file(Some(junit_name), Some(entry.elapsed_ns))).expect("oom");
                junit.next_file_is_cached = false;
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
        self.tests.replace(Some(Vec::new()));
        BeforeFile {
            summary: reporter.summary(),
            unhandled_errors: reporter.jest.unhandled_errors_between_tests.get(),
            snapshots: SnapshotUse::of(reporter),
            started_ns: now_ns(),
        }
    }

    /// A test of the file that this process is running has ended.
    pub(crate) fn record_test(&self, test: &TestCaseReport<'_>) {
        let mut tests = self.tests.borrow_mut();
        match (tests.as_mut(), TestRecord::of(test)) {
            (Some(tests), Some(test)) => tests.push(test),
            _ => *tests = None,
        }
    }

    /// Stores the result of `test_file`, which this process has just run, if it says what the next run of the
    /// same key would say.
    pub(crate) fn after_file(
        &self,
        reporter: &CommandLineReporter,
        test_file: &[u8],
        before: BeforeFile,
    ) {
        let (mut counted, mut earlier) = (reporter.summary(), before.summary);
        for (now, before) in
            (frame::counters(&mut counted).into_iter()).zip(frame::counters(&mut earlier))
        {
            *now -= *before;
        }
        self.store(
            test_file,
            Outcome {
                counted,
                unhandled_errors: reporter.jest.unhandled_errors_between_tests.get()
                    - before.unhandled_errors,
                elapsed_ns: now_ns().saturating_sub(before.started_ns),
                snapshots: SnapshotUse::of(reporter).unstorable_since(before.snapshots),
                tests: self.tests.replace(Some(Vec::new())),
            },
        );
    }

    /// Stores the result of `test_file`, which a worker of `--parallel` has run to its end: `counted`,
    /// `unhandled_errors`, `elapsed_ns` and `snapshots` are what its `FileDone` said, `tests` what its
    /// `TestDone` frames had after the line to print.
    pub(crate) fn store_from_worker(
        &self,
        test_file: &[u8],
        counted: Summary,
        unhandled_errors: u32,
        elapsed_ns: u64,
        snapshots: u32,
        tests: &[Box<[u8]>],
    ) {
        if !self.keys.contains_key(test_file) {
            return;
        }
        let tests = (tests.iter())
            .map(|payload| {
                let test = decode_test_case(&mut frame::Reader { p: payload }, b"")?;
                TestRecord::of(&test)
            })
            .collect();
        self.store(
            test_file,
            Outcome {
                counted,
                unhandled_errors,
                elapsed_ns,
                snapshots,
                tests,
            },
        );
    }

    #[optimize(size)]
    fn store(&self, test_file: &[u8], outcome: Outcome) {
        if self.cannot_store.get() {
            return;
        }
        let Some(key) = self.keys.get(test_file) else {
            return;
        };
        let counted = outcome.counted;
        let failed = counted.fail != 0 || outcome.unhandled_errors != 0 || counted.files != 1;
        let entry = Entry {
            pass: counted.pass,
            skip: counted.skip,
            todo: counted.todo,
            expectations: counted.expectations,
            skipped_because_label: counted.skipped_because_label,
            elapsed_ns: outcome.elapsed_ns,
            has_lines: self.needs_lines,
            tests: outcome.tests.unwrap_or_default(),
        };
        let relative = relative_to_root(FileSystem::get().top_level_dir(), test_file);
        let reasons = [
            (failed, "it did not pass"),
            // "No test matched" is an error of the run, not a result of the file.
            (entry.pass + entry.skip + entry.todo == 0, "no test ran"),
            (
                counted.retried != 0,
                "a test passed only when it was retried",
            ),
            (
                outcome.snapshots & SnapshotUse::READ_A_FILE != 0,
                "toMatchFileSnapshot() reads a file that is not in the key",
            ),
            (
                outcome.snapshots & SnapshotUse::WROTE != 0,
                "a snapshot was written",
            ),
            (
                self.seed_is_drawn && counted.shuffled != 0,
                "describe.shuffle() used a seed that was not given",
            ),
            (entry.counts() > MAX_COUNTS, "it counts too many tests"),
            (
                !entry.has_its_tests(),
                "its tests are not the ones that were counted",
            ),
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
                    Output::flush();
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
        if !self.has_looked_for_readme.replace(true) {
            let readme = Path::from_parts(&[self.root.as_bytes(), README]);
            let flags = bun_sys::O::WRONLY | bun_sys::O::CREAT | bun_sys::O::EXCL;
            let _ = bun_sys::File::openat(bun_sys::Fd::cwd(), readme.as_bytes(), flags, 0o644)
                .and_then(|file| file.write_all(README_TEXT));
        }
        let mut tmp_path = Path::from(path.as_bytes());
        let _ = write!(
            tmp_path,
            ".{:x}-{:x}{}",
            bun_core::fast_random(),
            now_ns(),
            BStr::new(TMP_SUFFIX)
        );
        let tmp = bun_sys::Tmpfile::create(bun_sys::Fd::cwd(), tmp_path)?;
        tmp.file.write_all(contents)?;
        tmp.finish(&path).map_err(|(err, _)| err)
    }

    /// Removes the entries that no run has used for `UNUSED_SECONDS`, unless a run has done so in the last
    /// `TRIM_INTERVAL_SECONDS`.
    #[optimize(size)]
    pub(crate) fn trim(&self) {
        let trim_file = Path::from_parts(&[self.entries_dir.as_bytes(), TRIM_FILE]);
        let now = unix_seconds();
        let trimmed_at = bun_sys::File::read_from(bun_sys::Fd::cwd(), trim_file.as_bytes())
            .ok()
            .and_then(|text| read_number::<i64>(text.trim_ascii()));
        if trimmed_at.is_some_and(|at| now - at < TRIM_INTERVAL_SECONDS) {
            return;
        }
        // First, so that the runs that start meanwhile leave it to this one. No directory: nothing was stored.
        let flags = bun_sys::O::WRONLY | bun_sys::O::CREAT | bun_sys::O::TRUNC;
        let written = bun_sys::File::openat(bun_sys::Fd::cwd(), trim_file.as_bytes(), flags, 0o644)
            .and_then(|file| file.write_all(format!("{now}\n").as_bytes()));
        if written.is_err() {
            return;
        }
        let removed = sweep(self.root.as_bytes(), Some(now - UNUSED_SECONDS));
        if self.explain {
            explain_line(format_args!("cache trim {removed}"));
            Output::flush();
        }
    }
}

const TMP_SUFFIX: &[u8] = b".tmp";

fn is_lower_hex(bytes: &[u8]) -> bool {
    (bytes.iter()).all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether `name` is what `Cache::write` names an entry, or the file that it renames to one.
fn is_entry_name(name: &[u8]) -> bool {
    let Some((hex, rest)) = name.split_at_checked(2 * SHA256::DIGEST) else {
        return false;
    };
    is_lower_hex(hex) && (rest.is_empty() || (rest.starts_with(b".") && rest.ends_with(TMP_SUFFIX)))
}

fn names_in(dir: &[u8]) -> Vec<Box<[u8]>> {
    let mut names = Vec::new();
    let Ok(dir) = bun_sys::Dir::open(dir) else {
        return names;
    };
    let mut iterator = bun_sys::dir_iterator::iterate(dir.fd());
    while let Ok(Some(entry)) = iterator.next() {
        names.push(entry.name.slice_u8().into());
    }
    names
}

/// Removes the entries in the cache directory `root`, of this format and of earlier ones: those that were last
/// used before `unused_since` (Unix seconds), or all of them and the directories that held them. Returns how
/// many. Only what `Cache::write` and `Cache::trim` make is removed, whatever else the directory holds.
#[optimize(size)]
fn sweep(root: &[u8], unused_since: Option<i64>) -> u32 {
    let mut removed = 0;
    for format in names_in(root) {
        let is_format = (format.strip_prefix(b"v"))
            .is_some_and(|number| !number.is_empty() && number.iter().all(u8::is_ascii_digit));
        if !is_format {
            continue;
        }
        let format_dir = Path::from_parts(&[root, &format]);
        for shard in names_in(format_dir.as_bytes()) {
            if shard.len() != 2 || !is_lower_hex(&shard) {
                continue;
            }
            let shard_dir = Path::from_parts(&[format_dir.as_bytes(), &shard]);
            for name in names_in(shard_dir.as_bytes()) {
                if !is_entry_name(&name) {
                    continue;
                }
                let entry = Path::from_parts(&[shard_dir.as_bytes(), &name]);
                let is_unused = match unused_since {
                    None => true,
                    Some(since) => bun_sys::stat(&entry)
                        .is_ok_and(|stat| bun_sys::stat_mtime(&stat).sec < since),
                };
                if is_unused && bun_sys::unlink(&entry).is_ok() {
                    removed += u32::from(!name.ends_with(TMP_SUFFIX));
                }
            }
            if unused_since.is_none() {
                let _ = bun_sys::rmdir(&shard_dir);
            }
        }
        if unused_since.is_none() {
            let _ = bun_sys::unlink(&Path::from_parts(&[format_dir.as_bytes(), TRIM_FILE]));
            let _ = bun_sys::rmdir(&format_dir);
        }
    }
    if unused_since.is_none() {
        let _ = bun_sys::unlink(&Path::from_parts(&[root, README]));
        let _ = bun_sys::rmdir(&Path::from(root));
    }
    removed
}

/// `bun test --clear-cache`: removes every stored result, and says how many there were.
#[optimize(size)]
pub(crate) fn clear() {
    match cache_dir() {
        Some(dir) => {
            let removed = sweep(dir.as_bytes(), None);
            bun_core::pretty_errorln!(
                "Removed {} cached test result{} from {}",
                removed,
                if removed == 1 { "" } else { "s" },
                BStr::new(dir.as_bytes())
            );
        }
        None => bun_core::pretty_errorln!("There is no test cache directory."),
    }
    Output::flush();
}

fn explain_line(line: core::fmt::Arguments<'_>) {
    let _ = writeln!(Output::error_writer(), "{line}");
}
