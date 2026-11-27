//! `bun test --cache`: the key of a test file's cached result.
//!
//! Three parts, each usable without the next:
//! - `FileDeps`: what a test file depends on. It knows nothing of flags or of Bun itself.
//! - `global_key`: what every file of the run shares (the Bun build, the flags that change how a test runs).
//! - `file_key`: both, hashed.
//!
//! No absolute path is hashed, so a copy of the project elsewhere has the same keys.

use bstr::BStr;

use bun_core::{Global, Output, env, env_var};
use bun_jsc::runtime_transpiler_cache::RuntimeTranspilerCache;
use bun_jsc::virtual_machine::VirtualMachine;
use bun_paths::Path;
use bun_ptr::Interned;
use bun_resolver::fs::FileSystem;
use bun_sha_hmac::SHA256;

use crate::Command;
use crate::cli::test::module_graph_scan::{ContentHash, Contents, ModuleGraphScan};
use crate::cli::test::parallel::runner::execution_flags;

pub(crate) type Key = [u8; SHA256::DIGEST];

/// Bump when what is hashed, or how, changes.
const KEY_FORMAT: &[u8] = b"bun-test-cache v1";
const DEFAULT_SUBDIR: &[u8] = b"@test@";

/// `--cache`, `--no-cache` or `[test] cache`. A `--parallel` worker has no cache: its coordinator does.
pub(crate) fn is_enabled(ctx: &Command::ContextData) -> bool {
    ctx.test_options.cache == Some(true)
        && !ctx.test_options.test_worker
        && !crate::cli::run_compiled::is_requested(ctx)
        && !crate::cli::run_compiled::runs_compiled_code()
}

/// `None`: there is nowhere to cache, or `BUN_TEST_CACHE_DIR` is `""` or `0`.
pub(crate) fn cache_dir() -> Option<Path> {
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

    fn finish(mut self) -> Key {
        let mut key: Key = [0; SHA256::DIGEST];
        self.0.r#final(&mut key);
        key
    }
}

/// `None`: this build of Bun cannot be told from another, so nothing is cached.
pub(crate) fn global_key(ctx: &Command::ContextData) -> Option<Key> {
    let mut hasher = KeyHasher::new();
    hasher.field(KEY_FORMAT);
    hasher.field(Global::package_json_version_with_revision.as_bytes());
    hasher.field(env::OS.npm_name().as_bytes());
    hasher.field(env::ARCH.npm_name().as_bytes());
    if env::IS_DEBUG {
        // Every rebuild of a debug build has the same version and revision.
        let stat = bun_sys::stat(bun_core::self_exe_path().ok()?).ok()?;
        let mtime = bun_sys::stat_mtime(&stat);
        hasher.count(stat.st_size as u64);
        hasher.count(mtime.sec as u64);
        hasher.count(mtime.nsec as u64);
    }
    let top_level_dir = FileSystem::get().top_level_dir();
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
    // Ends the list: a field of this length cannot be a flag.
    hasher.count(u64::MAX);
    Some(hasher.finish())
}

/// What a test file depends on: itself and the local modules it imports, transitively.
pub(crate) struct FileDeps {
    /// Relative to the project root, with `/`.
    pub(crate) test_file: Box<[u8]>,
    /// Sorted by path, which is relative to the project root, with `/`. Has the test file.
    pub(crate) modules: Vec<(Box<[u8]>, ContentHash)>,
}

fn relative_to_root(top_level_dir: &[u8], path: &[u8]) -> Box<[u8]> {
    Path::relative(top_level_dir, path)
        .into_portable()
        .to_vec()
        .into_boxed_slice()
}

/// `None`: the file is not in the graph, or something it imports could not be read. It has no key.
pub(crate) fn file_deps(
    scan: &ModuleGraphScan,
    top_level_dir: &[u8],
    test_file: &[u8],
) -> Option<FileDeps> {
    let entry = scan.index_of(test_file)?;
    let mut seen = vec![false; scan.len()];
    let mut stack = vec![entry];
    seen[entry as usize] = true;
    let mut modules: Vec<(Box<[u8]>, ContentHash)> = Vec::new();
    while let Some(index) = stack.pop() {
        if let Some(path) = scan.file(index) {
            let hash = scan.content_hash(index)?;
            modules.push((relative_to_root(top_level_dir, path), *hash));
        }
        for &dep in scan.imports(index) {
            if !core::mem::replace(&mut seen[dep as usize], true) {
                stack.push(dep);
            }
        }
    }
    modules.sort_unstable();
    // One file under two loaders is in the graph twice.
    modules.dedup();
    Some(FileDeps {
        test_file: relative_to_root(top_level_dir, test_file),
        modules,
    })
}

pub(crate) fn file_key(global_key: &Key, deps: &FileDeps) -> Key {
    let mut hasher = KeyHasher::new();
    hasher.field(global_key);
    hasher.field(&deps.test_file);
    hasher.count(deps.modules.len() as u64);
    for (path, hash) in &deps.modules {
        hasher.field(path);
        hasher.field(hash);
    }
    hasher.finish()
}

/// The key of each of `test_files`, in their order. `None`: the file always runs and is not stored.
///
/// `scan` is the graph of `--changed`, if it made one; it has at least `test_files`.
#[optimize(size)]
pub(crate) fn compute_keys(
    ctx: &Command::Context,
    vm: &VirtualMachine,
    scan: Option<&ModuleGraphScan>,
    test_files: &[Interned],
) -> Vec<Option<Key>> {
    let explain = env_var::BUN_DEBUG_TEST_CACHE.get().unwrap_or(false);
    let top_level_dir = FileSystem::get().top_level_dir();
    let dir = cache_dir();
    if explain {
        let shown = dir.as_ref().map_or(&b"-"[..], |dir| dir.as_bytes());
        explain_line(format_args!("cache dir {}", BStr::new(shown)));
    }

    let own_scan;
    let scan = match scan {
        Some(scan) => Some(scan),
        None if dir.is_none() => None,
        None => {
            let entry_points: Vec<&[u8]> = test_files.iter().map(|p| p.as_bytes()).collect();
            own_scan = ModuleGraphScan::run(ctx, vm, &entry_points, Contents::Hash).ok();
            own_scan.as_ref()
        }
    };
    let global = dir.and_then(|_| global_key(ctx));

    let mut keys = Vec::with_capacity(test_files.len());
    for test_file in test_files {
        let key = (|| {
            let deps = file_deps(scan?, top_level_dir, test_file.as_bytes())?;
            Some(file_key(global.as_ref()?, &deps))
        })();
        if explain {
            let relative = relative_to_root(top_level_dir, test_file.as_bytes());
            match &key {
                Some(key) => explain_line(format_args!(
                    "cache key {} {}",
                    BStr::new(&relative),
                    bun_core::fmt::hex_lower(key)
                )),
                None => explain_line(format_args!("cache key {} -", BStr::new(&relative))),
            }
        }
        keys.push(key);
    }
    if explain {
        Output::flush();
    }
    keys
}

fn explain_line(line: core::fmt::Arguments<'_>) {
    let _ = writeln!(Output::error_writer(), "{line}");
}
