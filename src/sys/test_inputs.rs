//! What a test file reads while it runs, for `bun test --cache`: the files that it opens, stats or lists, and the
//! environment variables that it looks up. A run without the cache records nothing: every hook is one load of
//! `RECORDING`, in C++ as well (`TestInputs.h`).
//!
//! The hooks are where a JS API names a path (`NodeFS::dispatch`, `Bun.file()`, the walker of `Bun.Glob`, the
//! module loader, the answers of the resolver, `process.dlopen()`, `dlopen()` of `bun:ffi`, `bun:sqlite` and what
//! SQLite opens itself, `Bun.mmap()`, `Bun.which()`, `fs.watch()`, `process.chdir()`), not in the system calls:
//! what Bun reads for itself (the resolver's directory listings, its caches) says nothing of a test.

use core::cell::Cell;
use core::sync::atomic::{AtomicBool, Ordering};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use bun_core::{Fd, Mutex, strings};
use bun_paths::Path;

// C++ loads these two in place (`TestInputs.h`): a call into Rust to find that nothing is recorded costs more.
#[unsafe(export_name = "Bun__TestInputs__isRecording")]
static RECORDING: AtomicBool = AtomicBool::new(false);
#[unsafe(export_name = "Bun__TestInputs__wrapsEnv")]
static WRAPS_ENV: AtomicBool = AtomicBool::new(false);
static ENV_IS_BUNS: AtomicBool = AtomicBool::new(false);

/// How a path was used. The greater one says more of the file, and is the one kept.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Kind {
    /// The `-wal` or `-journal` of a database, which SQLite reads if it is there and not empty, and may make and
    /// remove itself.
    Log,
    /// Whether it is there, what it is and how long it is.
    Stat,
    /// What it holds: the bytes of a file, the names in a directory.
    Read,
}

/// What a test did that nothing here can follow. Bits of `Recorded::untracked`.
pub mod untracked {
    pub const SPAWN: u32 = 1 << 0;
    pub const SHELL: u32 = 1 << 1;
    pub const BUILD: u32 = 1 << 2;
    /// `fs.cp()` of a directory.
    pub const COPY: u32 = 1 << 4;
    /// `fs.watch()` of a directory with all below it.
    pub const WATCH: u32 = 1 << 6;
    /// `cc()` of `bun:ffi`.
    pub const CC: u32 = 1 << 5;
    /// More paths or names than `MAX_INPUTS`, or more bytes than `MAX_BYTES`.
    pub const TOO_MANY: u32 = 1 << 3;
}

/// A test file that reads more than this is not cached: checking its inputs would cost what running it does.
pub const MAX_INPUTS: usize = 10_000;
/// Of the paths and names together. A `--parallel` worker sends them in one frame.
pub const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default, Clone, PartialEq, Eq, Debug)]
pub struct Recorded {
    /// By absolute path.
    pub files: BTreeMap<Box<[u8]>, Kind>,
    /// The modules that were loaded, by absolute path. Apart from `files`: test files that share a global share
    /// what they read, but a module that one of them loads is its own.
    pub modules: BTreeSet<Box<[u8]>>,
    /// What was asked without loading a module, or found none.
    pub resolutions: BTreeSet<Resolution>,
    pub env: BTreeSet<Box<[u8]>>,
    /// The variables were listed: every one of them is an input.
    pub all_env: bool,
    pub untracked: u32,
}

/// A question to the resolver, and its answer. The answer is what the test saw, not what is there when it ends.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Resolution {
    pub is_esm: bool,
    /// The directory that it was asked from.
    pub from: Box<[u8]>,
    pub specifier: Box<[u8]>,
    /// `paths` of `require.resolve()`.
    pub paths: Vec<Box<[u8]>>,
    /// `None`: there is no such module.
    pub answer: Option<Box<[u8]>>,
}

impl Recorded {
    pub const fn new() -> Self {
        Recorded {
            files: BTreeMap::new(),
            modules: BTreeSet::new(),
            resolutions: BTreeSet::new(),
            env: BTreeSet::new(),
            all_env: false,
            untracked: 0,
        }
    }

    pub fn count(&self) -> usize {
        self.files.len() + self.modules.len() + self.resolutions.len() + self.env.len()
    }

    /// Adds what `later` has to what was read before it. The modules are those of `later` alone.
    pub fn merge(&mut self, later: Recorded) {
        for (path, kind) in later.files {
            let known = self.files.entry(path).or_insert(kind);
            *known = (*known).max(kind);
        }
        self.modules = later.modules;
        self.resolutions.extend(later.resolutions);
        self.env.extend(later.env);
        self.all_env |= later.all_env;
        self.untracked |= later.untracked;
    }
}

