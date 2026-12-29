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
    /// The `st_mode` that `stat()` said, when the path was first asked about. `None`: nothing was there.
    pub modes: BTreeMap<Box<[u8]>, Option<u32>>,
    /// What this process could do with a path, where that decides whether a call succeeds. Also when first asked.
    pub access: BTreeMap<Box<[u8]>, Access>,
    /// Names that something was made under, which had to be free for it.
    pub free: BTreeSet<Box<[u8]>>,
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

/// What is at a path, if anything is, and which of `rwx` this process has there. Not the permission bits: they
/// differ between two checkouts of a project where the calls of a test do not.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Access(u32);

impl Access {
    const FILE: u32 = 1 << 3;
    const DIR: u32 = 2 << 3;
    const OTHER: u32 = 3 << 3;
    const WRITE: u32 = 2;

    pub fn of(path: &[u8]) -> Access {
        let path = Path::from(path);
        let Ok(stat) = crate::stat(&path) else {
            return Access(0);
        };
        let kind = match crate::kind_from_mode(stat.st_mode as _) {
            crate::FileKind::File => Self::FILE,
            crate::FileKind::Directory => Self::DIR,
            _ => Self::OTHER,
        };
        let bits = [4, Self::WRITE, 1].into_iter();
        Access(
            kind + bits
                .filter(|&bit| crate::access(&path, bit as _).is_ok())
                .sum::<u32>(),
        )
    }

    /// For a frame of a `--parallel` worker.
    pub fn to_number(self) -> u32 {
        self.0
    }

    pub fn from_number(number: u32) -> Access {
        Access(number)
    }

    /// One word.
    pub fn name(self) -> String {
        let kind = match self.0 & !7 {
            Self::FILE => "file",
            Self::DIR => "dir",
            Self::OTHER => "other",
            _ => return "absent".into(),
        };
        let bit = |bit: u32, name: char| if self.0 & bit != 0 { name } else { '-' };
        format!(
            "{kind}:{}{}{}",
            bit(4, 'r'),
            bit(Self::WRITE, 'w'),
            bit(1, 'x')
        )
    }

    /// `None`: nothing is there.
    fn can_be_written_over(self) -> Option<bool> {
        (self.0 != 0).then_some(self.0 & !7 == Self::FILE && self.0 & Self::WRITE != 0)
    }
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
            modes: BTreeMap::new(),
            access: BTreeMap::new(),
            free: BTreeSet::new(),
            modules: BTreeSet::new(),
            resolutions: BTreeSet::new(),
            env: BTreeSet::new(),
            all_env: false,
            untracked: 0,
        }
    }

    pub fn count(&self) -> usize {
        self.files.len()
            + self.modes.len()
            + self.access.len()
            + self.free.len()
            + self.modules.len()
            + self.resolutions.len()
            + self.env.len()
    }

    /// Adds what `later` has to what was read before it. The modules are those of `later` alone.
    pub fn merge(&mut self, later: Recorded) {
        for (path, kind) in later.files {
            let known = self.files.entry(path).or_insert(kind);
            *known = (*known).max(kind);
        }
        for (path, mode) in later.modes {
            self.modes.entry(path).or_insert(mode);
        }
        for (path, access) in later.access {
            self.access.entry(path).or_insert(access);
        }
        self.free.extend(later.free);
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
    /// What the test file has made or removed itself: what is at these paths, and below them, is its own doing.
    owned: BTreeSet<Box<[u8]>>,
    bytes: usize,
    /// Only what is below one of these is an input.
    roots: Vec<Box<[u8]>>,
    /// The root as links that lead into it say it, if that is another path.
    real_root: Option<Box<[u8]>>,
    /// And not what is below one of these.
    excluded: Vec<Box<[u8]>>,
}

static STATE: Mutex<State> = Mutex::new(State {
    recorded: Recorded::new(),
    lasting: Recorded::new(),
    owned: BTreeSet::new(),
    bytes: 0,
    roots: Vec::new(),
    real_root: None,
    excluded: Vec::new(),
});

