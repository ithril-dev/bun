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
//! The key says what is known before a file runs. What the file reads while it runs (`bun_sys::test_inputs`) is
//! stored under the key as a list, and the result under a second key: the first, and what each thing on the list
//! is now. A lookup reads the list, looks at each thing and then looks for the result (Go's `testlog`).
//!
//! `Cache` is one run's view of the directory: `replay_hits` before the files run, then `after_file` after each
//! one that this process runs, or `store_from_worker` for each one that a worker of `--parallel` has run.
//!
//! `trim` and `clear` remove entries: the ones that no run has used for days, or all of them.

use core::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

use bstr::BStr;

use bun_collections::StringHashMap;
use bun_core::{Global, Output, env, env_var, strings};
use bun_io::Write as _;
use bun_jsc::runtime_transpiler_cache::RuntimeTranspilerCache;
use bun_jsc::virtual_machine::VirtualMachine;
use bun_options_types::context::TestEnvironment;
use bun_paths::Path;
use bun_ptr::Interned;
use bun_resolver::fs::FileSystem;
use bun_sha_hmac::SHA256;
use bun_sys::test_inputs::{self, Access, Kind as ReadKind, Recorded, Resolution, untracked};

use crate::Command;
use crate::cli::test::module_graph_scan::{ContentHash, Contents, ModuleGraphScan, Untracked};
use crate::cli::test::parallel::frame;
use crate::cli::test::parallel::runner::{decode_test_case, execution_flags};
use crate::cli::test_command::{
    CommandLineReporter, TestCaseReport, find_files_of_preloads, junit_file_name,
};
use crate::test_runner::environment::Environment;
use crate::test_runner::execution::Result as TestResult;
use crate::test_runner::jest::Summary;
use crate::test_runner::snapshot::snapshot_file_path_of;

pub(crate) type Key = [u8; SHA256::DIGEST];

/// Bump when what is hashed, or how, changes.
const KEY_FORMAT: &[u8] = b"bun-test-cache v7";
const DEFAULT_SUBDIR: &[u8] = b"@test@";

/// The subdirectory of the cache directory. Bump with `ENTRY_FORMAT`.
const ENTRIES_SUBDIR: &[u8] = b"v3";
const ENTRY_FORMAT: &[u8] = b"bun-test-cache-entry 3";
/// What the first line of a result begins with, in every format.
const ENTRY_FORMAT_NAME: &[u8] = b"bun-test-cache-entry ";
/// The first line of the file that a file's key names: what the file read when it last passed.
/// A list of format 1 lacks the modules that an earlier test file of the process had loaded: not to be trusted.
const RECORD_FORMAT: &[u8] = b"bun-test-cache-inputs 3";
/// Hashed first in the key of a result.
const RESULT_KEY_FORMAT: &[u8] = b"bun-test-cache result 1";
/// A file that was modified this long before a test file began to run, or later, may have been written while it
/// ran: what it holds now is not what the test read. The clock of a file system is behind the clock of the
/// system by up to a tick.
const MODIFIED_MARGIN_NS: i128 = 100_000_000;
/// The same, of a time that has no fraction of a second: the file system may keep whole seconds only.
const MODIFIED_MARGIN_COARSE_NS: i128 = 2_000_000_000;
/// `[test] cacheInputs` that matches more files than this is not what it was meant to say.
const MAX_CACHE_INPUTS: usize = 100_000;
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
/// The variables that Bun's own clients read from the loader's map, where no hook sees the read, so they are in
/// every key as well: `Bun.redis` (`valkey::Origin::url_from_env`), `Bun.s3` (`Loader::get_s3_credentials`),
/// the proxies of `fetch` (`Loader::scheme_proxy`, `all_proxy`, `no_proxy_list`) and the certificates of TLS
/// (`env_var::SSL_CERT_FILE`, `SSL_CERT_DIR`). A name that one of those starts to read belongs here.
/// `Bun.sql` is not here: it reads `Bun.env`, which is recorded for the file that reads it.
/// Nor are `S3_SESSION_TOKEN` and `AWS_SESSION_TOKEN`, which `Bun.s3` reads too: a token that rotates would cost
/// every hit, and it does not say which bucket or account a test talks to.
const TRACKED_NATIVE_ENV: [&[u8]; 22] = [
    b"REDIS_URL",
    b"VALKEY_URL",
    b"S3_ACCESS_KEY_ID",
    b"S3_SECRET_ACCESS_KEY",
    b"S3_REGION",
    b"S3_ENDPOINT",
    b"S3_BUCKET",
    b"AWS_ACCESS_KEY_ID",
    b"AWS_SECRET_ACCESS_KEY",
    b"AWS_REGION",
    b"AWS_ENDPOINT",
    b"AWS_BUCKET",
    b"http_proxy",
    b"HTTP_PROXY",
    b"https_proxy",
    b"HTTPS_PROXY",
    b"all_proxy",
    b"ALL_PROXY",
    b"no_proxy",
    b"NO_PROXY",
    b"SSL_CERT_FILE",
    b"SSL_CERT_DIR",
];
/// What a shell or a terminal sets anew for each session, window or command: not part of what a test file that
/// lists the environment depends on. Listing reads every variable by its name too, so in such a file a read of
/// one of these by name cannot be told from the listing; in a file that does not list, it is an input.
const VOLATILE_ENV: [&[u8]; 44] = [
    b"_",
    b"PWD",
    b"OLDPWD",
    b"SHLVL",
    b"COLUMNS",
    b"LINES",
    b"WINDOWID",
    b"WINDOW",
    b"STY",
    b"TMUX",
    b"TMUX_PANE",
    b"TERM_SESSION_ID",
    b"ITERM_SESSION_ID",
    b"KITTY_WINDOW_ID",
    b"KITTY_PID",
    b"KITTY_LISTEN_ON",
    b"WEZTERM_PANE",
    b"WEZTERM_UNIX_SOCKET",
    b"ALACRITTY_WINDOW_ID",
    b"ALACRITTY_SOCKET",
    b"WT_SESSION",
    b"VTE_VERSION",
    b"GPG_TTY",
    b"SSH_TTY",
    b"SSH_CLIENT",
    b"SSH_CONNECTION",
    b"SSH_AUTH_SOCK",
    b"XDG_SESSION_ID",
    b"INVOCATION_ID",
    b"JOURNAL_STREAM",
    b"SYSTEMD_EXEC_PID",
    b"MANAGERPID",
    b"KITTY_PUBLIC_KEY",
    b"DESKTOP_STARTUP_ID",
    b"I3SOCK",
    b"GNOME_KEYRING_CONTROL",
    b"GPG_AGENT_INFO",
    b"ATUIN_SESSION",
    b"ATUIN_HISTORY_ID",
    b"CLAUDE_CODE_SESSION_ID",
    b"CLAUDE_CODE_BRIDGE_SESSION_ID",
    b"CLAUDE_CODE_MESSAGING_SOCKET",
    b"CLAUDE_CODE_MESSAGING_TOKEN",
    b"CLAUDE_PID",
];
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
///
/// `part` hashes the same fields again, from the last `take_part` on: which part of a key differs from the key
/// that a file last passed under is what `BUN_DEBUG_TEST_CACHE` says of a miss (`KeyParts`).
struct KeyHasher {
    all: SHA256,
    part: SHA256,
}

impl KeyHasher {
    fn new() -> Self {
        Self {
            all: SHA256::init(),
            part: SHA256::init(),
        }
    }

    fn count(&mut self, n: u64) {
        self.all.update(&n.to_le_bytes());
        self.part.update(&n.to_le_bytes());
    }

    fn field(&mut self, bytes: &[u8]) {
        self.count(bytes.len() as u64);
        self.all.update(bytes);
        self.part.update(bytes);
    }

    /// The hash of what was hashed since the last call, cut to what tells two versions of a part apart.
    fn take_part(&mut self) -> PartHash {
        let mut hash: Key = [0; SHA256::DIGEST];
        core::mem::replace(&mut self.part, SHA256::init()).r#final(&mut hash);
        let mut short = PartHash::default();
        short.copy_from_slice(&hash[..size_of::<PartHash>()]);
        short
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
        self.all.r#final(&mut key);
        key
    }
}

type PartHash = [u8; 8];

/// One part of a key, for `KeyParts`: what it is called, and the files that are hashed in it, relative to the
/// working directory.
struct Part {
    label: Box<[u8]>,
    hash: PartHash,
    files: Vec<ConfigFile>,
}

