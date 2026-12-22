//! Debounced filesystem watcher backed by `notify`.
//!
//! One recursive watcher is kept per canonical project root. Events are
//! coalesced on a dedicated thread and emitted to the webview as
//! `farledge://fs-changed` with `{ root, paths }`.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::event::{CreateKind, ModifyKind, RenameMode};
use notify::{
    Config, ErrorKind, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::blocking;
use super::fs::is_temp_file_name;

pub const FS_CHANGED_EVENT: &str = "farledge://fs-changed";
const DEBOUNCE: Duration = Duration::from_millis(140);
/// Upper bound on postponing a batch, so a long build still reports progress.
const MAX_WAIT: Duration = Duration::from_millis(1000);
/// inotify has no recursive mode: every directory takes one of a limited number
/// of per-user watches. There we attach directories one by one and leave out the
/// ignored ones. Other platforms cover the whole tree with a single watch.
const WATCH_EACH_DIR: bool = cfg!(target_os = "linux");

#[derive(Debug, Clone, Serialize)]
pub struct FsChangedPayload {
    pub root: String,
    pub paths: Vec<String>,
}

enum Message {
    Event(notify::Result<Event>),
    /// Only wakes the worker so it notices `stop`.
    Wake,
}

struct WatchHandle {
    owners: HashSet<String>,
    stop: Arc<AtomicBool>,
    wake: mpsc::Sender<Message>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub struct WatcherState {
    watchers: Mutex<HashMap<PathBuf, WatchHandle>>,
}

impl WatcherState {
    fn stop_handle(mut handle: WatchHandle) {
        handle.stop.store(true, Ordering::SeqCst);
        // The worker owns the watcher and drops it on the way out.
        let _ = handle.wake.send(Message::Wake);
        if let Some(thread) = handle.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for WatcherState {
    fn drop(&mut self) {
        let handles: Vec<WatchHandle> = match self.watchers.lock() {
            Ok(mut map) => map.drain().map(|(_, handle)| handle).collect(),
            Err(_) => Vec::new(),
        };
        for handle in handles {
            Self::stop_handle(handle);
        }
    }
}

/// Access events only say a file was opened or closed. inotify reports them for
/// our own reads (`git status`, `list_dir`, opening a tab), so forwarding them
/// would make every refresh trigger the next one.
fn is_change(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

/// Noise directories we never need to report to the UI.
fn is_ignored_relative(relative: &Path) -> bool {
    let parts: Vec<String> = relative
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    for (index, part) in parts.iter().enumerate() {
        if matches!(
            part.as_str(),
            "node_modules" | "target" | "dist" | ".next" | ".turbo" | ".pnpm-store"
        ) {
            return true;
        }
        if part == ".git"
            && matches!(
                parts.get(index + 1).map(String::as_str),
                Some("objects") | Some("logs")
            )
        {
            return true;
        }
    }
    parts
        .last()
        .is_some_and(|name| name == ".ds_store" || is_temp_file_name(name))
}

fn is_relevant(root: &Path, path: &Path) -> bool {
    match path.strip_prefix(root) {
        Ok(relative) => relative.as_os_str().is_empty() || !is_ignored_relative(relative),
        Err(_) => false,
    }
}

/// Watch `start` and every directory below it that is not ignored, returning the
/// directories covered. Symlinks are not followed: their targets are either
/// watched under their real path or outside the project.
fn watch_tree(
    watcher: &mut impl Watcher,
    root: &Path,
    start: &Path,
    stop: &AtomicBool,
) -> notify::Result<Vec<PathBuf>> {
    let mut watched = Vec::new();
    let mut queue = VecDeque::from([start.to_path_buf()]);
    while let Some(dir) = queue.pop_front() {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        // Attach before listing, so nothing created in between is missed.
        if let Err(err) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
            if dir == root || matches!(err.kind, ErrorKind::MaxFilesWatch) {
                return Err(err);
            }
            // Unreadable, or already gone again.
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) && is_relevant(root, &path) {
                    queue.push_back(path);
                }
            }
        }
        watched.push(dir);
    }
    Ok(watched)
}

/// Directories that appeared with this event and are not watched yet.
fn new_directories(root: &Path, event: &Event) -> Vec<PathBuf> {
    if event.need_rescan() {
        // Events were dropped, possibly including new directories.
        return vec![root.to_path_buf()];
    }
    if !matches!(
        event.kind,
        EventKind::Create(CreateKind::Folder) | EventKind::Modify(ModifyKind::Name(RenameMode::To))
    ) {
        return Vec::new();
    }
    event
        .paths
        .iter()
        .filter(|path| is_relevant(root, path))
        .filter(|path| path.symlink_metadata().is_ok_and(|meta| meta.is_dir()))
        .cloned()
        .collect()
}

fn canonical_root(root: &str) -> Result<PathBuf, String> {
    let canonical = PathBuf::from(root)
        .canonicalize()
        .map_err(|err| format!("Project root is not accessible: {err}"))?;
    if !canonical.is_dir() {
        return Err("Project root is not a directory".into());
    }
    Ok(canonical)
}

/// Reference-counted watcher attachment. A watcher is spawned only for the
/// first owner window; additional windows simply join the same handle.
pub fn watch_project_impl_with<F>(
    emitter: F,
    state: &WatcherState,
    root: &str,
    window_label: &str,
) -> Result<String, String>
where
    F: Fn(FsChangedPayload) + Send + 'static,
{
    let canonical = canonical_root(root)?;
    let root_string = canonical.to_string_lossy().into_owned();

    let mut map = state
        .watchers
        .lock()
        .map_err(|_| "Watcher state is unavailable".to_string())?;

    if let Some(handle) = map.get_mut(&canonical) {
        handle.owners.insert(window_label.to_string());
        return Ok(root_string);
    }

    let (tx, rx) = mpsc::channel::<Message>();
    let wake = tx.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let mut watcher = RecommendedWatcher::new(
        move |result: notify::Result<Event>| {
            if matches!(&result, Ok(event) if !is_change(&event.kind)) {
                return;
            }
            let _ = tx.send(Message::Event(result));
        },
        Config::default(),
    )
    .map_err(|err| format!("Cannot create file watcher: {err}"))?;

    if WATCH_EACH_DIR {
        watch_tree(&mut watcher, &canonical, &canonical, &stop).map(|_| ())
    } else {
        watcher.watch(&canonical, RecursiveMode::Recursive)
    }
    .map_err(|err| format!("Cannot watch project folder: {err}"))?;

    let thread_root = canonical.clone();
    let thread_root_string = root_string.clone();
    let thread_stop = stop.clone();
    let worker = thread::Builder::new()
        .name("farledge-watcher".into())
        .spawn(move || {
            let mut pending: BTreeSet<PathBuf> = BTreeSet::new();
            let mut flush_at: Option<Instant> = None;
            let mut batch_deadline: Option<Instant> = None;

            loop {
                if thread_stop.load(Ordering::SeqCst) {
                    break;
                }
                let wait = match flush_at {
                    Some(deadline) => deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(60)),
                    None => Duration::from_millis(80),
                };
                match rx.recv_timeout(wait) {
                    Ok(Message::Event(Ok(event))) => {
                        let mut relevant = false;
                        if WATCH_EACH_DIR {
                            for dir in new_directories(&thread_root, &event) {
                                match watch_tree(&mut watcher, &thread_root, &dir, &thread_stop) {
                                    // Their contents may predate the watch.
                                    Ok(dirs) => {
                                        pending.extend(dirs);
                                        relevant = true;
                                    }
                                    Err(err) => eprintln!(
                                        "[farledge] cannot watch {}: {err}",
                                        dir.display()
                                    ),
                                }
                            }
                        }
                        for path in event.paths {
                            if is_relevant(&thread_root, &path) {
                                pending.insert(path);
                                relevant = true;
                            }
                        }
                        if relevant {
                            let now = Instant::now();
                            let deadline = *batch_deadline.get_or_insert(now + MAX_WAIT);
                            flush_at = Some((now + DEBOUNCE).min(deadline));
                        }
                    }
                    Ok(Message::Event(Err(_)) | Message::Wake) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }

                if let Some(deadline) = flush_at {
                    if Instant::now() >= deadline {
                        if !pending.is_empty() {
                            let paths = pending
                                .iter()
                                .map(|path| path.to_string_lossy().into_owned())
                                .collect();
                            let payload = FsChangedPayload {
                                root: thread_root_string.clone(),
                                paths,
                            };
                            emitter(payload);
                            pending.clear();
                        }
                        flush_at = None;
                        batch_deadline = None;
                    }
                }
            }
        })
        .map_err(|err| format!("Cannot start watcher thread: {err}"))?;

    let mut owners = HashSet::new();
    owners.insert(window_label.to_string());
    map.insert(
        canonical,
        WatchHandle {
            owners,
            stop,
            wake,
            thread: Some(worker),
        },
    );
    Ok(root_string)
}

pub fn watch_project_impl(
    app: &AppHandle,
    state: &WatcherState,
    root: &str,
    window_label: &str,
) -> Result<String, String> {
    let app_handle = app.clone();
    watch_project_impl_with(
        move |payload| {
            let _ = app_handle.emit(FS_CHANGED_EVENT, payload);
        },
        state,
        root,
        window_label,
    )
}

/// Detach one window from a root. The watcher is stopped only when the last
/// owning window is removed.
pub fn unwatch_project_impl(
    state: &WatcherState,
    root: &str,
    window_label: &str,
) -> Result<(), String> {
    let key = PathBuf::from(root)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(root));
    let removed = {
        let mut map = state
            .watchers
            .lock()
            .map_err(|_| "Watcher state is unavailable".to_string())?;
        let became_empty = match map.get_mut(&key) {
            Some(handle) => {
                handle.owners.remove(window_label);
                handle.owners.is_empty()
            }
            None => false,
        };
        if became_empty {
            map.remove(&key)
        } else {
            None
        }
    };
    if let Some(handle) = removed {
        WatcherState::stop_handle(handle);
    }
    Ok(())
}