struct State {
    recorded: Recorded,
    /// What was read in the realm that outlives the test files with `--isolate` (the package of a test
    /// environment), and libraries of the process. It is read once, so it is an input of every file from then on.
    lasting: Recorded,
    bytes: usize,
    /// Only what is below one of these is an input.
    roots: Vec<Box<[u8]>>,
    /// And not what is below one of these.
    excluded: Vec<Box<[u8]>>,
}

static STATE: Mutex<State> = Mutex::new(State {
    recorded: Recorded::new(),
    lasting: Recorded::new(),
    bytes: 0,
    roots: Vec::new(),
    excluded: Vec::new(),
});

/// `process.env` is to be made so that its reads are seen. Said before the first global object is made.
pub fn wrap_env() {
    WRAPS_ENV.store(true, Ordering::Relaxed);
}

/// From here on, what is read below `root` and not below one of `excluded` is recorded.
pub fn start(root: &[u8], excluded: Vec<Box<[u8]>>) {
    let mut state = STATE.lock();
    state.roots = vec![bun_paths::without_trailing_sep(root).into()];
    state.excluded = excluded;
    drop(state);
    RECORDING.store(true, Ordering::Release);
}

#[inline(always)]
pub fn is_recording() -> bool {
    RECORDING.load(Ordering::Relaxed)
}

/// What was recorded since the last call, and what was read once for all files.
pub fn take() -> Recorded {
    let mut state = STATE.lock();
    state.bytes = 0;
    let mut recorded = core::mem::take(&mut state.recorded);
    for (path, &kind) in &state.lasting.files {
        let known = recorded.files.entry(path.clone()).or_insert(kind);
        *known = (*known).max(kind);
    }
    (recorded.resolutions).extend(state.lasting.resolutions.iter().cloned());
    (recorded.env).extend(state.lasting.env.iter().cloned());
    recorded.all_env |= state.lasting.all_env;
    recorded.untracked |= state.lasting.untracked;
    recorded
}

/// There is a realm that outlives the test files. Not before `start`.
static HAS_LASTING_REALM: AtomicBool = AtomicBool::new(false);
/// Whether the code that called into Bun is of that realm. `None`: no JavaScript runs on this thread.
static CALLER_IS_LASTING: OnceLock<fn() -> Option<bool>> = OnceLock::new();

thread_local! {
    /// On a thread of the pool: `is_lasting()` of the call that scheduled what it runs.
    static SCHEDULED_BY_LASTING: Cell<Option<bool>> = const { Cell::new(None) };
}

pub fn has_lasting_realm(caller_is_lasting: fn() -> Option<bool>) {
    CALLER_IS_LASTING.get_or_init(|| caller_is_lasting);
    HAS_LASTING_REALM.store(true, Ordering::Release);
}

/// Whether what is read now is for `State::lasting`. It is if nothing says who reads.
pub fn is_lasting() -> bool {
    HAS_LASTING_REALM.load(Ordering::Acquire)
        && (SCHEDULED_BY_LASTING.get())
            .or_else(|| CALLER_IS_LASTING.get().and_then(|it| it()))
            .unwrap_or(true)
}

/// Runs what a call scheduled, for which `is_lasting()` was `is_lasting`.
#[inline]
pub fn run_scheduled<R>(is_lasting: bool, run: impl FnOnce() -> R) -> R {
    if !is_recording() {
        return run();
    }
    SCHEDULED_BY_LASTING.set(Some(is_lasting));
    let result = run();
    SCHEDULED_BY_LASTING.set(None);
    result
}

#[inline]
pub fn file(path: &[u8], kind: Kind) {
    if is_recording() {
        record_file(None, path, Some(kind), is_lasting());
    }
}

/// As `file`, of something that the process reads once and keeps: see `State::lasting`.
#[inline]
pub fn lasting_file(path: &[u8]) {
    if is_recording() {
        record_file(None, path, Some(Kind::Read), true);
    }
}

/// A module that the module loader read from `path`.
#[inline]
pub fn module(path: &[u8]) {
    if is_recording() {
        record_file(None, path, None, false);
    }
}

/// As `file`, of a path that is relative to `dir`.
#[inline]
pub fn file_at(dir: Fd, path: &[u8], kind: Kind) {
    if is_recording() {
        record_file(Some(dir), path, Some(kind), is_lasting());
    }
}

/// While `is_buns`, what is read of `process.env` is read by Bun itself and is not recorded: between two test
/// files that share a global, the runner lists the variables to put back the ones that a file changed.
#[inline]
pub fn env_is_read_by_bun(is_buns: bool) {
    if is_recording() {
        ENV_IS_BUNS.store(is_buns, Ordering::Relaxed);
    }
}