impl Part {
    fn new(label: impl AsRef<[u8]>, hasher: &mut KeyHasher, files: Vec<ConfigFile>) -> Part {
        Part {
            label: label.as_ref().into(),
            hash: hasher.take_part(),
            files,
        }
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
        let _unread_log = self.vm.log.set_for_scope(bun_ast::Log::init());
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
    // On Windows a variable has its name in any case.
    let (given, upper) = (name, name.to_ascii_uppercase());
    let name = match cfg!(windows) {
        true => &*upper,
        false => name,
    };
    TRACKED_ENV.contains(&name)
        || TRACKED_NATIVE_ENV.contains(&name)
        || (TRACKED_ENV_PREFIXES.iter()).any(|prefix| name.starts_with(prefix))
        || (cache_env.iter()).any(|glob| {
            bun_glob::r#match(glob, name).matches() || bun_glob::r#match(glob, given).matches()
        })
}

/// What every file of the run shares.
struct RunKey {
    key: Key,
    /// Without one, nothing says which version of a package a file imports.
    has_lockfile: bool,
    /// That of the test files that name none.
    environment: Option<TestEnvironment>,
    parts: Vec<Part>,
}

fn global_key(
    ctx: &Command::ContextData,
    inputs: &mut Inputs<'_>,
    scan: &ModuleGraphScan,
    preloads: &[Box<[u8]>],
) -> Result<RunKey, Uncacheable> {
    let mut hasher = KeyHasher::new();
    let mut parts = Vec::new();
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
    parts.push(Part::new("the build of Bun", &mut hasher, Vec::new()));
    let top_level_dir = inputs.top_level_dir;
    // A seed is drawn for every run. Without `--randomize` only `describe.shuffle` reads it, and
    // with the seed in the key no run would have the key of another.
    let skips_seed = ctx.test_options.seed_is_drawn && !ctx.test_options.randomize;
    let flags = execution_flags(ctx);
    let mut previous: &[u8] = b"";
    for flag in flags
        .iter()
        .chain(ctx.test_options.flags_for_cache.iter().map(|it| &**it))
    {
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
    parts.push(Part::new("flags", &mut hasher, Vec::new()));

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
    parts.push(Part::new("bunfig.toml", &mut hasher, Vec::new()));

    let lockfiles = inputs.lockfiles()?;
    for (name, hash) in &lockfiles {
        hasher.file(name, Some(hash));
    }
    hasher.end();
    let has_lockfile = !lockfiles.is_empty();
    let named = (lockfiles.iter()).map(|(name, hash)| (Box::from(*name), Some(*hash)));
    parts.push(Part::new("lockfile", &mut hasher, named.collect()));

    if let Some(tsconfig) = &ctx.args.tsconfig_override {
        let chain = inputs.tsconfig_override(tsconfig)?;
        for (path, hash) in &chain {
            hasher.file(path, hash.as_ref());
        }
        hasher.end();
        parts.push(Part::new("--tsconfig-override", &mut hasher, chain));
    } else {
        hasher.end();
    }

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
        // What is before a preload in the key is in a part of its own.
        hasher.take_part();
        let hash = hash_deps(&mut hasher, &deps, &configs);
        let modules = (deps.modules.into_iter()).map(|(path, hash)| (path, Some(hash)));
        let label = [b"preload ", &**name].concat();
        parts.push(Part {
            label: label.clone().into(),
            hash,
            files: modules.collect(),
        });
        parts.push(Part::new(
            [&label, &b" configuration"[..]].concat(),
            &mut hasher,
            configs,
        ));
    }
    hasher.end();

    let mut env_file_states = Vec::new();
    for name in bun_dotenv::Loader::default_file_names() {
        let path = Path::from_parts(&[cwd, name]);
        let hash = inputs.file(&path)?;
        hasher.file(name, hash.as_ref());
        env_file_states.push((inputs.relative(&path), hash));
    }
    // The variables of the process and of the `.env` files that were loaded.
    let loader: &bun_dotenv::Loader = inputs.vm.transpiler.get().env();
    let mut env_files: Vec<&[u8]> = loader.custom_file_names().collect();
    env_files.sort_unstable();
    for name in env_files {
        let path = Path::resolve(&[cwd, name]);
        let hash = inputs.file(&path)?;
        hasher.file(name, hash.as_ref());
        env_file_states.push((inputs.relative(&path), hash));
    }
    hasher.end();
    parts.push(Part::new(".env files", &mut hasher, env_file_states));

    let listed = cache_inputs(inputs, &ctx.test_options.cache_inputs)?;
    for (path, hash) in &listed {
        hasher.file(path, hash.as_ref());
    }
    hasher.end();
    parts.push(Part::new("cacheInputs", &mut hasher, listed));

    let cache_env = &ctx.test_options.cache_env;
    let mut variables: Vec<(&[u8], &[u8])> = (loader.map.map.iter())
        .filter(|(name, _)| is_tracked_env(name, cache_env))
        .map(|(name, value)| (&**name, &*value.value))
        .collect();
    variables.sort_unstable();
    for (name, value) in variables {
        hasher.field(name);
        hasher.field(value);
        let label = [b"env ", name].concat();
        parts.push(Part::new(label, &mut hasher, Vec::new()));
    }
    hasher.end();

    Ok(RunKey {
        key: hasher.finish(),
        has_lockfile,
        environment: ctx.test_options.environment,
        parts,
    })
}

fn entries_in(dir: &[u8]) -> Vec<(Box<[u8]>, bun_sys::EntryKind)> {
    let mut entries = Vec::new();
    let Ok(dir) = bun_sys::Dir::open(dir) else {
        return entries;
    };
    let mut iterator = bun_sys::dir_iterator::iterate(dir.fd());
    while let Ok(Some(entry)) = iterator.next() {
        entries.push((entry.name.slice_u8().into(), entry.kind()));
    }
    entries
}

/// `[test] cacheInputs`: the files that the patterns name, below the working directory, sorted. A pattern is a
/// glob, a file (which may be missing) or a directory, which stands for every file in it. `node_modules` and
/// `.git` are not looked into, and a link to a directory is not followed.
fn cache_inputs(
    inputs: &mut Inputs<'_>,
    patterns: &[Box<[u8]>],
) -> Result<Vec<ConfigFile>, Uncacheable> {
    use bun_sys::EntryKind;
    let root = inputs.top_level_dir;
    let mut found: BTreeMap<Box<[u8]>, Option<ContentHash>> = BTreeMap::new();
    for pattern in patterns {
        let pattern = pattern.strip_prefix(b"./").unwrap_or(pattern);
        let is_glob = bun_glob::scan::is_glob(pattern);
        let top = match is_glob {
            true => Path::resolve(&[root, &bun_glob::scan::glob_parent(pattern)]),
            false => Path::resolve(&[root, &bun_paths::portable::from_portable(pattern)]),
        };
        if !is_glob && !bun_sys::directory_exists_at(bun_sys::Fd::cwd(), &top).unwrap_or(false) {
            found.insert(inputs.relative(&top), inputs.file(&top)?);
            continue;
        }
        let mut dirs = vec![top];
        while let Some(dir) = dirs.pop() {
            for (name, kind) in entries_in(&dir) {
                if name.as_ref() == b"node_modules" || name.as_ref() == b".git" {
                    continue;
                }
                let path = Path::from_parts(&[dir.as_bytes(), &name]);
                let is_file = match kind {
                    EntryKind::Directory => {
                        dirs.push(path);
                        continue;
                    }
                    EntryKind::File => true,
                    EntryKind::SymLink | EntryKind::Unknown => bun_sys::stat(&path)
                        .is_ok_and(|stat| bun_sys::is_regular_file(stat.st_mode as _)),
                    _ => false,
                };
                let relative = inputs.relative(&path);
                if !is_file || (is_glob && !bun_glob::r#match(pattern, &relative).matches()) {
                    continue;
                }
                let hash = inputs.file(&path)?;
                found.insert(relative, hash);
                if found.len() > MAX_CACHE_INPUTS {
                    return Err(format!(
                        "cacheInputs names more than {MAX_CACHE_INPUTS} files"
                    ));
                }
            }
        }
    }
    Ok(found.into_iter().collect())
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

/// Returns the part of the modules: the part of the configuration files is the next to take.
fn hash_deps(hasher: &mut KeyHasher, deps: &FileDeps, configs: &[ConfigFile]) -> PartHash {
    hasher.field(&deps.test_file);
    hasher.count(deps.modules.len() as u64);
    for (path, hash) in &deps.modules {
        hasher.field(path);
        hasher.field(hash);
    }
    let modules = hasher.take_part();
    for (path, hash) in configs {
        hasher.file(path, hash.as_ref());
    }
    hasher.end();
    modules
}

/// The parts of a file's key that are its own, after those of the run: the labels of `Part`s.
const FILE_PARTS: [&str; 3] = ["imports", "configuration", "snapshot"];

/// The key, and the parts of it that are the file's own (`FILE_PARTS`). Their files are named only
/// `with_files`: a miss is explained from them, and nothing else reads them.
fn file_key(
    global: &RunKey,
    inputs: &mut Inputs<'_>,
    scan: &ModuleGraphScan,
    test_file: &[u8],
    with_files: bool,
) -> Result<(Key, [Part; 3]), Uncacheable> {
    let mut deps = file_deps(scan, inputs.top_level_dir, test_file)?;
    deps.require_lockfile(global.has_lockfile)?;
    if !global.has_lockfile && Environment::of_file(test_file, global.environment).has_window() {
        return Err("its test environment is a package and there is no lockfile".into());
    }
    // The JSX options of the working directory's tsconfig.json hold for a file that no other one covers.
    (deps.dirs).insert(bun_paths::without_trailing_sep(inputs.top_level_dir).into());
    let configs = inputs.config_files(&deps.dirs)?;
    let snapshot_path = snapshot_file_path_of(test_file);
    let snapshot = inputs.file(&snapshot_path)?;
    let mut hasher = KeyHasher::new();
    hasher.field(&global.key);
    hasher.take_part();
    let hash = hash_deps(&mut hasher, &deps, &configs);
    let modules = match with_files {
        true => (deps.modules.into_iter())
            .map(|(path, hash)| (path, Some(hash)))
            .collect(),
        false => Vec::new(),
    };
    let imports = Part {
        label: FILE_PARTS[0].as_bytes().into(),
        hash,
        files: modules,
    };
    let configs = match with_files {
        true => configs,
        false => Vec::new(),
    };
    let configuration = Part::new(FILE_PARTS[1], &mut hasher, configs);
    hasher.file(b"snapshot", snapshot.as_ref());
    let snapshot = match with_files {
        true => vec![(inputs.relative(&snapshot_path), snapshot)],
        false => Vec::new(),
    };
    let snapshot = Part::new(FILE_PARTS[2], &mut hasher, snapshot);
    Ok((hasher.finish(), [imports, configuration, snapshot]))
}

/// The key of the result of a file that read `inputs` while it ran, and found them as they say.
fn result_key(file_key: &Key, inputs: &[Input]) -> Key {
    let mut hasher = KeyHasher::new();
    hasher.field(RESULT_KEY_FORMAT);
    hasher.field(file_key);
    for input in inputs {
        hasher.field(input.kind.name());
        hasher.field(&input.name);
        hasher.field(&input.state);
    }
    hasher.end();
    hasher.finish()
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum InputKind {
    /// A path that was asked about: whether it is there, what it is, how long it is.
    Stat,
    /// A path that was opened: what the file holds, or which names the directory has.
    Read,
    /// An environment variable that was looked up.
    Env,
    /// The environment variables were listed: every name and value.
    AllEnv,
    /// What SQLite has beside a database: `ReadKind::Log`.
    Log,
    /// Where the resolver finds a module.
    Module,
    /// The `st_mode` of a path that was asked for.
    Mode,
    /// What a path is and what this process may do with it: `test_inputs::Access`.
    Access,
}

impl InputKind {
    const ALL: [(InputKind, &'static [u8]); 8] = [
        (InputKind::Stat, b"stat"),
        (InputKind::Read, b"read"),
        (InputKind::Env, b"env"),
        (InputKind::AllEnv, b"allenv"),
        (InputKind::Log, b"log"),
        (InputKind::Module, b"module"),
        (InputKind::Mode, b"mode"),
        (InputKind::Access, b"access"),
    ];

    fn name(self) -> &'static [u8] {
        Self::ALL[self as usize].1
    }
}

/// One thing that a test file read while it ran, and what it was.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Debug)]
struct Input {
    kind: InputKind,
    /// A path relative to the working directory, with `/`, or the name of a variable. `*` for `AllEnv`. Of a
    /// `Module`: `Question::encode`.
    name: Box<[u8]>,
    /// One word. Of a path: `absent`, `file:<SHA-256 of its bytes>`, `dir:<SHA-256 of its names>`, `size:<bytes>`,
    /// `dir` or `other`, with `+x` for a file that can be executed. Of a variable: `unset` or
    /// `set:<SHA-256 of its value>`. Of a module: `none` or `at:<path>`. Of a `Mode`: `absent` or `mode:<st_mode>`. Of an
    /// `Access`: `Access::name`.
    state: Box<[u8]>,
}

impl Input {
    /// What changed, for `BUN_DEBUG_TEST_CACHE`.
    fn shown(&self) -> String {
        match self.kind {
            InputKind::Stat | InputKind::Read | InputKind::Log => {
                format!("{}", BStr::new(&self.name))
            }
            InputKind::Mode => format!("the mode of {}", BStr::new(&self.name)),
            InputKind::Access => format!("the access to {}", BStr::new(&self.name)),
            InputKind::Module => {
                let specifier = strings::split(&self.name, b"\n").nth(2).unwrap_or(b"");
                format!("the module that \"{}\" names", BStr::new(specifier))
            }
            InputKind::Env => format!("env {}", BStr::new(&self.name)),
            InputKind::AllEnv => "the environment".into(),
        }
    }
}

/// What `BUN_DEBUG_TEST_CACHE` needs to say why a file has a key that it never had: beside the results, under
/// names that the project, the isolation of the run and the test file give (`known_name`), there is
/// - per test file, the parts of the key that it last passed under (`part <hash> <label>` lines), and
/// - once, what each file that a key hashed was the last time a result was stored (`<state> <path>` lines).
///
/// A part whose hash differs is what changed, and the files of that part that are not what the second file says
/// are named. The second file is one for all the test files, so a file that changed before another test file
/// last passed is not named: the part alone is. Both are only ever read to print a line.
const PARTS_FORMAT: &[u8] = b"bun-test-cache-parts 1";
const FILES_FORMAT: &[u8] = b"bun-test-cache-files 1";
/// More files than this are not remembered: those that this run did not hash go first.
const MAX_KNOWN_FILES: usize = 50_000;
/// How many files a line names.
const MAX_NAMED: usize = 3;

type KnownFiles = BTreeMap<Box<[u8]>, Box<[u8]>>;

/// What a file that a key hashed was, as one word.
fn known_state(hash: Option<&ContentHash>) -> Box<[u8]> {
    match hash {
        Some(hash) => format!("{}", bun_core::fmt::hex_lower(&hash[..8]))
            .into_bytes()
            .into(),
        None => Box::from(&b"absent"[..]),
    }
}

/// The name, in the cache directory, of what is known of `test_file`'s last key, or without one of the files
/// of every key. Not a key: the path of the project is in it, so that two checkouts do not explain each other.
fn known_name(mode: &[u8], test_file: Option<&[u8]>) -> Key {
    let mut hasher = KeyHasher::new();
    hasher.field(match test_file {
        Some(_) => PARTS_FORMAT,
        None => FILES_FORMAT,
    });
    hasher.field(FileSystem::get().top_level_dir());
    hasher.field(mode);
    hasher.field(test_file.unwrap_or_default());
    hasher.finish()
}

fn encode_parts<'a>(
    key: &Key,
    test_file: &[u8],
    parts: impl Iterator<Item = (&'a [u8], &'a PartHash)>,
) -> Vec<u8> {
    let mut out = Vec::new();
    let _ = writeln!(out, "{}", BStr::new(PARTS_FORMAT));
    let _ = writeln!(out, "key {}", bun_core::fmt::hex_lower(key));
    let _ = writeln!(out, "file {}", BStr::new(test_file));
    for (label, hash) in parts {
        let _ = write!(out, "part {} ", bun_core::fmt::hex_lower(hash));
        write_word(&mut out, label);
        out.push(b'\n');
    }
    let _ = writeln!(out, "{}", BStr::new(ENTRY_END));
    out
}

/// The key as it is written, and the hash of each part by its label.
fn decode_parts(bytes: &[u8]) -> Option<(Box<[u8]>, KnownFiles)> {
    let body = bytes.strip_suffix(b"\n")?;
    let mut lines = strings::split(body, b"\n");
    if lines.next()? != PARTS_FORMAT {
        return None;
    }
    let key = lines.next()?.strip_prefix(b"key ")?;
    let mut parts = KnownFiles::new();
    let mut ended = false;
    for line in lines {
        if ended {
            return None;
        }
        if line == ENTRY_END {
            ended = true;
        } else if let Some(part) = line.strip_prefix(b"part ") {
            let (hash, label) = strings::split_once_char(part, b' ')?;
            parts.insert(read_word(label)?, hash.into());
        }
    }
    ended.then(|| (key.into(), parts))
}

fn encode_known_files(files: &KnownFiles) -> Vec<u8> {
    let mut out = Vec::new();
    let _ = writeln!(out, "{}", BStr::new(FILES_FORMAT));
    for (path, state) in files {
        out.extend_from_slice(state);
        out.push(b' ');
        write_word(&mut out, path);
        out.push(b'\n');
    }
    let _ = writeln!(out, "{}", BStr::new(ENTRY_END));
    out
}

/// Empty when it is not there, or cut short.
fn decode_known_files(bytes: &[u8]) -> KnownFiles {
    let decode = || {
        let body = bytes.strip_suffix(b"\n")?.strip_suffix(ENTRY_END)?;
        let mut lines = strings::split(body, b"\n");
        if lines.next()? != FILES_FORMAT {
            return None;
        }
        let mut files = KnownFiles::new();
        for line in lines.filter(|line| !line.is_empty()) {
            if files.len() >= MAX_KNOWN_FILES {
                return None;
            }
            let (state, path) = strings::split_once_char(line, b' ')?;
            files.insert(read_word(path)?, state.into());
        }
        Some(files)
    };
    decode().unwrap_or_default()
}

/// Which parts of a key are not what `before` says, and the files of them that are not what `known` says:
/// `imports changed: src/a.ts, src/b.ts; flags changed`. `None`: every part is as it was.
fn changed_parts<'a>(
    before: &KnownFiles,
    known: &KnownFiles,
    parts: impl Iterator<Item = &'a Part>,
) -> Option<String> {
    let mut changed: Vec<String> = Vec::new();
    let mut labels = BTreeSet::new();
    for part in parts {
        labels.insert(&*part.label);
        let hash = format!("{}", bun_core::fmt::hex_lower(&part.hash));
        if before.get(&part.label).map(|hash| &**hash) == Some(hash.as_bytes()) {
            continue;
        }
        let differing = (part.files.iter())
            .filter(|(path, hash)| known.get(path) != Some(&known_state(hash.as_ref())))
            .filter(|_| !known.is_empty());
        let mut names = String::new();
        for (index, (path, _)) in differing.clone().take(MAX_NAMED).enumerate() {
            names.push_str(if index == 0 { "" } else { ", " });
            let _ = core::fmt::Write::write_fmt(&mut names, format_args!("{}", BStr::new(path)));
        }
        match differing.count().saturating_sub(MAX_NAMED) {
            0 => {}
            more => {
                let _ = core::fmt::Write::write_fmt(&mut names, format_args!(" and {more} more"));
            }
        }
        let label = BStr::new(&part.label);
        let names_what_it_is = &*part.label == b"imports"
            || (part.label.starts_with(b"preload ") && !part.label.ends_with(b" configuration"));
        let line = match (names.is_empty(), names_what_it_is) {
            (true, _) => format!("{label} changed"),
            (false, true) => format!("{label} changed: {names}"),
            (false, false) if &*part.label == b"cacheInputs" => format!("{label} {names} changed"),
            (false, false) => format!("{names} changed"),
        };
        // A configuration file is above a preload and above the test file.
        if !changed.contains(&line) {
            changed.push(line);
        }
    }
    // A part that the key had and has no more: a variable that is no longer set, a preload that is not given.
    for label in before.keys().filter(|label| !labels.contains(&***label)) {
        changed.push(format!("{} changed", BStr::new(label)));
    }
    (!changed.is_empty()).then(|| changed.join("; "))
}

/// Of each variable that `Cache::all_env_state` hashes: the first bytes of the hash of its value.
type EnvDigests = BTreeMap<Box<[u8]>, Box<[u8]>>;
const ENV_DIGEST_BYTES: usize = 8;

/// How `now` differs from `before`, for `BUN_DEBUG_TEST_CACHE`. `None`: it does not, as far as they say.
fn env_difference(before: &EnvDigests, now: &EnvDigests) -> Option<String> {
    let removed = (before.keys()).filter(|name| !now.contains_key(*name));
    let differing = (now.iter()).filter_map(|(name, digest)| match before.get(name) {
        Some(known) if known == digest => None,
        Some(_) => Some((name, "changed")),
        None => Some((name, "added")),
    });
    let mut differing: Vec<_> = differing
        .chain(removed.map(|name| (name, "removed")))
        .collect();
    differing.sort_unstable();
    let mut names = String::new();
    for (index, (name, how)) in differing.iter().take(MAX_NAMED).enumerate() {
        names.push_str(if index == 0 { "" } else { ", " });
        let mut word = Vec::new();
        write_word(&mut word, name);
        let _ =
            core::fmt::Write::write_fmt(&mut names, format_args!("env {} {how}", BStr::new(&word)));
    }
    match differing.len().saturating_sub(MAX_NAMED) {
        0 => {}
        more => {
            let _ = core::fmt::Write::write_fmt(&mut names, format_args!(" and {more} more"));
        }
    }
    (!names.is_empty()).then_some(names)
}

/// What a test file read when it last passed, as stored under its key: `input <kind> <state> <name>` lines, and
/// for a file that listed the environment a `var <digest> <name>` line for each variable.
fn encode_record(key: &Key, test_file: &[u8], inputs: &[Input], env: &EnvDigests) -> Vec<u8> {
    let mut out = Vec::new();
    let _ = writeln!(out, "{}", BStr::new(RECORD_FORMAT));
    let _ = writeln!(out, "key {}", bun_core::fmt::hex_lower(key));
    let _ = writeln!(out, "file {}", BStr::new(test_file));
    for input in inputs {
        let _ = write!(
            out,
            "input {} {} ",
            BStr::new(input.kind.name()),
            BStr::new(&input.state)
        );
        write_word(&mut out, &input.name);
        out.push(b'\n');
    }
    for (name, digest) in env {
        let _ = write!(out, "var {} ", BStr::new(digest));
        write_word(&mut out, name);
        out.push(b'\n');
    }
    let _ = writeln!(out, "{}", BStr::new(ENTRY_END));
    out
}

/// `None`: not the list of this format for `key`.
fn decode_record(bytes: &[u8], key: &Key) -> Option<(Vec<Input>, EnvDigests)> {
    let body = bytes.strip_suffix(b"\n")?;
    let mut lines = strings::split(body, b"\n");
    if lines.next()? != RECORD_FORMAT {
        return None;
    }
    let hex = format!("{}", bun_core::fmt::hex_lower(key));
    let mut inputs = Vec::new();
    let mut env = EnvDigests::new();
    let (mut has_key, mut ended) = (false, false);
    for line in lines {
        if ended {
            return None;
        }
        if line == ENTRY_END {
            ended = true;
            continue;
        }
        let (name, value) = strings::split_once_char(line, b' ')?;
        match name {
            b"key" if value == hex.as_bytes() && !has_key => has_key = true,
            b"key" => return None,
            b"input" => {
                // A file on disk can have any number of these lines.
                // Each module can have two questions with it.
                if inputs.len() > 3 * test_inputs::MAX_INPUTS {
                    return None;
                }
                let mut words = strings::split(value, b" ");
                let kind = words.next()?;
                let (kind, _) = (InputKind::ALL.iter()).find(|(_, name)| *name == kind)?;
                let state = words.next().filter(|state| !state.is_empty())?;
                let name = read_word(words.next()?)?;
                if words.next().is_some() {
                    return None;
                }
                inputs.push(Input {
                    kind: *kind,
                    name,
                    state: state.into(),
                });
            }
            // Only ever read to print a line: one that is not as it should be is left out.
            b"var" => {
                let parsed = strings::split_once_char(value, b' ')
                    .and_then(|(digest, name)| Some((read_word(name)?, digest)));
                if let Some((name, digest)) = parsed
                    && env.len() < test_inputs::MAX_INPUTS
                {
                    env.insert(name, digest.into());
                }
            }
            _ => {}
        }
    }
    (has_key && ended).then_some((inputs, env))
}

/// What a test file read while it ran, as the process that ran it knows it.
pub(crate) struct RuntimeInputs {
    recorded: Recorded,
    /// When the file began to run, or the first of the files that it shares a global with: Unix nanoseconds.
    started_ns: u64,
    /// The file shares its global with the files that ran before it in the process, so what they read is here too.
    shared: bool,
}

impl RuntimeInputs {
    /// For the `FileDone` frame of a `--parallel` worker.
    pub(crate) fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let _ = writeln!(out, "t {}", self.started_ns);
        let _ = writeln!(out, "u {}", self.recorded.untracked);
        if self.shared {
            out.extend_from_slice(b"c\n");
        }
        if self.recorded.all_env {
            out.extend_from_slice(b"E\n");
        }
        for name in &self.recorded.env {
            out.extend_from_slice(b"e ");
            write_word(&mut out, name);
            out.push(b'\n');
        }
        for (path, kind) in &self.recorded.files {
            out.extend_from_slice(match kind {
                ReadKind::Log => b"l ",
                ReadKind::Stat => b"s ",
                ReadKind::Read => b"r ",
            });
            write_word(&mut out, path);
            out.push(b'\n');
        }
        for (path, mode) in &self.recorded.modes {
            // No type of file is 0.
            let _ = write!(out, "p {} ", mode.unwrap_or(0));
            write_word(&mut out, path);
            out.push(b'\n');
        }
        for (path, access) in &self.recorded.access {
            let _ = write!(out, "a {} ", access.to_number());
            write_word(&mut out, path);
            out.push(b'\n');
        }
        for path in &self.recorded.free {
            out.extend_from_slice(b"f ");
            write_word(&mut out, path);
            out.push(b'\n');
        }
        for asked in &self.recorded.resolutions {
            let _ = write!(out, "q {} ", u8::from(asked.is_esm));
            // No path is empty.
            write_word(&mut out, asked.answer.as_deref().unwrap_or(b""));
            for word in [&asked.from, &asked.specifier]
                .into_iter()
                .chain(&asked.paths)
            {
                out.push(b' ');
                write_word(&mut out, word);
            }
            out.push(b'\n');
        }
        for path in &self.recorded.modules {
            out.extend_from_slice(b"m ");
            write_word(&mut out, path);
            out.push(b'\n');
        }
        out.extend_from_slice(b".\n");
        out
    }