/// Remove a destroyed window from every watched root, stopping watchers whose
/// owner set becomes empty. Other windows keep their watchers alive.
pub fn cleanup_window_watchers(state: &WatcherState, window_label: &str) {
    let handles: Vec<WatchHandle> = {
        let mut map = match state.watchers.lock() {
            Ok(map) => map,
            Err(poisoned) => poisoned.into_inner(),
        };
        let mut empty_keys: Vec<PathBuf> = Vec::new();
        for (key, handle) in map.iter_mut() {
            handle.owners.remove(window_label);
            if handle.owners.is_empty() {
                empty_keys.push(key.clone());
            }
        }
        empty_keys
            .into_iter()
            .filter_map(|key| map.remove(&key))
            .collect()
    };
    for handle in handles {
        WatcherState::stop_handle(handle);
    }
}

#[tauri::command]
pub async fn watch_project(
    app: AppHandle,
    window: tauri::WebviewWindow,
    root: String,
) -> Result<String, String> {
    blocking(move || {
        let state = app.state::<WatcherState>();
        let watched = watch_project_impl(&app, &state, &root, window.label())?;
        // The window may have been destroyed (and cleaned up) before we attached.
        if app.get_webview_window(window.label()).is_none() {
            unwatch_project_impl(&state, &root, window.label())?;
        }
        Ok(watched)
    })
    .await
}