/// `process.env` is to be made so that its reads are seen. Said before the first global object is made.
pub fn wrap_env() {
    WRAPS_ENV.store(true, Ordering::Relaxed);
}

/// From here on, what is read below `root` and not below one of `excluded` is recorded.
pub fn start(root: &[u8], excluded: Vec<Box<[u8]>>) {
    let root = bun_paths::without_trailing_sep(root);
    let mut buffer = bun_paths::path_buffer_pool::get();
    let real_root = crate::realpath(&Path::from(root), &mut buffer)
        .ok()
        .filter(|real| *real != root)
        .map(Box::from);
    let mut state = STATE.lock();
    state.roots = vec![root.into()];
    state.real_root = real_root;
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
    state.owned.clear();
    let mut recorded = core::mem::take(&mut state.recorded);
    for (path, &kind) in &state.lasting.files {
        let known = recorded.files.entry(path.clone()).or_insert(kind);
        *known = (*known).max(kind);
    }
    (recorded.modes).extend((state.lasting.modes.iter()).map(|(path, &mode)| (path.clone(), mode)));
    (recorded.access).extend((state.lasting.access.iter()).map(|(path, &it)| (path.clone(), it)));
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

/// See `Recorded::modes`.
#[inline]
pub fn mode(path: &[u8]) {
    if is_recording()
        && let Some(path) = absolute(None, path)
    {
        let is_lasting = is_lasting();
        let place = Place::of(&path, true);
        STATE.lock().record_mode(&place.path, is_lasting);
    }
}

/// See `Recorded::access`.
#[inline]
pub fn access(path: &[u8]) {
    if is_recording() {
        record_access(path, false);
    }
}

/// An operation on `path` failed. Why is in what is there, or in who may do what in the directories that hold it.
#[cold]
pub fn failure(path: &[u8], errno: crate::E) {
    if !is_recording() {
        return;
    }
    // `rmdir()` of a directory that is not empty.
    let kind = match errno {
        crate::E::ENOTEMPTY => Kind::Read,
        _ => Kind::Stat,
    };
    file(path, kind);
    record_access(path, true);
}

/// Something is about to be written at `path`, or with `is_exclusive` made there, which fails if the name is
/// taken. What can keep it from that is recorded. For `made`, if it succeeds: the topmost path that it makes.
#[cold]
pub fn will_write(path: &[u8], is_exclusive: bool) -> Option<Box<[u8]>> {
    if !is_recording() {
        return None;
    }
    let place = Place::of(&absolute(None, path)?, !is_exclusive).path;
    let mut state = STATE.lock();
    if !state.is_input(&place) {
        return None;
    }
    let mut topmost: &[u8] = &place;
    let mut holder = bun_paths::dirname_or_root(topmost);
    while holder != topmost && Access::of(holder) == Access(0) {
        topmost = holder;
        holder = bun_paths::dirname_or_root(topmost);
    }
    state.record_access(holder, false);
    // A file that can be written over is no input: without it the write succeeds too.
    if topmost == &*place && Access::of(&place).can_be_written_over() == Some(false) {
        state.record_access(&place, false);
        // What is in a directory that was there is not the test's.
        return None;
    }
    Some(topmost.into())
}

/// `mkdtemp()` made `path`, under a name that nobody else has.
#[inline]
pub fn made_directory(path: &[u8]) {
    if is_recording()
        && let Some(path) = absolute(None, path)
    {
        made(Place::of(&path, false).path, false);
    }
}

/// As `will_write` and `made` in one, where only the promise that the test gets says whether the write succeeds.
#[inline]
pub fn write_begins(path: &[u8], makes_folders: bool) {
    if !is_recording() {
        return;
    }
    if let Some(topmost) = will_write(path, false) {
        if !makes_folders {
            record_access(path, true);
        }
        made(topmost, false);
    }
}

/// What is at `path` is about to be removed. For `made`, if that succeeds. With `has_to_be_there` it is an error
/// if nothing is.
#[cold]
pub fn will_remove(path: &[u8], has_to_be_there: bool) -> Option<Box<[u8]>> {
    if !is_recording() {
        return None;
    }
    let is_lasting = is_lasting();
    let place = Place::of(&absolute(None, path)?, false).path;
    let mut state = STATE.lock();
    if !state.is_input(&place) {
        return None;
    }
    if !state.is_owned(&place) {
        if has_to_be_there {
            state.record_file(&place, Kind::Stat, is_lasting);
        }
        state.record_access(bun_paths::dirname_or_root(&place), is_lasting);
    }
    Some(place)
}

/// The test file made or removed what is at `path`, which `will_write` or `will_remove` returned. With
/// `is_exclusive` the name had to be free.
#[cold]
pub fn made(path: Box<[u8]>, is_exclusive: bool) {
    let mut state = STATE.lock();
    if state.is_owned(&path) {
        return;
    }
    if is_exclusive && state.has_room_for(path.len()) {
        state.recorded.free.insert(path.clone());
    }
    // Without its place here, more is recorded of it than is needed.
    if state.owned.len() < MAX_INPUTS {
        state.owned.insert(path);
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

/// `path` as an absolute one, relative to `dir` or else to the working directory. On POSIX a `..` is kept: after a
/// link to a directory it is not the directory that holds the link.
fn absolute(dir: Option<Fd>, path: &[u8]) -> Option<Box<[u8]>> {
    if path.is_empty() {
        return None;
    }
    if bun_paths::is_absolute(path) {
        return Some(match cfg!(windows) {
            true => Path::resolve(&[path]).as_bytes().into(),
            false => path.into(),
        });
    }
    let mut buffer = bun_paths::path_buffer_pool::get();
    let base: &[u8] = match dir {
        Some(dir) if dir != Fd::cwd() => crate::get_fd_path(dir, &mut buffer).ok()?,
        _ => crate::getcwd_z(&mut buffer).ok()?.as_bytes(),
    };
    Some(match cfg!(windows) {
        true => Path::resolve(&[base, path]).as_bytes().into(),
        false => [base, b"/", path].concat().into(),
    })
}

/// The file that a path leads to.
struct Place {
    path: Box<[u8]>,
    /// The links on the way, which could lead elsewhere.
    links: Vec<Box<[u8]>>,
    /// The directories that a `..` of the path is in.
    left: Vec<Box<[u8]>>,
}

impl Place {
    /// `path` is absolute. If its text says which file of the project it is, that is the path: a link in the
    /// project is followed when the state of the input is looked at. If the text says a path that is not an input,
    /// or has a `..`, the links in it are followed here, for one of them may lead into the project.
    fn of(path: &[u8], follows_last: bool) -> Place {
        let lexical = Path::resolve(&[path]);
        let climbs = !cfg!(windows) && bun_paths::components(path).any(|name| name == b"..");
        let mut place = Place {
            path: lexical.as_bytes().into(),
            links: Vec::new(),
            left: Vec::new(),
        };
        if climbs || !STATE.lock().is_input(&place.path) {
            place.follow(path, follows_last);
        }
        place
    }

    fn follow(&mut self, path: &[u8], follows_last: bool) {
        // As Linux.
        const MAX_LINKS: usize = 40;
        let reversed = |path: &[u8]| -> Vec<Box<[u8]>> {
            bun_paths::components(path).rev().map(Box::from).collect()
        };
        let mut buffer = bun_paths::path_buffer_pool::get();
        let mut pending = reversed(path);
        let mut at: Box<[u8]> = bun_paths::root(path).into();
        while let Some(name) = pending.pop() {
            if name.is_empty() || *name == *b"." {
                continue;
            }
            if *name == *b".." {
                let holder = bun_paths::dirname_or_root(&at).into();
                self.left.push(core::mem::replace(&mut at, holder));
                continue;
            }
            let next = Path::from_parts(&[&*at, &*name]);
            if self.links.len() < MAX_LINKS
                && (follows_last || !pending.is_empty())
                && let Ok(length) = crate::readlink(&next, &mut buffer[..])
            {
                self.links.push(next.as_bytes().into());
                let target = &buffer[..length];
                let target = match cfg!(windows) {
                    true => target.strip_prefix(br"\\?\").unwrap_or(target),
                    false => target,
                };
                if bun_paths::is_absolute(target) {
                    at = bun_paths::root(target).into();
                }
                pending.extend(reversed(target));
                continue;
            }
            at = next.as_bytes().into();
        }
        let state = STATE.lock();
        let below = (state.real_root.as_deref())
            .and_then(|real_root| bun_paths::strip_prefix(&at, real_root));
        self.path = match (below, state.roots.first()) {
            (Some(below), Some(root)) => Path::resolve(&[&**root, below]).as_bytes().into(),
            _ => at,
        };
    }
}

/// The `st_mode` of what is at `path`, or of what a link there leads to.
pub fn mode_of(path: &[u8]) -> Option<u32> {
    (crate::stat(&Path::from(path)).ok()).map(|stat| stat.st_mode as u32)
}

/// `kind` is `None` for a module.
#[cold]
fn record_file(dir: Option<Fd>, path: &[u8], kind: Option<Kind>, is_lasting: bool) {
    let Some(kind) = kind else {
        // A module that is not a file has a name, not a path.
        if bun_paths::is_absolute(path) {
            STATE
                .lock()
                .record_module(Path::resolve(&[path]).as_bytes());
        }
        return;
    };
    let Some(path) = absolute(dir, path) else {
        return;
    };
    let place = Place::of(&path, true);
    let mut state = STATE.lock();
    for link in &place.links {
        state.record_file(link, Kind::Stat, is_lasting);
    }
    for dir in &place.left {
        state.record_access(dir, is_lasting);
    }
    state.record_file(&place.path, kind, is_lasting);
}

/// With `of_holders`, also of the directories that hold `path`.
#[cold]
fn record_access(path: &[u8], of_holders: bool) {
    let is_lasting = is_lasting();
    let Some(path) = absolute(None, path) else {
        return;
    };
    let place = Place::of(&path, true);
    let mut state = STATE.lock();
    for dir in bun_paths::ancestors(&place.path).take(if of_holders { usize::MAX } else { 1 }) {
        state.record_access(dir, is_lasting);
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

    /// Whether the test file itself decided what is at `path`.
    fn is_owned(&self, path: &[u8]) -> bool {
        !self.owned.is_empty() && bun_paths::ancestors(path).any(|it| self.owned.contains(it))
    }

    fn record_module(&mut self, path: &[u8]) {
        if self.is_input(path)
            && !self.recorded.modules.contains(path)
            && self.has_room_for(path.len())
        {
            self.recorded.modules.insert(path.into());
        }
    }

    fn record_file(&mut self, path: &[u8], kind: Kind, is_lasting: bool) {
        if !self.is_input(path) {
            return;
        }
        if is_lasting {
            let known = self.lasting.files.entry(path.into()).or_insert(kind);
            *known = (*known).max(kind);
        }
        if let Some(known) = self.recorded.files.get_mut(path) {
            *known = (*known).max(kind);
            return;
        }
        if self.has_room_for(path.len()) {
            self.recorded.files.insert(path.into(), kind);
        }
    }

    fn record_mode(&mut self, path: &[u8], is_lasting: bool) {
        if !self.is_input(path) || self.is_owned(path) {
            return;
        }
        if is_lasting && !self.lasting.modes.contains_key(path) {
            self.lasting.modes.insert(path.into(), mode_of(path));
        }
        if !self.recorded.modes.contains_key(path) && self.has_room_for(path.len()) {
            self.recorded.modes.insert(path.into(), mode_of(path));
        }
    }

    fn record_access(&mut self, path: &[u8], is_lasting: bool) {
        if !self.is_input(path) || self.is_owned(path) {
            return;
        }
        if is_lasting && !self.lasting.access.contains_key(path) {
            self.lasting.access.insert(path.into(), Access::of(path));
        }
        if !self.recorded.access.contains_key(path) && self.has_room_for(path.len()) {
            self.recorded.access.insert(path.into(), Access::of(path));
        }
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