    /// `None`: not what `encode` writes, or cut short. Test code can write to the worker's channel.
    fn decode(bytes: &[u8]) -> Option<RuntimeInputs> {
        let body = bytes.strip_suffix(b".\n")?;
        let mut inputs = RuntimeInputs {
            recorded: Recorded::new(),
            started_ns: 0,
            shared: false,
        };
        let mut has_start = false;
        for line in strings::split(body, b"\n") {
            if line.is_empty() {
                continue;
            }
            let (tag, value) = strings::split_once_char(line, b' ').unwrap_or((line, b""));
            match tag {
                b"t" => {
                    inputs.started_ns = read_number(value)?;
                    has_start = true;
                }
                b"u" => inputs.recorded.untracked = read_number(value)?,
                b"c" => inputs.shared = true,
                b"E" => inputs.recorded.all_env = true,
                b"e" => {
                    inputs.recorded.env.insert(read_word(value)?);
                }
                b"m" => {
                    inputs.recorded.modules.insert(read_word(value)?);
                }
                b"p" => {
                    let (mode, path) = strings::split_once_char(value, b' ')?;
                    let mode: u32 = read_number(mode)?;
                    let mode = (mode != 0).then_some(mode);
                    inputs.recorded.modes.insert(read_word(path)?, mode);
                }
                b"a" => {
                    let (access, path) = strings::split_once_char(value, b' ')?;
                    let access = Access::from_number(read_number(access)?);
                    inputs.recorded.access.insert(read_word(path)?, access);
                }
                b"f" => {
                    inputs.recorded.free.insert(read_word(value)?);
                }
                b"q" => {
                    let mut words = strings::split(value, b" ");
                    let is_esm = words.next()? == b"1";
                    let answer = read_word(words.next()?)?;
                    inputs.recorded.resolutions.insert(Resolution {
                        is_esm,
                        answer: (!answer.is_empty()).then_some(answer),
                        from: read_word(words.next()?)?,
                        specifier: read_word(words.next()?)?,
                        paths: words.map(read_word).collect::<Option<_>>()?,
                    });
                }
                b"l" | b"s" | b"r" => {
                    let kind = match tag {
                        b"l" => ReadKind::Log,
                        b"s" => ReadKind::Stat,
                        _ => ReadKind::Read,
                    };
                    inputs.recorded.files.insert(read_word(value)?, kind);
                }
                _ => return None,
            }
        }
        let count = inputs.recorded.count();
        (has_start && count <= test_inputs::MAX_INPUTS).then_some(inputs)
    }
}

