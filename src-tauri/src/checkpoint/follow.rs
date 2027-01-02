//! Remembers where a project changed, so that the next checkpoint does not have
//! to look everywhere. An event only says where to look; what happened there is
//! read from the disk.

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use notify::event::{AccessKind, AccessMode, ModifyKind, RenameMode};
use notify::{Config, ErrorKind, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use super::manifest::SkipReason;
use super::platform;
use super::scan::{file_id, Scope, TAG_FILES};
use super::service::Base;

/// inotify has no recursive mode, and limits the number of watched folders.
const WATCH_EACH_DIR: bool = cfg!(target_os = "linux");
/// Above this, one full scan is simpler than many small ones.
const MAX_CHANGED: usize = 20_000;
/// Events arrive late. Wait until there were none for this long ...
const QUIET_TIME: Duration = Duration::from_millis(100);
/// ... but not forever, because some programs never stop writing.
const MAX_WAIT: Duration = Duration::from_secs(1);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

enum Message {
    Event(notify::Result<Event>),
    /// Answered when everything before it was handled.
    Ping(mpsc::Sender<()>),
    Stop,
}

/// What changed since a checkpoint.
#[derive(Clone, Debug, Default)]
pub(super) struct Changes {
    /// Something may have been missed.
    pub everything: bool,
    /// Relative paths. True when it may be a different folder than before.
    pub paths: BTreeMap<PathBuf, bool>,
}

impl Changes {
    fn add(&mut self, path: PathBuf, is_new: bool) {
        if self.everything {
            return;
        }
        *self.paths.entry(path).or_default() |= is_new;
        if self.paths.len() > MAX_CHANGED {
            self.add_everything();
        }
    }

    fn add_everything(&mut self) {
        self.everything = true;
        self.paths.clear();
    }
}

struct State {
    changes: Changes,
    /// Folders that cannot be watched, so they may always have changed.
    unwatched: BTreeSet<PathBuf>,
    last_event: Instant,
    /// The project folder itself was moved or deleted.
    lost_root: bool,
    /// The checkpoint that `changes` refers to.
    base: Option<Arc<Base>>,
}

/// Follows one project until it is dropped.
pub struct Follower {
    scope: Scope,
    root_id: Option<(u64, u64)>,
    state: Arc<Mutex<State>>,
    messages: mpsc::Sender<Message>,
    stop: Arc<AtomicBool>,
}

fn locked(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|err| err.into_inner())
}

impl Follower {
    /// Returns `None` when changes cannot be followed here.
    pub(super) fn start(scope: Scope) -> Option<Self> {
        Self::start_limited(scope, max_watched())
    }

    fn start_limited(scope: Scope, max_watched: usize) -> Option<Self> {
        if !platform::reports_changes(&scope.root) {
            return None;
        }
        let root_id = file_id(&scope.root);
        let state = Arc::new(Mutex::new(State {
            // Nothing is known before the first full scan.
            changes: Changes {
                everything: true,
                ..Changes::default()
            },
            unwatched: BTreeSet::new(),
            last_event: Instant::now(),
            lost_root: false,
            base: None,
        }));
        let (messages, received) = mpsc::channel();
        let watcher = {
            let messages = messages.clone();
            let state = state.clone();
            let scope = scope.clone();
            RecommendedWatcher::new(
                move |result: notify::Result<Event>| {
                    if let Ok(event) = &result {
                        let is_relevant = event.need_rescan()
                            || (is_change(&event.kind)
                                && event
                                    .paths
                                    .iter()
                                    .any(|path| relative(&scope, path).is_some()));
                        if !is_relevant {
                            return;
                        }
                    }
                    locked(&state).last_event = Instant::now();
                    let _ = messages.send(Message::Event(result));
                },
                Config::default(),
            )
            .ok()?
        };
        let stop = Arc::new(AtomicBool::new(false));
        let mut worker = Worker {
            scope: scope.clone(),
            watcher,
            state: state.clone(),
            stop: stop.clone(),
            watched: HashSet::new(),
            max_watched,
        };
        // Before the first scan, so that no change during it is missed.
        if WATCH_EACH_DIR {
            worker.watch_tree(PathBuf::new());
        } else {
            worker
                .watcher
                .watch(&scope.root, RecursiveMode::Recursive)
                .ok()?;
        }
        thread::Builder::new()
            .name("farledge-follower".into())
            .spawn(move || worker.run(received))
            .ok()?;
        Some(Self {
            scope,
            root_id,
            state,
            messages,
            stop,
        })
    }

