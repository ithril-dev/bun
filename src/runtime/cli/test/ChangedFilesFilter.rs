//! Implements `bun test --changed` (vitest-compatible).
//!
//! 1. Ask git for the set of changed files relative to HEAD (uncommitted,
//!    staged, and untracked) or relative to a user-supplied ref.
//! 2. Scan the module graph of every discovered test file (`ModuleGraphScan`).
//! 3. Starting from each changed file that appears in the graph, walk the
//!    reverse import edges to find every test entry point that can reach it.
//!
//! Only those test entry points are returned.

use bstr::BStr;

use bun_collections::{DynamicBitSet, StringSet};
use bun_core::strings;
use bun_core::{self, Global, Output, ZBox, env_var, fmt as bun_fmt};
#[cfg(not(windows))]
use bun_core::{ZStr, getenv_z};
#[cfg(windows)]
use bun_jsc::EventLoopHandle;
use bun_jsc::virtual_machine::VirtualMachine;
use bun_ptr::Interned;
#[cfg(not(windows))]
use bun_resolver::fs::RealFS;
use bun_sys as sys;
use bun_which::which;

use crate::Command;
use crate::api::bun_process::sync as spawn_sync;
use crate::cli::test::module_graph_scan::{Contents, Error as ScanError, ModuleGraphScan};

// `core::result::Result` is fully qualified throughout this file to avoid the
// shadow.
pub(crate) struct Result<'a> {
    /// The filtered list of test files. Slice of the original `test_files`
    /// allocation, owned by the caller.
    pub(crate) test_files: &'a mut [Interned],
    /// Number of files git reported as changed.
    pub(crate) changed_count: usize,
    /// Number of test files before filtering.
    pub(crate) total_tests: usize,
    /// The module graph of every test file, unless there was no need to
    /// scan it or the scan failed. `--changed --watch` watches its files,
    /// which would not otherwise be loaded when a subset of tests runs.
    pub(crate) scan: Option<ModuleGraphScan>,
}

/// Filter `test_files` in place to only the entries whose module graph
/// reaches a changed file. On success, `test_files` is compacted (preserving
/// order) and the new length is returned via `Result.test_files`.
#[optimize(size)]
pub(crate) fn filter<'a>(
    ctx: &Command::Context,
    vm: &VirtualMachine,
    test_files: &'a mut [Interned],
    changed_since: &[u8],
    contents: Contents,
) -> core::result::Result<Result<'a>, crate::Error> {
    let top_level_dir: &[u8] = bun_resolver::fs::FileSystem::get().top_level_dir();

    // If this process was restarted by the --watch file watcher, it
    // recorded exactly which files changed in this env var before
    // exec()ing. Use that as the changed-file set instead of re-querying
    // git, so editing one file re-runs only the tests that reach that
    // file rather than every test affected by any uncommitted change.
    // (On Windows the watcher restarts via TerminateProcess + parent
    // respawn, which cannot carry state, so this is POSIX-only; Windows
    // falls through to git below.)
    let changed_files = if let Some(trigger_set) = consume_watch_trigger() {
        trigger_set
    } else {
        match get_changed_files(top_level_dir, changed_since) {
            Ok(set) => set,
            Err(GitError::GitNotFound) => {
                Output::err_generic(
                    "<b>--changed<r> requires <b>git<r> to be installed and in PATH",
                    (),
                );
                Global::exit(1);
            }
            Err(GitError::GitFailed) => {
                // get_changed_files already printed the git error output.
                Global::exit(1);
            }
        }
    };

    if test_files.is_empty() {
        return Ok(Result {
            test_files: &mut test_files[0..0],
            changed_count: changed_files.count(),
            total_tests: 0,
            scan: None,
        });
    }

    // With a clean working tree and no --watch, nothing can be affected and
    // there is no watcher to seed, so skip the module-graph scan entirely.
    if changed_files.count() == 0 && ctx.debug.hot_reload != HotReload::Watch {
        let total = test_files.len();
        return Ok(Result {
            test_files: &mut test_files[0..0],
            changed_count: 0,
            total_tests: total,
            scan: None,
        });
    }

    let entry_points: Vec<&[u8]> = test_files.iter().map(|p| p.as_bytes()).collect();

    let scan = match ModuleGraphScan::run(ctx, vm, &entry_points, contents) {
        Ok(scan) => scan,
        Err(ScanError::Init(name)) => {
            Output::err_generic(
                "Failed to initialize module graph scanner for --changed: {s}",
                (name,),
            );
            Global::exit(1);
        }
        Err(ScanError::Graph(name)) => {
            // Fall back to running every test rather than aborting the run.
            bun_core::warn!(
                "--changed: failed to build module graph ({}); running all tests",
                name
            );
            Output::flush();
            let total = test_files.len();
            return Ok(Result {
                test_files,
                changed_count: changed_files.count(),
                total_tests: total,
                scan: None,
            });
        }
    };

    // Reverse graph, used for a backward BFS from every changed file.
    let importers = scan.importers();

    // BFS backward from every changed file that participates in the graph.
    let mut affected = bun_core::handle_oom(DynamicBitSet::init_empty(scan.len()));
    let mut queue: Vec<u32> = Vec::new();

    for idx in 0..u32::try_from(scan.len()).unwrap() {
        if scan
            .file(idx)
            .is_some_and(|path| changed_files.contains(path))
        {
            affected.set(idx as usize);
            queue.push(idx);
        }
    }

    while let Some(idx) = queue.pop() {
        for &importer in &importers[idx as usize] {
            if affected.is_set(importer as usize) {
                continue;
            }
            affected.set(importer as usize);
            queue.push(importer);
        }
    }

    // A test file is selected if (a) its entry point source index is marked
    // affected, or (b) the test file itself is in the changed set (covers
    // test files that failed to enter the graph for any reason).
    let mut write: usize = 0;
    let total = test_files.len();
    for i in 0..total {
        let tf = test_files[i];
        let keep = changed_files.contains(tf.as_bytes())
            || scan
                .index_of(tf.as_bytes())
                .is_some_and(|src| affected.is_set(src as usize));

        if keep {
            test_files[write] = tf;
            write += 1;
        }
    }

    Ok(Result {
        test_files: &mut test_files[0..write],
        changed_count: changed_files.count(),
        total_tests: total,
        scan: Some(scan),
    })
}