/// Follows what the test files of one process read: this one's, when a cache is here, or a `--parallel` worker's.
pub(crate) struct InputTracker {
    /// The files share a global (no `--isolate`, or `--isolate=modules`): a module that one of them loaded, and
    /// what it read then, is not loaded again for the next. So each file has read what those before it have.
    /// The modules themselves are not handed on: an edit to one test file would run every file after it.
    shared: bool,
    so_far: RefCell<Recorded>,
    started_ns: Cell<u64>,
}

impl InputTracker {
    pub(crate) fn new(vm: &VirtualMachine) -> InputTracker {
        InputTracker {
            shared: !vm.test_isolation_enabled.get() || vm.test_isolation_state.shares_global.get(),
            so_far: RefCell::new(Recorded::new()),
            started_ns: Cell::new(0),
        }
    }

    pub(crate) fn begin_file(&self) {
        if self.shared && self.started_ns.get() != 0 {
            return;
        }
        // What was read before the first file, or between two that share nothing, is of no file.
        drop(test_inputs::take());
        (self.started_ns).set(bun_core::time::nano_timestamp().max(1) as u64);
    }

    pub(crate) fn end_file(&self) -> RuntimeInputs {
        let mut so_far = self.so_far.borrow_mut();
        match self.shared {
            true => so_far.merge(test_inputs::take()),
            false => *so_far = test_inputs::take(),
        }
        RuntimeInputs {
            recorded: so_far.clone(),
            started_ns: self.started_ns.get(),
            shared: self.shared,
        }
    }
}

/// `--cache` was asked for, or this is a worker of a run that stores: `process.env` has to say what is read of
/// it. Before the first global object is made.
pub(crate) fn prepare(ctx: &Command::ContextData) {
    if ctx.test_options.cache == Some(true) || ctx.test_options.test_worker_inputs.is_some() {
        test_inputs::wrap_env();
    }
}

/// What is below the project but is never an input: the cache itself, and the directory for temporary files.
fn not_inputs(project_root: &[u8]) -> Vec<Box<[u8]>> {
    let top_level_dir = FileSystem::get().top_level_dir();
    let temporary = Path::resolve(&[top_level_dir, bun_resolver::fs::RealFS::tmpdir_path()]);
    (cache_dir().into_iter().chain([temporary]))
        .filter(|dir| {
            matches!(bun_paths::strip_prefix(dir, project_root), Some(below) if !below.is_empty())
        })
        .map(|dir| dir.as_bytes().into())
        .collect()
}

/// A `--parallel` worker of a run that stores results: records what its files read below `project_root`.
pub(crate) fn start_recording_in_worker(project_root: &[u8]) {
    test_inputs::start(project_root, not_inputs(project_root));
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
    /// `None`: what the file read is not known.
    inputs: Option<RuntimeInputs>,
}

/// When a file was last modified, or the directory that would hold it: Unix nanoseconds.
#[derive(Clone, Copy)]
struct Modified {
    ns: i128,
    /// The time has no fraction of a second.
    is_coarse: bool,
}

impl Modified {
    fn of(stat: &bun_sys::Stat) -> Modified {
        let time = bun_sys::stat_mtime(stat);
        Modified {
            ns: i128::from(time.sec) * 1_000_000_000 + i128::from(time.nsec),
            is_coarse: time.nsec == 0,
        }
    }

    /// Whether it may have been since `started_ns` that it was modified.
    fn is_since(self, started_ns: u64) -> bool {
        let margin = match self.is_coarse {
            true => MODIFIED_MARGIN_COARSE_NS,
            false => MODIFIED_MARGIN_NS,
        };
        self.ns + margin >= i128::from(started_ns)
    }
}

/// What tells a file from itself after a change, for as long as one run lasts.
type StatSignature = (u64, i64, i128, i64, i64);

fn stat_signature(stat: &bun_sys::Stat) -> StatSignature {
    let changed = bun_sys::stat_ctime(stat);
    (
        stat.st_ino as u64,
        stat.st_size as i64,
        Modified::of(stat).ns,
        changed.sec,
        changed.nsec,
    )
}

fn hex_state(prefix: &str, hash: &ContentHash) -> Box<[u8]> {
    format!("{prefix}{}", bun_core::fmt::hex_lower(hash))
        .into_bytes()
        .into()
}

fn mode_state(mode: Option<u32>) -> Box<[u8]> {
    match mode {
        Some(mode) => format!("mode:{mode:o}").into_bytes().into(),
        None => Box::from(&b"absent"[..]),
    }
}

/// The names in a directory, and whether each is a file, a directory or something else.
fn hash_names(dir: &[u8]) -> bun_sys::Result<ContentHash> {
    let dir = bun_sys::Dir::open(dir)?;
    let mut names: Vec<Box<[u8]>> = Vec::new();
    let mut iterator = bun_sys::dir_iterator::iterate(dir.fd());
    while let Some(entry) = iterator.next()? {
        let kind: &[u8] = match entry.kind() {
            bun_sys::EntryKind::File => b"/file",
            bun_sys::EntryKind::Directory => b"/dir",
            _ => b"/other",
        };
        names.push([entry.name.slice_u8(), kind].concat().into());
    }
    names.sort_unstable();
    let mut hasher = KeyHasher::new();
    for name in &names {
        hasher.field(name);
    }
    Ok(hasher.finish())
}

fn hash_value(value: &[u8]) -> ContentHash {
    let mut hash: ContentHash = [0; SHA256::DIGEST];
    SHA256::hash(value, &mut hash);
    hash
}

fn now_ns() -> u64 {
    bun_core::Timespec::now(bun_core::TimespecMockMode::ForceRealTime).ns()
}

fn unix_seconds() -> i64 {
    bun_core::time::milli_timestamp() / 1000
}

/// In the cache directory `root`: `<entries dir>/<first byte of the key>`, and the entry in it.
fn entry_path_in(root: &[u8], key: &Key) -> (Path, Path) {
    let hex = format!("{}", bun_core::fmt::hex_lower(key));
    let dir = Path::from_parts(&[root, ENTRIES_SUBDIR, &hex.as_bytes()[..2]]);
    let entry = Path::from_parts(&[dir.as_bytes(), hex.as_bytes()]);
    (dir, entry)
}