/// `None`: the variables were listed.
#[inline]
pub fn env(name: Option<&[u8]>) {
    if is_recording() && !ENV_IS_BUNS.load(Ordering::Relaxed) {
        record_env(name, false);
    }
}

/// As `env`, in the realm that outlives the test files: see `State::lasting`.
#[inline]
pub fn lasting_env(name: Option<&[u8]>) {
    if is_recording() {
        record_env(name, true);
    }
}

/// One of `untracked`.
#[inline]
pub fn did(what: u32) {
    if is_recording() {
        record_untracked(what, is_lasting());
    }
}

/// As `did`, if `path` can be an input.
#[inline]
pub fn did_at(path: &[u8], what: u32) {
    if is_recording() && STATE.lock().is_input(path) {
        record_untracked(what, is_lasting());
    }
}

#[cold]
fn record_untracked(what: u32, is_lasting: bool) {
    let mut state = STATE.lock();
    state.recorded.untracked |= what;
    if is_lasting {
        state.lasting.untracked |= what;
    }
}

/// The resolver was asked where a module is, for something that does not load what it finds, or found nothing.
#[cold]
pub fn resolution(asked: Resolution) {
    let is_lasting = is_lasting();
    let mut state = STATE.lock();
    // What is asked in a package about other packages is as the lockfile says.
    let is_input = state.is_input(&asked.from)
        || (bun_paths::is_absolute(&asked.specifier) && state.is_input(&asked.specifier))
        || asked.paths.iter().any(|path| state.is_input(path));
    if !is_input {
        return;
    }
    if is_lasting {
        state.lasting.resolutions.insert(asked.clone());
    }
    let len = asked.from.len()
        + asked.specifier.len()
        + asked.paths.iter().map(|it| it.len()).sum::<usize>();
    if !state.recorded.resolutions.contains(&asked) && state.has_room_for(len) {
        state.recorded.resolutions.insert(asked);
    }
}

/// `kind` is `None` for a module.
#[cold]
fn record_file(dir: Option<Fd>, path: &[u8], kind: Option<Kind>, is_lasting: bool) {
    // A module that is not a file has a name, not a path.
    if path.is_empty() || (kind.is_none() && !bun_paths::is_absolute(path)) {
        return;
    }
    let absolute = if bun_paths::is_absolute(path) {
        Path::resolve(&[path])
    } else {
        let mut buffer = bun_paths::path_buffer_pool::get();
        let base: &[u8] = match dir {
            Some(dir) if dir != Fd::cwd() => match crate::get_fd_path(dir, &mut buffer) {
                Ok(base) => base,
                Err(_) => return,
            },
            _ => match crate::getcwd_z(&mut buffer) {
                Ok(base) => base.as_bytes(),
                Err(_) => return,
            },
        };
        Path::resolve(&[base, path])
    };
    let absolute = absolute.as_bytes();
    let mut state = STATE.lock();
    if !state.is_input(absolute) {
        return;
    }
    let Some(kind) = kind else {
        if !state.recorded.modules.contains(absolute) && state.has_room_for(absolute.len()) {
            state.recorded.modules.insert(absolute.into());
        }
        return;
    };
    if is_lasting {
        let known = state.lasting.files.entry(absolute.into()).or_insert(kind);
        *known = (*known).max(kind);
    }
    if let Some(known) = state.recorded.files.get_mut(absolute) {
        *known = (*known).max(kind);
        return;
    }
    if state.has_room_for(absolute.len()) {
        state.recorded.files.insert(absolute.into(), kind);
    }
}

#[cold]
fn record_env(name: Option<&[u8]>, is_lasting: bool) {
    let mut state = STATE.lock();
    let Some(name) = name else {
        state.recorded.all_env = true;
        state.lasting.all_env |= is_lasting;
        return;
    };
    if is_lasting && !state.lasting.env.contains(name) {
        state.lasting.env.insert(name.into());
    }
    if !state.recorded.env.contains(name) && state.has_room_for(name.len()) {
        state.recorded.env.insert(name.into());
    }
}

impl State {
    /// Whether what is at `path`, which is absolute, can be an input.
    fn is_input(&self, path: &[u8]) -> bool {
        let is_below = |dirs: &[Box<[u8]>]| {
            (dirs.iter()).any(|dir| bun_paths::strip_prefix(path, dir).is_some())
        };
        !strings::contains(path, bun_paths::NODE_MODULES_NEEDLE)
            && is_below(&self.roots)
            && !is_below(&self.excluded)
    }

    fn has_room_for(&mut self, len: usize) -> bool {
        if self.recorded.count() >= MAX_INPUTS || self.bytes + len > MAX_BYTES {
            self.recorded.untracked |= untracked::TOO_MANY;
            return false;
        }
        self.bytes += len;
        true
    }
}