#[cfg(not(windows))]
const TRIGGER_FILE_ENV_VAR_Z: &ZStr = bun_core::zstr!("BUN_INTERNAL_TEST_CHANGED_TRIGGER_FILE");

/// Make sure the trigger-file env var is set (generating a fresh temp
/// path if this is the first process in the --watch chain) and return the path.
pub(crate) fn init_watch_trigger() -> Option<ZBox> {
    #[cfg(windows)]
    {
        // Windows --watch restarts via TerminateProcess + parent
        // respawn with the parent's (unchanged) env, so a setenv in
        // the first child would not reach subsequent children. Fall
        // back to re-querying git on each restart there for now.
        return None;
    }

    #[cfg(not(windows))]
    {
        let path: ZBox = if let Some(existing) = getenv_z(TRIGGER_FILE_ENV_VAR_Z) {
            ZBox::from_bytes(existing)
        } else {
            let mut rand = [0u8; 16];
            bun_boringssl_sys::rand_bytes(&mut rand);
            let tmpdir = RealFS::tmpdir_path();
            let mut fresh = bun_paths::Path::from(tmpdir);
            fresh.push_fmt(format_args!(
                ".bun-test-changed-{}.trigger",
                bun_fmt::hex_lower(&rand)
            ));
            let fresh = fresh.to_zbox();
            // Export once so every exec()'d descendant inherits the same
            // path. Adding (not removing) an env var is safe w.r.t.
            // the environ snapshot; it simply won't be visible to code that
            // iterates the startup-captured slice in this process.
            // SAFETY: both strings are NUL-terminated; setenv copies into libc env storage.
            unsafe {
                libc::setenv(TRIGGER_FILE_ENV_VAR_Z.as_ptr(), fresh.as_ptr(), 1);
            }
            fresh
        };

        Some(path)
    }
}

