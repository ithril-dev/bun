//! `bun test --cache`: the key of a test file's cached result, and the results stored under it.
//!
//! The key has three parts, each usable without the next:
//! - `FileDeps`: what a test file depends on. It knows nothing of flags or of Bun itself.
//! - `global_key`: what every file of the run shares (the Bun build, the flags that change how a test runs).
//! - `file_key`: both, hashed.
//!
//! No absolute path is hashed, so a copy of the project elsewhere has the same keys.
//!
//! `Cache` is one run's view of the directory: `replay_hits` before the files run, `store` after each one.

use core::cell::Cell;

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
use crate::cli::test::module_graph_scan::{ContentHash, Contents, ModuleGraphScan};
use crate::cli::test::parallel::runner::execution_flags;
use crate::cli::test_command::CommandLineReporter;
use crate::test_runner::jest::Summary;

pub(crate) type Key = [u8; SHA256::DIGEST];

/// Bump when what is hashed, or how, changes.
const KEY_FORMAT: &[u8] = b"bun-test-cache v1";
const DEFAULT_SUBDIR: &[u8] = b"@test@";

/// The subdirectory of the cache directory. Bump with `ENTRY_FORMAT`.
const ENTRIES_SUBDIR: &[u8] = b"v1";
const ENTRY_FORMAT: &[u8] = b"bun-test-cache-entry 1";
/// The last line of an entry: one that lacks it was cut short.
const ENTRY_END: &[u8] = b"end";

/// `--cache`, `--no-cache` or `[test] cache`. A `--parallel` worker has no cache: its coordinator does.
fn is_requested(ctx: &Command::ContextData) -> bool {
    ctx.test_options.cache == Some(true) && !ctx.test_options.test_worker
}

/// Why this run neither reads nor writes the cache, although it was asked to.
///
/// Either a cached file would lack what the run is for (coverage, a report, a profile, a debugger), or a pass
/// of this run says nothing of the next (a random order), or the mode has no cache yet.
pub(crate) fn bypass_reason(ctx: &Command::ContextData) -> Option<&'static str> {
    use bun_options_types::context::{Debugger, HotReload};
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
        (
            !matches!(runtime.debugger, Debugger::Unspecified),
            "--inspect",
        ),
        (
            runtime.cpu_prof.enabled || runtime.heap_prof.enabled,
            "--cpu-prof",
        ),
    ];
    (reasons.iter()).find_map(|&(applies, flag)| applies.then_some(flag))
}

pub(crate) fn is_enabled(ctx: &Command::ContextData) -> bool {
    is_requested(ctx) && bypass_reason(ctx).is_none()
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

impl Entry {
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
        (ended && seen == 0b11_1111).then_some(entry)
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
    /// `toMatchSnapshot()` and the like: the file they read is not in the key.
    from_disk: usize,
    /// Inline snapshots that the end of the run writes into the test file.
    inline_to_write: usize,
}

impl SnapshotUse {
    fn of(reporter: &CommandLineReporter) -> Self {
        (reporter.jest).with_snapshots(|snapshots| SnapshotUse {
            from_disk: snapshots.read_from_disk,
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
    ///
    /// `scan` is the graph of `--changed`, if it made one; it has at least `test_files`.
    #[optimize(size)]
    pub(crate) fn begin(
        ctx: &Command::Context,
        vm: &VirtualMachine,
        scan: Option<&ModuleGraphScan>,
        test_files: &[Interned],
    ) -> Option<Cache> {
        if !is_requested(ctx) {
            return None;
        }
        let explain = env_var::BUN_DEBUG_TEST_CACHE.get().unwrap_or(false);
        if let Some(flag) = bypass_reason(ctx) {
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
        let global = dir.as_ref().and_then(|_| global_key(ctx));

        let mut keys = StringHashMap::default();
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
            if let Some(key) = key {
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

    fn lookup(&self, test_file: &[u8]) -> Option<Entry> {
        let key = self.keys.get(test_file)?;
        let (_, path) = self.entry_path(key);
        let bytes = bun_sys::File::read_from(bun_sys::Fd::cwd(), path.as_bytes()).ok()?;
        Entry::decode(&bytes, key)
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
        for &test_file in test_files {
            let Some(entry) = self.lookup(test_file.as_bytes()) else {
                misses.push(test_file);
                continue;
            };
            reporter.update_summary(|summary| {
                // The counts are whatever the file on disk says.
                summary.files += 1;
                summary.pass = summary.pass.saturating_add(entry.pass);
                summary.skip = summary.skip.saturating_add(entry.skip);
                summary.todo = summary.todo.saturating_add(entry.todo);
                summary.skipped_because_label =
                    (summary.skipped_because_label).saturating_add(entry.skipped_because_label);
                summary.expectations = summary.expectations.saturating_add(entry.expectations);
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
            || reporter.jest.unhandled_errors_between_tests.get() != before.unhandled_errors;
        // "No test matched" is an error of the run, not a result of the file.
        let ran_nothing = entry.pass + entry.skip + entry.todo == 0;
        let read_untracked_input = SnapshotUse::of(reporter) != before.snapshots
            || (self.seed_is_drawn && after.shuffled != before.summary.shuffled);
        let relative = relative_to_root(FileSystem::get().top_level_dir(), test_file);
        if failed
            || ran_nothing
            || read_untracked_input
            || after.files != before.summary.files + 1
            || strings::contains_char(&relative, b'\n')
        {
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