    /// False when it follows a folder that is no longer the project, or leaves
    /// out other folders than `scope` does.
    pub(super) fn is_current(&self, scope: &Scope) -> bool {
        self.scope == *scope
            && self.root_id == file_id(&scope.root)
            && !locked(&self.state).lost_root
    }

    /// Wait for events about changes that were already made.
    pub(super) fn settle(&self) {
        if locked(&self.state).changes.everything {
            return;
        }
        let started = Instant::now();
        loop {
            let last = locked(&self.state).last_event.max(started);
            if last.elapsed() >= QUIET_TIME || started.elapsed() >= MAX_WAIT {
                break;
            }
            thread::sleep(QUIET_TIME / 5);
        }
        let (answer, answered) = mpsc::channel();
        let is_handled = self.messages.send(Message::Ping(answer)).is_ok()
            && answered.recv_timeout(ANSWER_TIMEOUT).is_ok();
        if !is_handled {
            locked(&self.state).changes.add_everything();
        }
    }

    /// Take the changes so far. Later ones count for the checkpoint after.
    pub(super) fn take(&self) -> (Changes, Option<Arc<Base>>) {
        let mut state = locked(&self.state);
        let mut changes = std::mem::take(&mut state.changes);
        if state.lost_root {
            changes.add_everything();
        }
        for folder in &state.unwatched {
            changes.add(folder.clone(), true);
        }
        (changes, state.base.clone())
    }

    /// The checkpoint was not made, so its changes are still to be saved.
    pub(super) fn put_back(&self, changes: Changes) {
        let mut state = locked(&self.state);
        if changes.everything {
            state.changes.add_everything();
        }
        for (path, is_new) in changes.paths {
            state.changes.add(path, is_new);
        }
    }

    pub(super) fn set_base(&self, base: Base) {
        locked(&self.state).base = Some(Arc::new(base));
    }
}

impl Drop for Follower {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // Ends the worker, which drops the watcher.
        let _ = self.messages.send(Message::Stop);
    }
}

/// Opening and reading are not changes. Closing a file that was open for
/// writing is, because Linux does not report writes through mapped memory.
fn is_change(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
        || matches!(
            kind,
            EventKind::Access(AccessKind::Close(AccessMode::Write))
        )
}

/// The path inside the project. `None` if it is in a folder that is certainly
/// left out. Others are recognized when they are looked at.
fn relative(scope: &Scope, path: &Path) -> Option<PathBuf> {
    let relative = path.strip_prefix(&scope.root).ok()?;
    // Events about the left out folder itself still matter.
    let is_left_out = relative.ancestors().skip(1).any(|above| {
        above.file_name().is_some_and(is_always_skipped)
            || scope.skip.iter().any(|chosen| chosen.0 == above)
    }) || path.starts_with(&scope.own_data);
    (!is_left_out).then(|| relative.to_path_buf())
}

fn is_always_skipped(name: &OsStr) -> bool {
    name == ".git" || name == "node_modules" || name == "__pycache__"
}

/// Other programs need watches too.
fn max_watched() -> usize {
    fs::read_to_string("/proc/sys/fs/inotify/max_user_watches")
        .ok()
        .and_then(|text| text.trim().parse::<usize>().ok())
        .unwrap_or(8192)
        / 2
}

struct Worker {
    scope: Scope,
    watcher: RecommendedWatcher,
    state: Arc<Mutex<State>>,
    stop: Arc<AtomicBool>,
    /// Only with `WATCH_EACH_DIR`.
    watched: HashSet<PathBuf>,
    max_watched: usize,
}

impl Worker {
    fn run(mut self, messages: mpsc::Receiver<Message>) {
        while let Ok(message) = messages.recv() {
            match message {
                Message::Event(Ok(event)) => self.handle(event),
                Message::Event(Err(_)) => locked(&self.state).changes.add_everything(),
                Message::Ping(answer) => {
                    let _ = answer.send(());
                }
                Message::Stop => break,
            }
        }
    }