#[tauri::command]
pub async fn unwatch_project(window: tauri::WebviewWindow, root: String) -> Result<(), String> {
    blocking(move || {
        unwatch_project_impl(&window.state::<WatcherState>(), &root, window.label())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_noisy_directories_but_reports_source_changes() {
        assert!(is_ignored_relative(Path::new("node_modules/pkg/index.js")));
        assert!(is_ignored_relative(Path::new("src-tauri/target/debug/app")));
        assert!(is_ignored_relative(Path::new("dist/assets/index.js")));
        assert!(is_ignored_relative(Path::new(".git/objects/ab/cdef")));
        assert!(is_ignored_relative(Path::new(".DS_Store")));
        assert!(is_ignored_relative(Path::new("src/.farledge-12-1.tmp")));

        assert!(!is_ignored_relative(Path::new("src/App.tsx")));
        assert!(!is_ignored_relative(Path::new(".git/HEAD")));
        assert!(!is_ignored_relative(Path::new("README.md")));
    }

    #[test]
    fn reading_files_is_not_reported_as_a_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("a.txt");
        std::fs::write(&file, "one").unwrap();
        let state = WatcherState::default();
        let (tx, rx) = mpsc::channel();
        watch_project_impl_with(
            move |payload| {
                let _ = tx.send(payload.paths);
            },
            &state,
            &root.to_string_lossy(),
            "win-a",
        )
        .unwrap();
        // Drain events some backends replay for the setup above.
        while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}

        std::fs::read(&file).unwrap();
        let _ = std::fs::read_dir(&root).unwrap().count();
        assert!(rx.recv_timeout(Duration::from_millis(700)).is_err());

        std::fs::write(&file, "two").unwrap();
        let paths = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(paths.contains(&file.to_string_lossy().into_owned()));
    }

    #[test]
    fn constant_changes_are_still_reported() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let state = WatcherState::default();
        let (tx, rx) = mpsc::channel();
        watch_project_impl_with(
            move |payload| {
                let _ = tx.send(payload.paths);
            },
            &state,
            &root.to_string_lossy(),
            "win-a",
        )
        .unwrap();

        // Never quiet for as long as DEBOUNCE.
        let started = Instant::now();
        let mut reported = false;
        while !reported && started.elapsed() < MAX_WAIT * 4 {
            std::fs::write(root.join("busy.txt"), "x").unwrap();
            reported = rx.recv_timeout(Duration::from_millis(20)).is_ok();
        }
        assert!(reported);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn ignored_directories_take_no_watches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for path in ["src/ui", "node_modules/a/b", "app/target/debug", ".git/objects/ab", ".git/refs"] {
            std::fs::create_dir_all(root.join(path)).unwrap();
        }
        std::os::unix::fs::symlink(root.join("src"), root.join("link")).unwrap();
        let mut watcher = RecommendedWatcher::new(|_| {}, Config::default()).unwrap();

        let watched = watch_tree(&mut watcher, &root, &root, &AtomicBool::new(false)).unwrap();
        let watched: BTreeSet<_> = watched
            .iter()
            .map(|path| path.strip_prefix(&root).unwrap().to_str().unwrap())
            .collect();
        assert_eq!(
            watched,
            BTreeSet::from(["", ".git", ".git/refs", "app", "src", "src/ui"])
        );
    }

    #[test]
    fn directories_added_later_are_watched() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let state = WatcherState::default();
        let (tx, rx) = mpsc::channel();
        watch_project_impl_with(
            move |payload| {
                let _ = tx.send(payload.paths);
            },
            &state,
            &root.to_string_lossy(),
            "win-a",
        )
        .unwrap();
        let expect_change = |file: PathBuf| {
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
            std::fs::write(&file, "x").unwrap();
            let paths = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(paths.contains(&file.to_string_lossy().into_owned()), "{paths:?}");
        };

        std::fs::create_dir_all(root.join("a/b/c")).unwrap();
        expect_change(root.join("a/b/c/one.txt"));

        std::fs::rename(root.join("a"), root.join("moved")).unwrap();
        expect_change(root.join("moved/b/c/two.txt"));

        // Same path again after a delete.
        std::fs::remove_dir_all(root.join("moved")).unwrap();
        std::fs::create_dir_all(root.join("moved/b")).unwrap();
        expect_change(root.join("moved/b/three.txt"));

        std::fs::create_dir_all(outside.path().join("in/deep")).unwrap();
        if std::fs::rename(outside.path().join("in"), root.join("in")).is_ok() {
            expect_change(root.join("in/deep/four.txt"));
        }
    }

    #[test]
    fn watcher_refcounts_shared_root_across_windows() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let key = PathBuf::from(&root);
        let state = WatcherState::default();

        // Two windows watch the same root: one watcher, two owners.
        watch_project_impl_with(|_| {}, &state, &root, "win-a").unwrap();
        watch_project_impl_with(|_| {}, &state, &root, "win-b").unwrap();
        {
            let map = state.watchers.lock().unwrap();
            assert_eq!(map.len(), 1);
            let owners = &map[&key].owners;
            assert_eq!(owners.len(), 2);
            assert!(owners.contains("win-a"));
            assert!(owners.contains("win-b"));
        }

        // Removing one window keeps the watcher alive for the other window.
        unwatch_project_impl(&state, &root, "win-a").unwrap();
        {
            let map = state.watchers.lock().unwrap();
            assert!(map.contains_key(&key));
            let owners = &map[&key].owners;
            assert_eq!(owners.len(), 1);
            assert!(owners.contains("win-b"));
        }

        // Removing the last owner stops and drops the watcher.
        unwatch_project_impl(&state, &root, "win-b").unwrap();
        assert!(state.watchers.lock().unwrap().is_empty());
        // Further unwatch calls are harmless.
        unwatch_project_impl(&state, &root, "win-b").unwrap();
    }

    #[test]
    fn cleanup_window_watchers_only_affects_destroyed_window() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let root_a = dir_a.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let root_b = dir_b.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let key_a = PathBuf::from(&root_a);
        let key_b = PathBuf::from(&root_b);
        let state = WatcherState::default();

        // root_a is watched by win-a and win-b; root_b only by win-a.
        watch_project_impl_with(|_| {}, &state, &root_a, "win-a").unwrap();
        watch_project_impl_with(|_| {}, &state, &root_a, "win-b").unwrap();
        watch_project_impl_with(|_| {}, &state, &root_b, "win-a").unwrap();

        cleanup_window_watchers(&state, "win-a");
        {
            let map = state.watchers.lock().unwrap();
            assert_eq!(map.len(), 1);
            assert!(map.contains_key(&key_a));
            assert!(!map.contains_key(&key_b));
            assert_eq!(map[&key_a].owners.len(), 1);
            assert!(map[&key_a].owners.contains("win-b"));
        }

        cleanup_window_watchers(&state, "win-b");
        assert!(state.watchers.lock().unwrap().is_empty());
    }

    #[test]
    fn relevance_requires_paths_inside_root() {
        let root = Path::new("/tmp/farledge-root");
        assert!(is_relevant(root, Path::new("/tmp/farledge-root/src/main.ts")));
        assert!(!is_relevant(root, Path::new("/tmp/farledge-root-other/src/main.ts")));
        assert!(!is_relevant(root, Path::new("/tmp/elsewhere/file.txt")));
        assert!(!is_relevant(root, Path::new("/tmp/farledge-root/node_modules/a.js")));
    }
}