/// If the previous process's watcher recorded which files triggered
/// this restart, read the newline-separated absolute-path list out of
/// the trigger file, delete the file, and return the set. Returns null
/// if the file is absent, empty, or every path no longer exists (in
/// which case the caller falls back to querying git).
fn consume_watch_trigger() -> Option<StringSet> {
    #[cfg(windows)]
    {
        return None;
    }

    #[cfg(not(windows))]
    {
        let trigger_path_raw = getenv_z(TRIGGER_FILE_ENV_VAR_Z)?;
        if trigger_path_raw.is_empty() {
            return None;
        }
        let trigger_path = ZBox::from_bytes(trigger_path_raw);

        let contents = match sys::File::read_from(sys::Fd::cwd(), &trigger_path) {
            sys::Result::Ok(bytes) => bytes,
            sys::Result::Err(_) => return None,
        };
        // Consume-once: the next restart writes a fresh list. If the
        // process restarts for any other reason (crash + auto-reload) it
        // should fall back to git, not re-read a stale list.
        let _ = sys::unlink(&trigger_path);

        let mut set = StringSet::new();
        for path in strings::tokenize_any(&contents, b"\r\n") {
            // The watcher may see a file disappear (delete/rename). A path
            // that no longer exists cannot appear in the module graph this
            // run, so drop it; its importers will still be picked up if the
            // importer file itself was touched.
            if !sys::exists(path) {
                continue;
            }
            let _ = set.insert(path); // OOM-only Result
        }
        // If every triggering path was a deletion, fall back to git so the
        // user at least gets the same behaviour as the initial run rather
        // than "0 changed files, nothing to run".
        if set.count() == 0 {
            return None;
        }
        Some(set)
    }
}

#[derive(thiserror::Error, strum::IntoStaticStr, Debug)]
pub(crate) enum GitError {
    #[error("GitNotFound")]
    GitNotFound,
    #[error("GitFailed")]
    GitFailed,
}

/// Return the set of changed files (absolute paths) according to git.
///
/// With `since == ""` this is the union of unstaged, staged, and
/// untracked files. With a ref, it is `git diff --name-only <since>`
/// unioned with untracked files (a brand-new file is "changed since"
/// any prior commit). Paths that do not exist on disk (deletions) are
/// skipped since they cannot appear in the module graph.
fn get_changed_files(
    top_level_dir: &[u8],
    since: &[u8],
) -> core::result::Result<StringSet, GitError> {
    let Some(git_path) = &which(env_var::PATH.get().unwrap_or(b""), top_level_dir, b"git") else {
        return Err(GitError::GitNotFound);
    };

    // Find the git repository root so we can make the paths git prints
    // absolute (git prints paths relative to the repo toplevel with these
    // commands).
    let git_root: Box<[u8]> =
        match run_git(git_path, top_level_dir, &[b"rev-parse", b"--show-toplevel"]) {
            GitResult::SpawnFailed => return Err(GitError::GitFailed),
            GitResult::ExitError { stderr } => {
                if !stderr.is_empty() {
                    Output::err_generic(
                        "--changed: {s}",
                        (BStr::new(strings::trim(&stderr, b" \r\n\t")),),
                    );
                } else {
                    Output::err_generic("--changed requires running inside a git repository", ());
                }
                return Err(GitError::GitFailed);
            }
            GitResult::Ok { stdout } => Box::<[u8]>::from(strings::trim(&stdout, b" \r\n\t")),
        };

    let mut set = StringSet::new();

    if since.is_empty() {
        // Uncommitted (unstaged + staged). `git diff HEAD` covers both.
        // On a repo with no commits, `HEAD` is unresolved; fall back to just
        // `git diff` (unstaged) + staged.
        match run_git(
            git_path,
            top_level_dir,
            &[b"diff", b"--name-only", b"HEAD", b"--"],
        ) {
            GitResult::SpawnFailed => return Err(GitError::GitFailed),
            GitResult::Ok { stdout } => append_paths(&mut set, &git_root, &stdout),
            GitResult::ExitError { .. } => {
                match run_git(git_path, top_level_dir, &[b"diff", b"--name-only", b"--"]) {
                    GitResult::SpawnFailed => return Err(GitError::GitFailed),
                    GitResult::Ok { stdout } => append_paths(&mut set, &git_root, &stdout),
                    GitResult::ExitError { .. } => {}
                }

                match run_git(
                    git_path,
                    top_level_dir,
                    &[b"diff", b"--name-only", b"--cached", b"--"],
                ) {
                    GitResult::SpawnFailed => return Err(GitError::GitFailed),
                    GitResult::Ok { stdout } => append_paths(&mut set, &git_root, &stdout),
                    GitResult::ExitError { .. } => {}
                }
            }
        }
    } else {
        match run_git(
            git_path,
            top_level_dir,
            &[b"diff", b"--name-only", since, b"--"],
        ) {
            GitResult::SpawnFailed => return Err(GitError::GitFailed),
            GitResult::ExitError { stderr } => {
                if !stderr.is_empty() {
                    Output::err_generic(
                        "--changed: {s}",
                        (BStr::new(strings::trim(&stderr, b" \r\n\t")),),
                    );
                } else {
                    Output::err_generic(
                        "--changed: git diff against {f} failed",
                        (bun_fmt::quote(since),),
                    );
                }
                return Err(GitError::GitFailed);
            }
            GitResult::Ok { stdout } => append_paths(&mut set, &git_root, &stdout),
        }
    }

    // Untracked files are always considered changed — a brand-new file
    // did not exist at HEAD or at `since`, so it is "changed since"
    // either. `git diff --name-only` never reports untracked files, so
    // supplement with ls-files in both branches above. `--full-name`
    // forces repo-root-relative output regardless of our cwd, matching
    // `git diff --name-only`.
    match run_git(
        git_path,
        top_level_dir,
        &[
            b"ls-files",
            b"--others",
            b"--exclude-standard",
            b"--full-name",
        ],
    ) {
        GitResult::SpawnFailed => return Err(GitError::GitFailed),
        GitResult::Ok { stdout } => append_paths(&mut set, &git_root, &stdout),
        GitResult::ExitError { .. } => {}
    }

    Ok(set)
}