/// What the keys of a run hashed, by absolute path.
struct HashedFiles {
    /// Of every key: the lockfile, `bunfig.toml`, the preloads and what they import, and so on.
    of_run: Vec<(Box<[u8]>, Option<ContentHash>)>,
    /// `Inputs::files` and `Inputs::configs`.
    files: HashMap<Box<[u8]>, Option<ContentHash>>,
    configs: HashMap<Box<[u8]>, Rc<[Box<[u8]>]>>,
    /// Without a file that was modified as it was hashed, or just before: only its bytes can tell.
    signatures: HashMap<Box<[u8]>, StatSignature>,
}

impl HashedFiles {
    /// Whether `path` is what the key says. With `is_untouched` it must not have been written since, not even
    /// with the same bytes: what a test file loaded in between is not known.
    fn holds(&self, path: &[u8], hash: Option<&ContentHash>, is_untouched: bool) -> bool {
        let stat = (bun_sys::stat(&Path::from(path)).ok())
            .filter(|stat| bun_sys::is_regular_file(stat.st_mode as _));
        let (hash, stat) = match (hash, stat) {
            (None, None) => return true,
            (Some(hash), Some(stat)) => (hash, stat),
            _ => return false,
        };
        match self.signatures.get(path) {
            Some(known) if *known == stat_signature(&stat) => true,
            Some(_) if is_untouched => false,
            _ => hash_file(path).is_ok_and(|now| now.as_ref() == Some(hash)),
        }
    }
}

/// A test file that was not run, and the result that stands for it.
struct Replayed {
    test_file: Interned,
    entry: Entry,
    /// Where the result is: its name says what the file read.
    result: Path,
}

