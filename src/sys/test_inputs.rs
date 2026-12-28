//! What a test file reads while it runs, for `bun test --cache`: the files that it opens, stats or lists, and the
//! environment variables that it looks up. A run without the cache records nothing: every hook is one load of
//! `RECORDING`, in C++ as well (`TestInputs.h`).
//!
//! The hooks are where a JS API names a path (`NodeFS::dispatch`, `Bun.file()`, the walker of `Bun.Glob`, the
//! module loader, `process.dlopen()`, `dlopen()` of `bun:ffi`, `bun:sqlite`, `Bun.mmap()`), not in the system calls: what Bun reads for itself (the
//! resolver's directory listings, its caches) says nothing of a test.

use core::sync::atomic::{AtomicBool, Ordering};
use std::collections::{BTreeMap, BTreeSet};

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
    pub env: BTreeSet<Box<[u8]>>,
    /// The variables were listed: every one of them is an input.
    pub all_env: bool,
    pub untracked: u32,
}

impl Recorded {
    pub const fn new() -> Self {
        Recorded {
            files: BTreeMap::new(),
            modules: BTreeSet::new(),
            env: BTreeSet::new(),
            all_env: false,
            untracked: 0,
        }
    }

    /// Adds what `later` has to what was read before it. The modules are those of `later` alone.
    pub fn merge(&mut self, later: Recorded) {
        for (path, kind) in later.files {
            let known = self.files.entry(path).or_insert(kind);
            *known = (*known).max(kind);
        }
        self.modules = later.modules;
        self.env.extend(later.env);
        self.all_env |= later.all_env;
        self.untracked |= later.untracked;
    }
}

struct State {
    recorded: Recorded,
    /// What was read in the realm that outlives the test files with `--isolate` (the package of a test
    /// environment). It is read once, so it is an input of every file from then on.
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
    (recorded.env).extend(state.lasting.env.iter().cloned());
    recorded.all_env |= state.lasting.all_env;
    recorded
}

#[inline]
pub fn file(path: &[u8], kind: Kind) {
    if is_recording() {
        record_file(None, path, Some(kind), false);
    }
}

/// A module that the realm which outlives the test files loaded: see `State::lasting`.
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
        record_file(Some(dir), path, Some(kind), false);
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
        STATE.lock().recorded.untracked |= what;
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
    if strings::contains(absolute, bun_paths::NODE_MODULES_NEEDLE) {
        return;
    }
    let is_below = |dirs: &[Box<[u8]>]| {
        (dirs.iter()).any(|dir| bun_paths::strip_prefix(absolute, dir).is_some())
    };
    let mut state = STATE.lock();
    if !is_below(&state.roots) || is_below(&state.excluded) {
        return;
    }
    let Some(kind) = kind else {
        if !state.recorded.modules.contains(absolute) && state.has_room_for(absolute.len()) {
            state.recorded.modules.insert(absolute.into());
        }
        return;
    };
    if is_lasting {
        state.lasting.files.insert(absolute.into(), kind);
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
    fn has_room_for(&mut self, len: usize) -> bool {
        let recorded = &self.recorded;
        let count = recorded.files.len() + recorded.modules.len() + recorded.env.len();
        if count >= MAX_INPUTS || self.bytes + len > MAX_BYTES {
            self.recorded.untracked |= untracked::TOO_MANY;
            return false;
        }
        self.bytes += len;
        true
    }
}