    fn handle(&mut self, event: Event) {
        if event.need_rescan() {
            // New folders may have been missed too.
            if WATCH_EACH_DIR {
                self.watch_tree(PathBuf::new());
            }
            locked(&self.state).changes.add_everything();
            return;
        }
        let is_new = !matches!(
            event.kind,
            EventKind::Access(_)
                | EventKind::Modify(
                    ModifyKind::Any
                        | ModifyKind::Data(_)
                        | ModifyKind::Metadata(_)
                        | ModifyKind::Other
                )
        );
        for path in &event.paths {
            let Some(relative) = relative(&self.scope, path) else {
                continue;
            };
            if relative.as_os_str().is_empty() {
                let is_gone = matches!(
                    event.kind,
                    EventKind::Remove(_)
                        | EventKind::Modify(ModifyKind::Name(RenameMode::From | RenameMode::Any))
                );
                if is_gone {
                    locked(&self.state).lost_root = true;
                }
                continue;
            }
            if WATCH_EACH_DIR && is_new {
                self.update_watches(&relative);
            }
            // Only now: what was added before the folder was watched is found
            // by looking at all of it.
            locked(&self.state).changes.add(relative, is_new);
        }
    }

    fn update_watches(&mut self, path: &Path) {
        // `notify` stops watching a folder that was moved or deleted, and with
        // it everything inside.
        if self.watched.contains(path) {
            self.watched.retain(|folder| !folder.starts_with(path));
        }
        let is_tag = path
            .file_name()
            .is_some_and(|name| TAG_FILES.iter().any(|tag| name == *tag));
        let folder = match path.parent() {
            // The folder may no longer be left out.
            Some(parent) if is_tag => parent,
            _ => path,
        };
        let is_folder =
            fs::symlink_metadata(self.scope.root.join(folder)).is_ok_and(|meta| meta.is_dir());
        if is_folder {
            self.watch_tree(folder.to_path_buf());
        }
    }

    /// Watch a folder and the ones inside it, except those left out.
    fn watch_tree(&mut self, start: PathBuf) {
        let root_device = device(&self.scope.root);
        let mut queue = VecDeque::from([start]);
        while let Some(folder) = queue.pop_front() {
            if self.stop.load(Ordering::Relaxed) {
                return;
            }
            let path = self.scope.root.join(&folder);
            let is_root = folder.as_os_str().is_empty();
            if !is_root
                && (folder.file_name().is_some_and(is_always_skipped)
                    || path == self.scope.own_data
                    || self.scope.skip.iter().any(|chosen| chosen.0 == folder))
            {
                continue;
            }
            let is_reported = device(&path) == root_device || platform::reports_changes(&path);
            let has_room = self.watched.len() < self.max_watched || self.watched.contains(&folder);
            // Attach before listing, so nothing created in between is missed.
            let result = if is_reported && has_room {
                self.watcher.watch(&path, RecursiveMode::NonRecursive)
            } else {
                Err(notify::Error::new(ErrorKind::MaxFilesWatch))
            };
            match result {
                Ok(()) => {}
                // Already gone again.
                Err(err) if matches!(err.kind, ErrorKind::PathNotFound) => continue,
                Err(_) => {
                    locked(&self.state).unwatched.insert(folder);
                    continue;
                }
            }
            self.watched.insert(folder.clone());
            // Watched itself to notice when it is no longer left out.
            let is_left_out = !is_root
                && fs::symlink_metadata(&path).is_ok_and(|meta| {
                    let reason = self.scope.skip_reason(&folder, &meta);
                    matches!(
                        reason,
                        Some(SkipReason::Cache) | Some(SkipReason::Dependencies)
                    )
                });
            if is_left_out {
                continue;
            }
            for item in fs::read_dir(&path).into_iter().flatten().flatten() {
                if item.file_type().is_ok_and(|kind| kind.is_dir()) {
                    queue.push_back(folder.join(item.file_name()));
                }
            }
        }
    }
}

fn device(path: &Path) -> Option<u64> {
    file_id(path).map(|(device, _)| device)
}

#[cfg(all(test, unix))]
#[path = "follow_tests.rs"]
mod tests;