pub(crate) enum GitResult {
    /// `run_git` has already reported the spawn error.
    SpawnFailed,
    ExitError {
        stderr: Vec<u8>,
    },
    Ok {
        stdout: Vec<u8>,
    },
}

#[optimize(size)]
fn run_git(git_path: &[u8], cwd: &[u8], args: &[&[u8]]) -> GitResult {
    let mut argv: Vec<&[u8]> = Vec::with_capacity(args.len() + 3);
    argv.push(git_path);
    // `core.quotePath` (on by default) wraps non-ASCII filenames in quotes
    // and emits octal escapes. We want raw UTF-8 paths so they match the
    // bundler's resolved paths byte-for-byte.
    argv.push(b"-c");
    argv.push(b"core.quotePath=off");
    argv.extend_from_slice(args);

    let proc = match spawn_sync::spawn(&spawn_sync::Options {
        argv: argv.iter().map(|s| Box::<[u8]>::from(*s)).collect(),
        cwd: Box::<[u8]>::from(cwd),
        stdout: spawn_sync::SyncStdio::Buffer,
        stderr: spawn_sync::SyncStdio::Buffer,
        stdin: spawn_sync::SyncStdio::Ignore,
        envp: None,
        // The test command has a JSC VM running; reuse its event loop on
        // Windows rather than spinning up a MiniEventLoop.
        #[cfg(windows)]
        windows: spawn_sync::WindowsOptions {
            // `init` takes the erased `*mut ()` event-loop pointer
            // directly, so unwrap it here.
            loop_: EventLoopHandle::init(VirtualMachine::get().event_loop_ptr()),
            ..Default::default()
        },
        ..Default::default()
    }) {
        Ok(p) => p,
        Err(err) => {
            Output::err_generic("--changed: failed to spawn git: {s}", (err.name(),));
            return GitResult::SpawnFailed;
        }
    };

    match proc {
        sys::Result::Err(err) => {
            Output::err_generic(
                "--changed: failed to spawn git: {f}",
                format_args!("{}", err),
            );
            GitResult::SpawnFailed
        }
        sys::Result::Ok(result) => {
            if result.is_ok() {
                GitResult::Ok {
                    stdout: result.stdout,
                }
            } else {
                GitResult::ExitError {
                    stderr: result.stderr,
                }
            }
        }
    }
}

/// Parse newline-delimited repo-relative paths from git output, join each
/// with the repository root, and insert existing files into `set`.
fn append_paths(set: &mut StringSet, git_root: &[u8], stdout: &[u8]) {
    for line in strings::tokenize_any(stdout, b"\r\n") {
        let rel = strings::trim(line, b" \t");
        if rel.is_empty() {
            continue;
        }
        let abs = bun_paths::Path::resolve(&[git_root, rel]);
        // Skip deletions; the bundler can only parse files that exist.
        if !sys::exists_z(&abs) {
            continue;
        }
        let _ = set.insert(&abs); // OOM-only Result
    }
}

use crate::Command::HotReload;