/// What `import "./name"` can find a file by: `name.ts` and `name.test.ts` have it in common.
fn stem(name: &[u8]) -> Box<[u8]> {
    let end = strings::index_of_char(&name[1.min(name.len())..], b'.');
    let mut stem: Box<[u8]> = name[..end.map_or(name.len(), |at| at as usize + 1)].into();
    // The file system may not tell them apart.
    stem.make_ascii_lowercase();
    stem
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
    /// Under `--watch`: every file that a key has hashed, or looked for, and every file that a test file read when
    /// it ran. A file that is not run is not loaded, so nothing else watches what it depends on.
    inputs: RefCell<Vec<Box<[u8]>>>,
    watches: bool,
    explain: bool,
    /// What the files that this process runs read.
    tracker: InputTracker,
    /// Of the keys: what a test file loads that is in it is not listed again as something it read.
    scan: Option<ModuleGraphScan>,
    /// Without `--isolate`, by worker: `hand_on_modules`. `None`: what a file of that process read is not known.
    handed_on: RefCell<HashMap<usize, Option<BTreeSet<Box<[u8]>>>>>,
    /// The modules of the preloads, relative to the working directory: in every key.
    preload_modules: BTreeSet<Box<[u8]>>,
    /// The directory of the lockfile, or the working directory: only what is below it is an input.
    project_root: Box<[u8]>,
    /// The environment as it was before a test could change it.
    env: BTreeMap<Box<[u8]>, Box<[u8]>>,
    cache_env: Vec<Box<[u8]>>,
    /// By absolute path: what a file or a directory was when this run last looked, and what told it then.
    states: RefCell<HashMap<Box<[u8]>, (StatSignature, Box<[u8]>)>>,
    /// What the keys of the run hashed, to see whether they still say what is there.
    hashed_files: HashedFiles,
    /// The files whose stored result stands for a run, for as long as `recheck` finds that it does.
    replayed: RefCell<Vec<Replayed>>,
    /// The names in the directories where a new file could change what a replayed file imports, before another ran.
    names: RefCell<HashMap<Box<[u8]>, BTreeSet<Box<[u8]>>>>,
    /// A test file has run, so what the resolver knows of a directory can be old.
    has_run: Cell<bool>,
    /// The isolation flags of the run: results under each are explained apart (`known_name`).
    mode: Box<[u8]>,
    /// The parts of every key of the run, and by absolute path those of each file's own (`FILE_PARTS`).
    run_parts: Vec<(Box<[u8]>, PartHash)>,
    file_parts: StringHashMap<[PartHash; 3]>,
    /// What the files that the keys hashed are now, apart from the modules of the test files. For `KnownFiles`.
    hashed: Vec<(Box<[u8]>, Box<[u8]>)>,
    /// The modules of the test files whose results this run has stored, and what they are.
    stored_modules: RefCell<KnownFiles>,
    /// With `explain`, by absolute path: which parts of a key are not those of the file's last pass.
    changed: StringHashMap<String>,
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

        let began_ns = bun_core::time::nano_timestamp().max(1) as u64;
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

        let mut of_run: Vec<(Box<[u8]>, Option<ContentHash>)> = (inputs.files.iter())
            .map(|(path, hash)| (path.clone(), *hash))
            .collect();

        let mode: Box<[u8]> = (execution_flags(ctx).iter())
            .filter(|flag| flag.starts_with(b"--isolate") || flag.starts_with(b"--no-isolate"))
            .flat_map(|flag| flag.iter().copied())
            .collect();
        // Only read to say why a file missed.
        let known = match (explain, &dir) {
            (true, Some(dir)) => {
                let (_, path) = entry_path_in(dir, &known_name(&mode, None));
                let bytes = bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes());
                Some(bytes.map_or_else(|_| KnownFiles::new(), |bytes| decode_known_files(&bytes)))
            }
            _ => None,
        };
        let mut keys = StringHashMap::default();
        let mut file_parts = StringHashMap::default();
        let mut changed = StringHashMap::default();
        for test_file in test_files {
            let relative = relative_to_root(top_level_dir, test_file.as_bytes());
            let excluded_by = (ctx.test_options.cache_exclude.iter())
                .find(|glob| bun_glob::r#match(glob, &relative).matches());
            let key = match (&shared, excluded_by) {
                (_, Some(glob)) => Err(format!("cacheExclude has \"{}\"", BStr::new(glob))),
                (Ok((scan, global)), None) => {
                    file_key(global, &mut inputs, scan, test_file.as_bytes(), explain).map(
                        |(key, parts)| {
                            let before = (known.as_ref().zip(dir.as_ref())).and_then(|(_, dir)| {
                                let name = known_name(&mode, Some(&relative));
                                let (_, path) = entry_path_in(dir, &name);
                                let bytes =
                                    bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes());
                                decode_parts(&bytes.ok()?)
                            });
                            let hex = format!("{}", bun_core::fmt::hex_lower(&key));
                            if let (Some(known), Some((key_before, before))) = (&known, before)
                                && *key_before != *hex.as_bytes()
                                && let Some(why) =
                                    changed_parts(&before, known, global.parts.iter().chain(&parts))
                            {
                                changed.put(test_file.as_bytes(), why);
                            }
                            let hashes = parts.map(|part| part.hash);
                            file_parts.put(test_file.as_bytes(), hashes);
                            key
                        },
                    )
                }
                (Err(why), None) => Err(why.clone()),
            };
            if explain {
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
                keys.put(test_file.as_bytes(), key);
            }
        }
        if explain {
            Output::flush();
        }
        let project_root: Box<[u8]> = inputs.project_root.into();
        let mut hashed: Vec<(Box<[u8]>, Box<[u8]>)> = (inputs.files.iter())
            .map(|(path, hash)| (inputs.relative(path), known_state(hash.as_ref())))
            .collect();
        let mut run_parts = Vec::new();
        if let Ok((_, global)) = &shared {
            for part in &global.parts {
                run_parts.push((part.label.clone(), part.hash));
                let files = part.files.iter();
                hashed.extend(files.map(|(path, hash)| (path.clone(), known_state(hash.as_ref()))));
            }
        }
        let mut watched: Vec<Box<[u8]>> = Vec::new();
        if vm.is_watcher_enabled() {
            watched.extend(inputs.files.keys().cloned());
            if let Ok((scan, _)) = &shared {
                watched.extend(scan.module_graph_files().map(Box::from));
            }
        }
        let root = dir?;
        let scan = shared.ok().map(|(scan, _)| scan);
        let mut preload_modules = BTreeSet::new();
        if let Some(scan) = &scan {
            for preload in find_files_of_preloads(vm, &ctx.preloads) {
                if let Ok(deps) = file_deps(scan, top_level_dir, &preload) {
                    of_run.extend((deps.modules.iter()).map(|(path, hash)| {
                        let path = Path::resolve(&[
                            top_level_dir,
                            &bun_paths::portable::from_portable(path),
                        ]);
                        (path.as_bytes().into(), Some(*hash))
                    }));
                    preload_modules.extend(deps.modules.into_iter().map(|(path, _)| path));
                }
            }
        }
        let loader: &bun_dotenv::Loader = vm.transpiler.get().env();
        let env = (loader.map.map.iter())
            .map(|(name, value)| (Box::from(&**name), Box::from(&*value.value)))
            .collect();
        let mut signatures = HashMap::new();
        if !keys.is_empty() {
            let modules = scan.iter().flat_map(ModuleGraphScan::module_graph_files);
            for path in modules.chain(inputs.files.keys().map(|path| &**path)) {
                if let Ok(stat) = bun_sys::stat(&Path::from(path))
                    && !Modified::of(&stat).is_since(began_ns)
                {
                    signatures.insert(Box::from(path), stat_signature(&stat));
                }
            }
            test_inputs::start(&project_root, not_inputs(&project_root));
        }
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
            inputs: RefCell::new(watched),
            watches: vm.is_watcher_enabled(),
            explain,
            tracker: InputTracker::new(vm),
            scan,
            preload_modules,
            project_root,
            env,
            cache_env: ctx.test_options.cache_env.clone(),
            states: RefCell::new(HashMap::new()),
            hashed_files: HashedFiles {
                of_run,
                files: inputs.files,
                configs: inputs.configs,
                signatures,
            },
            replayed: RefCell::new(Vec::new()),
            names: RefCell::new(HashMap::new()),
            has_run: Cell::new(false),
            mode,
            run_parts,
            file_parts,
            hashed,
            stored_modules: RefCell::new(KnownFiles::new()),
            handed_on: RefCell::new(HashMap::default()),
            changed,
        })
    }

    pub(crate) fn hits(&self) -> u32 {
        self.hits.get()
    }

    /// Under `--watch`, what the watcher has to watch for the files that were not run, and what those that ran read.
    pub(crate) fn inputs(&self) -> Vec<Box<[u8]>> {
        self.inputs.take()
    }

    /// Only what is read below it is an input: what a `--parallel` worker has to be told.
    pub(crate) fn project_root(&self) -> &[u8] {
        &self.project_root
    }

    /// What `path` is now, as the one word of an `Input`, and when it became that.
    fn file_state(&self, path: &[u8], kind: ReadKind) -> bun_sys::Result<(Box<[u8]>, Modified)> {
        let (state, modified) = self.followed_state(path, kind)?;
        let name = Path::from(path);
        let mut buffer = bun_paths::path_buffer_pool::get();
        let Ok(length) = bun_sys::readlink(&name, &mut buffer[..]) else {
            return Ok((state, modified));
        };
        // `fs.readlink()` and `fs.realpath()` say where the link leads.
        let target = match bun_paths::strip_prefix(&buffer[..length], &self.project_root) {
            Some(below) => below,
            None => &buffer[..length],
        };
        let target = hash_value(target);
        let state = format!(
            "{}+link:{}",
            BStr::new(&state),
            bun_core::fmt::hex_lower(&target)
        );
        let link = Modified::of(&bun_sys::lstat(&name)?);
        let last = if link.ns > modified.ns {
            link
        } else {
            modified
        };
        Ok((state.into_bytes().into(), last))
    }

    /// As `file_state`, of what a symbolic link at `path` leads to.
    fn followed_state(
        &self,
        path: &[u8],
        kind: ReadKind,
    ) -> bun_sys::Result<(Box<[u8]>, Modified)> {
        use bun_sys::{E, FileKind};
        let stat = match bun_sys::stat(&Path::from(path)) {
            Ok(stat) => stat,
            Err(err) if matches!(err.get_errno(), E::ENOENT | E::ENOTDIR) => {
                // What makes or removes it modifies the directory that holds it, or one above that.
                let holder = (bun_paths::ancestors(path).skip(1))
                    .find_map(|dir| bun_sys::stat(&Path::from(dir)).ok());
                let modified = holder.map_or(
                    Modified {
                        ns: i128::MAX / 2,
                        is_coarse: false,
                    },
                    |stat| Modified::of(&stat),
                );
                return Ok((Box::from(&b"absent"[..]), modified));
            }
            Err(err) => return Err(err),
        };
        let modified = Modified::of(&stat);
        let file_kind = bun_sys::kind_from_mode(stat.st_mode as _);
        if kind == ReadKind::Log && stat.st_size == 0 {
            return Ok((Box::from(&b"absent"[..]), modified));
        }
        // `fs.accessSync()` and `Bun.which()` ask for it.
        let suffix = match file_kind == FileKind::File && stat.st_mode & 0o111 != 0 {
            true => "+x",
            false => "",
        };
        let state: Box<[u8]> = match (file_kind, kind) {
            (FileKind::File, ReadKind::Stat) => {
                format!("size:{}{suffix}", stat.st_size).into_bytes().into()
            }
            (FileKind::Directory, ReadKind::Stat) => Box::from(&b"dir"[..]),
            (FileKind::File | FileKind::Directory, ReadKind::Read | ReadKind::Log) => {
                let signature = stat_signature(&stat);
                if let Some((known, state)) = self.states.borrow().get(path)
                    && *known == signature
                {
                    return Ok((state.clone(), modified));
                }
                let state = match file_kind {
                    FileKind::File => {
                        let contents = bun_sys::File::read_from(bun_sys::Fd::cwd(), path)?;
                        let mut state = hex_state("file:", &hash_value(&contents)).into_vec();
                        state.extend_from_slice(suffix.as_bytes());
                        state.into()
                    }
                    _ => hex_state("dir:", &hash_names(path)?),
                };
                (self.states.borrow_mut()).insert(path.into(), (signature, state.clone()));
                state
            }
            // Reading a FIFO would wait for its writer.
            _ => Box::from(&b"other"[..]),
        };
        Ok((state, modified))
    }

    fn env_state(&self, name: &[u8]) -> Box<[u8]> {
        // On Windows `process.env.Path` is `PATH`.
        let value = match cfg!(windows) {
            true => (self.env.iter())
                .find_map(|(known, value)| known.eq_ignore_ascii_case(name).then_some(value)),
            false => self.env.get(name),
        };
        match value {
            Some(value) => hex_state("set:", &hash_value(value)),
            None => Box::from(&b"unset"[..]),
        }
    }

    fn all_env_state(&self) -> Box<[u8]> {
        let mut hasher = KeyHasher::new();
        for (name, value) in &self.env {
            if !UNTRACKED_ENV.contains(&&**name) && !VOLATILE_ENV.contains(&&**name) {
                hasher.field(name);
                hasher.field(value);
            }
        }
        hex_state("set:", &hasher.finish())
    }

    fn env_digests(&self) -> EnvDigests {
        let digest = |value: &[u8]| {
            format!(
                "{}",
                bun_core::fmt::hex_lower(&hash_value(value)[..ENV_DIGEST_BYTES])
            )
        };
        (self.env.iter())
            .filter(|(name, _)| {
                !UNTRACKED_ENV.contains(&&***name) && !VOLATILE_ENV.contains(&&***name)
            })
            .map(|(name, value)| (name.clone(), digest(value).into_bytes().into()))
            .collect()
    }

    fn absolute(&self, relative: &[u8]) -> Path {
        Path::resolve(&[
            FileSystem::get().top_level_dir(),
            &bun_paths::portable::from_portable(relative),
        ])
    }

    /// What `input` is now. `None`: it cannot be read.
    fn current_state(&self, input: &Input) -> Option<Box<[u8]>> {
        let kind = match input.kind {
            InputKind::Env => return Some(self.env_state(&input.name)),
            InputKind::AllEnv => return Some(self.all_env_state()),
            InputKind::Module => {
                let asked = self.decode_question(&input.name)?;
                if self.has_run.get() {
                    VirtualMachine::get().forget_folders_of(&asked);
                }
                let answer = VirtualMachine::get().resolve_again(&asked);
                return Some(self.answer_state(answer.as_deref()));
            }
            InputKind::Mode => {
                let mode = test_inputs::mode_of(self.absolute(&input.name).as_bytes());
                return Some(mode_state(mode));
            }
            InputKind::Access => {
                let access = Access::of(self.absolute(&input.name).as_bytes());
                return Some(access.name().into_bytes().into());
            }
            InputKind::Log => ReadKind::Log,
            InputKind::Stat => ReadKind::Stat,
            InputKind::Read => ReadKind::Read,
        };
        let path = self.absolute(&input.name);
        if self.watches {
            self.inputs.borrow_mut().push(path.as_bytes().into());
        }
        (self.file_state(&path, kind).ok()).map(|(state, _)| state)
    }

    /// A question to the resolver, as the name of an input: a line for whether it is as `import` or `require()`
    /// asks and whether the specifier is a path of the project, and one each for the directory it was asked from,
    /// the specifier and each of `paths`. The paths are relative to the working directory.
    fn encode_question(&self, asked: &Resolution) -> Box<[u8]> {
        let top_level_dir = FileSystem::get().top_level_dir();
        let is_of_project = bun_paths::is_absolute(&asked.specifier)
            && bun_paths::strip_prefix(&asked.specifier, &self.project_root).is_some();
        let mut lines: Vec<Box<[u8]>> = vec![
            Box::from(match (asked.is_esm, is_of_project) {
                (true, false) => &b"import"[..],
                (true, true) => b"import-path",
                (false, false) => b"require",
                (false, true) => b"require-path",
            }),
            relative_to_root(top_level_dir, &asked.from),
            match is_of_project {
                true => relative_to_root(top_level_dir, &asked.specifier),
                false => asked.specifier.clone(),
            },
        ];
        lines.extend((asked.paths.iter()).map(|path| relative_to_root(top_level_dir, path)));
        lines.join(&b'\n').into()
    }

    fn decode_question(&self, name: &[u8]) -> Option<Resolution> {
        let mut lines = strings::split(name, b"\n");
        let absolute = |path: &[u8]| -> Box<[u8]> { self.absolute(path).as_bytes().into() };
        let (is_esm, is_of_project) = match lines.next()? {
            b"import" => (true, false),
            b"import-path" => (true, true),
            b"require" => (false, false),
            b"require-path" => (false, true),
            _ => return None,
        };
        let from = absolute(lines.next()?);
        let specifier = lines.next()?;
        Some(Resolution {
            is_esm,
            from,
            specifier: match is_of_project {
                true => absolute(specifier),
                false => specifier.into(),
            },
            paths: lines.map(absolute).collect(),
            answer: None,
        })
    }

    fn answer_state(&self, answer: Option<&[u8]>) -> Box<[u8]> {
        let Some(path) = answer else {
            return Box::from(&b"none"[..]);
        };
        let mut state = b"at:".to_vec();
        let top_level_dir = FileSystem::get().top_level_dir();
        match bun_paths::strip_prefix(path, &self.project_root) {
            Some(_) => write_word(&mut state, &relative_to_root(top_level_dir, path)),
            None => write_word(&mut state, path),
        }
        state.into()
    }

    /// Where a module that no scan has found was loaded from depends on what is beside it too: `./dir/name` is
    /// `name.ts` until there is a `name.tsx`.
    fn questions_of_module(path: &[u8]) -> impl Iterator<Item = Resolution> {
        let named = |path: &[u8]| {
            let name = bun_paths::basename(path);
            let extension = bun_paths::extension(name).len();
            let stem = &name[..name.len() - extension];
            let from = bun_paths::dirname_or_root(path);
            (!stem.is_empty()).then(|| Resolution {
                is_esm: false,
                from: from.into(),
                specifier: [b"./", stem].concat().into(),
                paths: Vec::new(),
                answer: None,
            })
        };
        let holder = bun_paths::dirname_or_root(path);
        let is_index = bun_paths::basename(path).starts_with(b"index.");
        (named(path).into_iter()).chain(is_index.then(|| Resolution {
            is_esm: false,
            from: bun_paths::dirname_or_root(holder).into(),
            specifier: [b"./", bun_paths::basename(holder)].concat().into(),
            paths: Vec::new(),
            answer: None,
        }))
    }

    /// What the file read, as it is stored. `Err`: why its result cannot be stored.
    fn inputs_of(&self, test_file: &[u8], read: &RuntimeInputs) -> Result<Vec<Input>, String> {
        let top_level_dir = FileSystem::get().top_level_dir();
        let who = match read.shared {
            true => "it, or a file that ran before it in the same process,",
            false => "it",
        };
        let untracked = [
            (untracked::SPAWN, "spawned a child process"),
            (untracked::SHELL, "ran a shell command"),
            (
                untracked::BUILD,
                "called Bun.build() or served an HTML file",
            ),
            (untracked::COPY, "copied a directory with fs.cp()"),
            (
                untracked::WATCH,
                "watched a directory and all below it with fs.watch()",
            ),
            (untracked::CC, "compiled C with cc() of bun:ffi"),
            (untracked::TOO_MANY, "read too many files or variables"),
        ];
        if let Some((_, what)) =
            (untracked.iter()).find(|(bit, _)| read.recorded.untracked & bit != 0)
        {
            return Err(format!("{who} {what}"));
        }
        if let Some(changed) = self.changed_since_hashed(test_file, true) {
            return Err(format!(
                "{} was modified while this run went on",
                BStr::new(&changed)
            ));
        }
        // The modules that the key has hashed.
        let in_key = match &self.scan {
            Some(scan) => file_deps(scan, top_level_dir, test_file)?.modules,
            None => Vec::new(),
        };
        // A worker says what it will: only what a file of the project could have read is looked at.
        let name_of = |path: &[u8]| -> Option<Box<[u8]>> {
            bun_paths::strip_prefix(path, &self.project_root)?;
            let name = relative_to_root(top_level_dir, path);
            Some(match name.is_empty() {
                true => Box::from(&b"."[..]),
                false => name,
            })
        };
        let mut inputs = Vec::new();
        let modes = (read.recorded.modes.iter())
            .map(|(path, &mode)| (InputKind::Mode, path, mode_state(mode)));
        let accesses = (read.recorded.access.iter())
            .map(|(path, access)| (InputKind::Access, path, access.name().into_bytes().into()));
        for (kind, path, state) in modes.chain(accesses) {
            let Some(name) = name_of(path) else {
                continue;
            };
            let input = Input { kind, name, state };
            if self.current_state(&input).as_deref() != Some(&*input.state) {
                let shown = BStr::new(&input.name);
                return Err(format!(
                    "{shown} was made, removed or given other permissions while it ran"
                ));
            }
            inputs.push(input);
        }
        for path in &read.recorded.free {
            let Some(name) = name_of(path) else {
                continue;
            };
            if bun_sys::lstat(&Path::from(&**path)).is_ok() {
                let shown = BStr::new(&name);
                return Err(format!(
                    "it made {shown} where nothing may be, and did not remove it"
                ));
            }
            inputs.push(Input {
                kind: InputKind::Stat,
                name,
                state: Box::from(&b"absent"[..]),
            });
        }
        let mut questions = BTreeSet::new();
        let files = (read.recorded.files.iter()).map(|(path, kind)| (path, *kind));
        // A file that was read both ways is listed once: `files` has it.
        let modules = (read.recorded.modules.iter())
            .filter(|path| !read.recorded.files.contains_key(*path))
            .map(|path| (path, ReadKind::Read));
        for (path, kind) in files.chain(modules) {
            let Some(name) = name_of(path) else {
                continue;
            };
            let is_in_key = (in_key
                .binary_search_by(|(module, _)| module.cmp(&name))
                .is_ok())
                || self.preload_modules.contains(&name);
            if is_in_key {
                continue;
            }
            if read.recorded.modules.contains(path) {
                questions.extend(Self::questions_of_module(path));
            }
            let shown = BStr::new(&name);
            let (state, modified) = self
                .file_state(path, kind)
                .map_err(|err| format!("cannot read {shown}: {}", BStr::new(err.name())))?;
            // SQLite may have made the file and removed it. What it held is in the database, which was then modified.
            let is_absent_log = kind == ReadKind::Log && *state == *b"absent";
            if !is_absent_log && modified.is_since(read.started_ns) {
                return Err(format!("{shown} was modified while it ran, or just before"));
            }
            if self.watches {
                self.inputs.borrow_mut().push(path.clone());
            }
            inputs.push(Input {
                kind: match kind {
                    ReadKind::Log => InputKind::Log,
                    ReadKind::Stat => InputKind::Stat,
                    ReadKind::Read => InputKind::Read,
                },
                name,
                state,
            });
        }
        for asked in &read.recorded.resolutions {
            inputs.push(Input {
                kind: InputKind::Module,
                name: self.encode_question(asked),
                state: self.answer_state(asked.answer.as_deref()),
            });
        }
        for asked in questions {
            VirtualMachine::get().forget_folders_of(&asked);
            let answer = VirtualMachine::get().resolve_again(&asked);
            if let Some(answer) = &answer {
                // It may have appeared after the module was loaded.
                let is_new = bun_sys::lstat(&Path::from(&**answer))
                    .map_or(true, |stat| Modified::of(&stat).is_since(read.started_ns));
                if is_new {
                    let shown = relative_to_root(top_level_dir, answer);
                    let shown = BStr::new(&shown);
                    return Err(format!("{shown} was modified while it ran, or just before"));
                }
            }
            inputs.push(Input {
                kind: InputKind::Module,
                name: self.encode_question(&asked),
                state: self.answer_state(answer.as_deref()),
            });
        }
        if read.recorded.all_env {
            inputs.push(Input {
                kind: InputKind::AllEnv,
                name: Box::from(&b"*"[..]),
                state: self.all_env_state(),
            });
        } else {
            for name in &read.recorded.env {
                if is_tracked_env(name, &self.cache_env) || UNTRACKED_ENV.contains(&&**name) {
                    continue;
                }
                inputs.push(Input {
                    kind: InputKind::Env,
                    name: name.clone(),
                    state: self.env_state(name),
                });
            }
        }
        inputs.sort_unstable();
        inputs.dedup();
        let mut stored_modules = self.stored_modules.borrow_mut();
        for (path, hash) in in_key {
            stored_modules.insert(path, known_state(Some(&hash)));
        }
        Ok(inputs)
    }

    /// `<entries dir>/<first byte of the key>`, and the entry in it.
    fn entry_path(&self, key: &Key) -> (Path, Path) {
        entry_path_in(&self.root, key)
    }

    /// The stored result, and the two files that hold it. `Err`: why the file has to run, or `None` if `begin`
    /// has said why it has no key.
    fn lookup(&self, test_file: &[u8]) -> Result<(Entry, [Path; 2]), Option<String>> {
        let key = self.keys.get(test_file).ok_or(None)?;
        let no_entry = || Some(String::from("no entry"));
        let (_, record_path) = self.entry_path(key);
        let bytes =
            bun_sys::File::read_from(bun_sys::Fd::cwd(), record_path.as_bytes()).map_err(|_| {
                match self.changed.get(test_file) {
                    Some(changed) => Some(format!("no entry: {changed}")),
                    None => no_entry(),
                }
            })?;
        let (mut inputs, env) = decode_record(&bytes, key)
            .ok_or_else(|| Some(String::from("the list of what it read is not valid")))?;
        // What the list says is what was found when it was written: what is found now names the result.
        let mut changed = None;
        for input in &mut inputs {
            let now = (self.current_state(input)).unwrap_or_else(|| Box::from(&b"unreadable"[..]));
            if now != input.state {
                changed = changed.or_else(|| {
                    // A list that a build before the names wrote has none.
                    let named = (input.kind == InputKind::AllEnv && !env.is_empty())
                        .then(|| env_difference(&env, &self.env_digests()))
                        .flatten();
                    Some(named.unwrap_or_else(|| format!("{} changed", input.shown())))
                });
                input.state = now;
            }
        }
        let result = result_key(key, &inputs);
        let (_, path) = self.entry_path(&result);
        let bytes = bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes()).map_err(
            |_| match changed {
                Some(changed) => Some(changed),
                None => no_entry(),
            },
        )?;
        let entry = Entry::decode(&bytes, &result)
            .ok_or_else(|| Some(String::from("the entry is not valid")))?;
        if self.needs_lines && !entry.has_lines {
            return Err(Some(String::from(
                "the entry has no line numbers for the JUnit report",
            )));
        }
        Ok((entry, [record_path, path]))
    }

    /// A file that the key of `test_file` hashed and that is not what it was: a test file can write one.
    /// `is_untouched`: see `HashedFiles::holds`.
    fn changed_since_hashed(&self, test_file: &[u8], is_untouched: bool) -> Option<Box<[u8]>> {
        let top_level_dir = FileSystem::get().top_level_dir();
        let hashed = &self.hashed_files;
        let shown = |path: &[u8]| relative_to_root(top_level_dir, path);
        for (path, hash) in &hashed.of_run {
            if !hashed.holds(path, hash.as_ref(), is_untouched) {
                return Some(shown(path));
            }
        }
        let deps = file_deps(self.scan.as_ref()?, top_level_dir, test_file).ok()?;
        for (name, hash) in &deps.modules {
            if !hashed.holds(&self.absolute(name), Some(hash), is_untouched) {
                return Some(name.clone());
            }
        }
        let snapshot = snapshot_file_path_of(test_file);
        let known = |path: &[u8]| hashed.files.get(path).and_then(|hash| hash.as_ref());
        if !hashed.holds(&snapshot, known(&snapshot), false) {
            return Some(shown(&snapshot));
        }
        for dir in self.dirs_up_to_root(&deps) {
            let named =
                CONFIG_FILES.map(|name| Box::from(Path::from_parts(&[&*dir, name]).as_bytes()));
            let extended = hashed
                .configs
                .get(&dir)
                .into_iter()
                .flat_map(|paths| paths.iter());
            for path in named.iter().chain(extended) {
                if hashed.files.contains_key(path) && !hashed.holds(path, known(path), is_untouched)
                {
                    return Some(shown(path));
                }
            }
        }
        None
    }

    /// The directories of the modules in `deps`, and those that hold them, up to the project root.
    fn dirs_up_to_root(&self, deps: &FileDeps) -> BTreeSet<Box<[u8]>> {
        let mut dirs = BTreeSet::new();
        let top_level_dir = bun_paths::without_trailing_sep(FileSystem::get().top_level_dir());
        for dir in deps.dirs.iter().map(|dir| &**dir).chain([top_level_dir]) {
            for dir in bun_paths::ancestors(dir) {
                let is_above = matches!(
                    bun_paths::strip_prefix(&self.project_root, dir),
                    Some(below) if !below.is_empty()
                );
                if is_above || !dirs.insert(Box::from(dir)) {
                    break;
                }
            }
        }
        dirs
    }

    /// A file that was not there before another test file ran, and that a module which `test_file` imports may
    /// now be found as: `name.tsx` beside `name.ts`.
    fn new_beside_modules(&self, test_file: &[u8]) -> Option<Box<[u8]>> {
        let top_level_dir = FileSystem::get().top_level_dir();
        let deps = file_deps(self.scan.as_ref()?, top_level_dir, test_file).ok()?;
        let mut stems: BTreeMap<Box<[u8]>, BTreeSet<Box<[u8]>>> = BTreeMap::new();
        for (name, _) in &deps.modules {
            let path = self.absolute(name);
            for path in bun_paths::ancestors(&path) {
                let Some(dir) = bun_paths::dirname(path) else {
                    break;
                };
                if !(stems.entry(dir.into()).or_default()).insert(stem(bun_paths::basename(path))) {
                    break;
                }
            }
        }
        let names = self.names.borrow();
        for dir in self.dirs_up_to_root(&deps) {
            let (Some(before), Some(stems)) = (names.get(&dir), stems.get(&dir)) else {
                continue;
            };
            let new = (names_in(&dir).into_iter())
                .find(|name| !before.contains(name) && stems.contains(&stem(name)));
            if let Some(new) = new {
                let path = Path::from_parts(&[&*dir, &*new]);
                return Some(relative_to_root(top_level_dir, &path));
            }
        }
        None
    }

    /// Before the files that are not replayed run.
    fn list_names(&self) {
        let Some(scan) = &self.scan else {
            return;
        };
        let top_level_dir = FileSystem::get().top_level_dir();
        let mut names = self.names.borrow_mut();
        for replayed in self.replayed.borrow().iter() {
            let Ok(deps) = file_deps(scan, top_level_dir, replayed.test_file.as_bytes()) else {
                continue;
            };
            for dir in self.dirs_up_to_root(&deps) {
                if !names.contains_key(&dir) {
                    let found = names_in(&dir).into_iter().collect();
                    names.insert(dir, found);
                }
            }
        }
    }

    /// Why the result that was replayed for a file is no longer the one that a run would give.
    fn why_stale(&self, replayed: &Replayed) -> Option<String> {
        let test_file = replayed.test_file.as_bytes();
        let changed = (self.changed_since_hashed(test_file, false))
            .or_else(|| self.new_beside_modules(test_file));
        if let Some(changed) = changed {
            return Some(format!("{} changed", BStr::new(&changed)));
        }
        match self.lookup(test_file) {
            Ok((_, [_, result])) if result.as_bytes() == replayed.result.as_bytes() => None,
            Ok(_) => Some("what it read changed".into()),
            Err(why) => Some(why.unwrap_or_default()),
        }
    }

    /// After test files have run: they may have written what a replayed file reads. Returns the files whose result
    /// no longer stands. They are no longer counted, and have to run, unless the run `is_over`.
    #[optimize(size)]
    pub(crate) fn recheck(&self, reporter: &CommandLineReporter, is_over: bool) -> Vec<Interned> {
        self.has_run.set(true);
        let mut stale = Vec::new();
        let top_level_dir = FileSystem::get().top_level_dir();
        let replayed = self.replayed.take();
        let mut kept = Vec::with_capacity(replayed.len());
        for replayed in replayed {
            let Some(why) = self.why_stale(&replayed) else {
                kept.push(replayed);
                continue;
            };
            let entry = &replayed.entry;
            reporter.update_summary(|summary| {
                summary.files -= 1;
                summary.pass -= entry.pass;
                summary.skip -= entry.skip;
                summary.todo -= entry.todo;
                summary.skipped_because_label -= entry.skipped_because_label;
                summary.expectations -= entry.expectations;
            });
            self.hits.set(self.hits.get() - 1);
            let title = Path::relative(top_level_dir, replayed.test_file.as_bytes());
            bun_core::pretty_errorln!(
                "<r>\n<d>{} {}: {} during this run<r>",
                BStr::new(title.as_bytes()),
                match is_over {
                    true => "has no result after all",
                    false => "runs after all",
                },
                why
            );
            if self.explain {
                let relative = relative_to_root(top_level_dir, replayed.test_file.as_bytes());
                explain_line(format_args!("cache stale {} ({why})", BStr::new(&relative)));
            }
            stale.push(replayed.test_file);
        }
        self.replayed.replace(kept);
        Output::flush();
        stale
    }

    /// Adds the replayed files to the reports that list tests: once no file can run any more, for `recheck` can
    /// take one back.
    #[optimize(size)]
    pub(crate) fn report_replayed(&self, reporter: &CommandLineReporter) {
        for Replayed {
            test_file, entry, ..
        } in self.replayed.take()
        {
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
        }
    }

    /// Says that a file of the cache is in use, for `trim`. Most hits write nothing.
    /// Whether it was time to.
    fn touch(path: &Path) -> bool {
        let Ok(stat) = bun_sys::stat(path) else {
            return false;
        };
        let now = unix_seconds();
        let is_due = now - bun_sys::stat_mtime(&stat).sec >= TOUCH_INTERVAL_SECONDS;
        if is_due {
            let now = bun_sys::TimeLike { sec: now, nsec: 0 };
            let _ = bun_sys::utimens(path, now, now);
        }
        is_due
    }

    /// Where the parts of `test_file`'s last key are, `test_file` relative to the working directory, or without
    /// one where the files of every key are.
    fn known_path(&self, test_file: Option<&[u8]>) -> (Key, Path) {
        let name = known_name(&self.mode, test_file);
        let (_, path) = self.entry_path(&name);
        (name, path)
    }

    /// Writes what the files of the keys of the results that this run stored are, for the run that asks why a
    /// key is new. After the last file, and before `trim`.
    #[optimize(size)]
    pub(crate) fn remember_files(&self) {
        let stored = self.stored_modules.take();
        let (name, path) = self.known_path(None);
        if stored.is_empty() {
            // In use as long as the results are.
            if bun_sys::stat(&path).is_ok_and(|stat| {
                unix_seconds() - bun_sys::stat_mtime(&stat).sec >= TRIM_INTERVAL_SECONDS
            }) {
                let now = bun_sys::TimeLike {
                    sec: unix_seconds(),
                    nsec: 0,
                };
                let _ = bun_sys::utimens(&path, now, now);
            }
            return;
        }
        if self.cannot_store.get() {
            return;
        }
        let mut now: KnownFiles = stored;
        now.extend(self.hashed.iter().cloned());
        if now.len() > MAX_KNOWN_FILES {
            return;
        }
        let before = (bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes()).ok())
            .map(|bytes| decode_known_files(&bytes))
            .unwrap_or_default();
        for (path, state) in before {
            if now.len() >= MAX_KNOWN_FILES {
                break;
            }
            now.entry(path).or_insert(state);
        }
        let _ = self.write(&name, &encode_known_files(&now));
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
            let found = self.lookup(test_file.as_bytes()).and_then(|found| {
                match replayed + found.0.counts() <= MAX_COUNTS {
                    true => Ok(found),
                    false => Err(Some(String::from("the run would count too many tests"))),
                }
            });
            let (entry, result) = match found {
                Ok((entry, paths)) => {
                    let [list, result] = &paths;
                    Self::touch(result);
                    if Self::touch(list) {
                        let relative = relative_to_root(top_level_dir, test_file.as_bytes());
                        Self::touch(&self.known_path(Some(&relative)).1);
                    }
                    let [_, result] = paths;
                    (entry, result)
                }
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
            self.replayed.borrow_mut().push(Replayed {
                test_file,
                entry,
                result,
            });
        }
        Output::flush();
        if !misses.is_empty() {
            self.list_names();
        }
        misses
    }

    pub(crate) fn before_file(&self, reporter: &CommandLineReporter) -> BeforeFile {
        self.tests.replace(Some(Vec::new()));
        self.tracker.begin_file();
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
        counted.retried -= earlier.retried;
        let mut inputs = Some(self.tracker.end_file());
        self.hand_on_modules(0, test_file, &mut inputs);
        self.store(
            test_file,
            Outcome {
                counted,
                unhandled_errors: reporter.jest.unhandled_errors_between_tests.get()
                    - before.unhandled_errors,
                elapsed_ns: now_ns().saturating_sub(before.started_ns),
                snapshots: SnapshotUse::of(reporter).unstorable_since(before.snapshots),
                tests: self.tests.replace(Some(Vec::new())),
                inputs,
            },
        );
    }

    /// Stores the result of `test_file`, which a worker of `--parallel` has run to its end: `counted`,
    /// `unhandled_errors`, `elapsed_ns`, `snapshots` and `inputs` (`RuntimeInputs::encode`) are what its
    /// `FileDone` said, `tests` what its `TestDone` frames had after the line to print.
    pub(crate) fn store_from_worker(
        &self,
        worker: usize,
        test_file: &[u8],
        counted: Summary,
        unhandled_errors: u32,
        elapsed_ns: u64,
        snapshots: u32,
        inputs: &[u8],
        tests: &[Box<[u8]>],
    ) {
        let mut inputs = RuntimeInputs::decode(inputs);
        self.hand_on_modules(worker, test_file, &mut inputs);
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
                inputs,
            },
        );
    }

    /// Without `--isolate`, a module stays in the registry for the test files after the one that loaded it: one
    /// that asks for it at run time loads nothing. So `inputs`, of a file that has run in `worker`, gets
    /// - all that the modules it asked for import, and
    /// - the modules that the files before it loaded and that no scan has found in what those files import. What
    ///   is found there is not handed on: an edit to one test file would run every file after it.
    #[optimize(size)]
    fn hand_on_modules(&self, worker: usize, test_file: &[u8], inputs: &mut Option<RuntimeInputs>) {
        // With `--isolate=modules` each file has a registry: what outlives it is recorded as a file (decision 39).
        if strings::contains(&self.mode, b"modules") {
            return;
        }
        let mut handed_on = self.handed_on.borrow_mut();
        let earlier = (handed_on.entry(worker)).or_insert_with(|| Some(BTreeSet::new()));
        let (Some(read), Some(known)) = (inputs.as_mut(), earlier.as_mut()) else {
            *earlier = None;
            *inputs = None;
            return;
        };
        if !read.shared {
            return;
        }
        let modules = &mut read.recorded.modules;
        let mut unforeseen = modules.clone();
        unforeseen.remove(test_file);
        if let Some(scan) = &self.scan {
            let top_level_dir = FileSystem::get().top_level_dir();
            if let Ok(deps) = file_deps(scan, top_level_dir, test_file) {
                unforeseen.retain(|path| {
                    let name = relative_to_root(top_level_dir, path);
                    let place = deps
                        .modules
                        .binary_search_by(|(module, _)| module.cmp(&name));
                    place.is_err() && !self.preload_modules.contains(&name)
                });
            }
            let mut seen = vec![false; scan.len()];
            let mut stack: Vec<_> = (unforeseen.iter())
                .filter_map(|path| scan.index_of(path))
                .collect();
            while let Some(index) = stack.pop() {
                if core::mem::replace(&mut seen[index as usize], true) {
                    continue;
                }
                if let Some(path) = scan.file(index) {
                    unforeseen.insert(path.into());
                }
                stack.extend_from_slice(scan.imports(index));
            }
        }
        modules.extend(unforeseen.iter().cloned());
        modules.extend(known.iter().cloned());
        known.extend(unforeseen);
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
        let reasons: [(bool, &str); 10] = [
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
            (outcome.inputs.is_none(), "what it read is not known"),
        ];
        let why = (reasons.iter()).find_map(|&(applies, why)| applies.then(|| why.to_owned()));
        let inputs = match (why, &outcome.inputs) {
            (None, Some(read)) => {
                // Before the inputs are looked at: a cache directory inside the project is a new name in a
                // directory that the file may have listed.
                let _ = bun_sys::Dir::borrow(&bun_sys::Fd::cwd()).make_path(&self.entries_dir);
                self.inputs_of(test_file, read)
            }
            (why, _) => Err(why.unwrap_or_default()),
        };
        let inputs = match inputs {
            Ok(inputs) => inputs,
            Err(why) => {
                if self.explain {
                    explain_line(format_args!(
                        "cache nostore {} ({why})",
                        BStr::new(&relative)
                    ));
                    Output::flush();
                }
                return;
            }
        };
        // The result first: a list without it is a miss, a result without its list is never found.
        let result = result_key(key, &inputs);
        let written = (self.write(&result, &entry.encode(&result, &relative))).and_then(|()| {
            let env = match inputs.iter().any(|input| input.kind == InputKind::AllEnv) {
                true => self.env_digests(),
                false => EnvDigests::new(),
            };
            self.write(key, &encode_record(key, &relative, &inputs, &env))
        });
        match written {
            Ok(()) => {
                if let Some(own) = self.file_parts.get(test_file) {
                    let own = FILE_PARTS.iter().map(|label| label.as_bytes()).zip(own);
                    let of_run = (self.run_parts.iter()).map(|(label, hash)| (&**label, hash));
                    let parts = encode_parts(key, &relative, of_run.chain(own));
                    let _ = self.write(&self.known_path(Some(&relative)).0, &parts);
                }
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
                if !is_unused {
                    continue;
                }
                // A result has a list beside it, under the key of its test file: one is counted.
                let is_result = !name.ends_with(TMP_SUFFIX)
                    && bun_sys::File::read_from(bun_sys::Fd::cwd(), entry.as_bytes())
                        .is_ok_and(|text| text.starts_with(ENTRY_FORMAT_NAME));
                if bun_sys::unlink(&entry).is_ok() {
                    removed += u32::from(is_result);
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
