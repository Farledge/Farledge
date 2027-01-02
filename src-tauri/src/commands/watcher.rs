//! Debounced filesystem watcher backed by `notify`.
//!
//! One recursive watcher is kept per canonical project root. Events are
//! coalesced on a dedicated thread and emitted to the webview as
//! `farledge://fs-changed` with `{ root, paths }`.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::event::{CreateKind, ModifyKind, RenameMode};
use notify::{
    Config, ErrorKind, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::blocking;
use super::checkpoints::{stop_unused_followers, CheckpointState};
use super::fs::is_temp_file_name;

pub const FS_CHANGED_EVENT: &str = "farledge://fs-changed";
const DEBOUNCE: Duration = Duration::from_millis(140);
/// Upper bound on postponing a batch, so a long build still reports progress.
const MAX_WAIT: Duration = Duration::from_millis(1000);
/// inotify has no recursive mode: every directory takes one of a limited number
/// of per-user watches. There we attach directories one by one and leave out the
/// ignored ones. Other platforms cover the whole tree with a single watch.
const WATCH_EACH_DIR: bool = cfg!(target_os = "linux");
/// Keep in sync with `DEFAULT_WATCHER_IGNORE_PATTERNS` in
/// `src/core/services/settings.ts`.
pub const DEFAULT_IGNORE_PATTERNS: &[&str] = &[
    ".git/objects",
    ".git/logs",
    ".DS_Store",
    "Thumbs.db",
    ".cache",
    "node_modules",
    "dist",
    ".next",
    ".nuxt",
    ".turbo",
    ".pnpm-store",
    ".vite",
    ".output",
    "coverage",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "*.pyc",
    "*.egg-info",
    ".gradle",
    "build",
    "out",
    "*.class",
    "DerivedData",
    "Pods",
    ".build",
    "cmake-build-*",
    "*.o",
];
const MAX_IGNORE_PATTERNS: usize = 500;
const MAX_IGNORE_PATTERN_LEN: usize = 200;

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
    rescan: Arc<AtomicBool>,
    wake: mpsc::Sender<Message>,
    thread: Option<JoinHandle<()>>,
}

pub struct WatcherState {
    watchers: Mutex<HashMap<PathBuf, WatchHandle>>,
    ignore_matcher: Arc<RwLock<IgnoreMatcher>>,
}

impl Default for WatcherState {
    fn default() -> Self {
        Self {
            watchers: Mutex::new(HashMap::new()),
            ignore_matcher: Arc::new(RwLock::new(IgnoreMatcher::default())),
        }
    }
}

impl WatcherState {
    /// The projects open in any window.
    pub fn roots(&self) -> Vec<PathBuf> {
        self.watchers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .keys()
            .cloned()
            .collect()
    }

    /// Whether any window has this project open. `root` must be canonical.
    pub fn is_watched(&self, root: &Path) -> bool {
        self.watchers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(root)
    }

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

/// Normalize one ignore pattern: trim, forward slashes, strip leading `./` and
/// surrounding `/`, collapse repeated `/`, and lowercase.
fn normalize_pattern(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    let mut value = String::with_capacity(replaced.len());
    for ch in replaced.chars() {
        if ch == '/' && value.ends_with('/') {
            continue;
        }
        value.push(ch);
    }
    loop {
        if let Some(rest) = value.strip_prefix("./") {
            value = rest.to_string();
        } else if let Some(rest) = value.strip_prefix('/') {
            value = rest.to_string();
        } else {
            break;
        }
    }
    let lowered: String = value
        .trim_end_matches('/')
        .chars()
        .flat_map(char::to_lowercase)
        .collect();
    lowered
        .chars()
        .take(MAX_IGNORE_PATTERN_LEN)
        .collect::<String>()
        .trim_matches('/')
        .to_string()
}

fn has_wildcard(pattern: &str) -> bool {
    pattern.bytes().any(|byte| byte == b'*' || byte == b'?')
}

/// Match a single path component against a normalized pattern segment.
fn glob_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == '?' || pattern[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == '*' {
            star = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(star_pi) = star {
            pi = star_pi + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn segment_matches(pattern: &str, text: &str) -> bool {
    if has_wildcard(pattern) {
        glob_match(pattern, text)
    } else {
        pattern == text
    }
}

/// Compiled, case-insensitive ignore rules for relative project paths.
///
/// Single-segment patterns match any path component. Multi-segment patterns
/// match any consecutive run of components, so `.git/objects` also covers
/// `subproject/.git/objects/...`.
#[derive(Debug, Clone)]
pub struct IgnoreMatcher {
    single: Vec<String>,
    multi: Vec<Vec<String>>,
}

impl Default for IgnoreMatcher {
    fn default() -> Self {
        Self::from_strs(DEFAULT_IGNORE_PATTERNS.iter().copied())
    }
}

impl IgnoreMatcher {
    pub fn new(patterns: &[String]) -> Self {
        Self::from_strs(patterns.iter().map(String::as_str))
    }

    fn from_strs<'a>(patterns: impl Iterator<Item = &'a str>) -> Self {
        let mut matcher = Self {
            single: Vec::new(),
            multi: Vec::new(),
        };
        let mut seen = HashSet::new();
        for raw in patterns.take(MAX_IGNORE_PATTERNS) {
            let normalized = normalize_pattern(raw);
            if normalized.is_empty() {
                continue;
            }
            if !seen.insert(normalized.clone()) {
                continue;
            }
            let segments: Vec<String> = normalized.split('/').map(str::to_string).collect();
            if segments.len() == 1 {
                matcher.single.push(segments[0].clone());
            } else {
                matcher.multi.push(segments);
            }
        }
        matcher
    }

    pub fn is_ignored(&self, relative: &Path) -> bool {
        if self.single.is_empty() && self.multi.is_empty() {
            return false;
        }
        if self.multi.is_empty() {
            return relative.components().any(|component| match component {
                Component::Normal(part) => {
                    let text = part.to_string_lossy().to_lowercase();
                    self.single
                        .iter()
                        .any(|pattern| segment_matches(pattern, &text))
                }
                _ => false,
            });
        }
        let parts: Vec<String> = relative
            .components()
            .filter_map(|component| match component {
                Component::Normal(part) => Some(part.to_string_lossy().to_lowercase()),
                _ => None,
            })
            .collect();
        for part in &parts {
            if self
                .single
                .iter()
                .any(|pattern| segment_matches(pattern, part))
            {
                return true;
            }
        }
        for pattern in &self.multi {
            let width = pattern.len();
            if parts.len() < width {
                continue;
            }
            for start in 0..=parts.len() - width {
                if pattern
                    .iter()
                    .enumerate()
                    .all(|(offset, segment)| segment_matches(segment, &parts[start + offset]))
                {
                    return true;
                }
            }
        }
        false
    }
}

/// Noise paths we never need to report to the UI. Farledge's own atomic-save
/// temp files are always ignored, regardless of user rules.
fn is_ignored_relative(relative: &Path, matcher: &IgnoreMatcher) -> bool {
    if let Some(name) = relative.file_name() {
        let name = name.to_string_lossy().to_lowercase();
        if is_temp_file_name(&name) {
            return true;
        }
    }
    matcher.is_ignored(relative)
}

fn is_relevant(root: &Path, path: &Path, matcher: &IgnoreMatcher) -> bool {
    match path.strip_prefix(root) {
        Ok(relative) => relative.as_os_str().is_empty() || !is_ignored_relative(relative, matcher),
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
    matcher: &IgnoreMatcher,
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
                if entry.file_type().is_ok_and(|kind| kind.is_dir())
                    && is_relevant(root, &path, matcher)
                {
                    queue.push_back(path);
                }
            }
        }
        watched.push(dir);
    }
    Ok(watched)
}

/// Directories that appeared with this event and are not watched yet.
fn new_directories(root: &Path, event: &Event, matcher: &IgnoreMatcher) -> Vec<PathBuf> {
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
        .filter(|path| is_relevant(root, path, matcher))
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

/// Replace the live ignore rules used by all current and future watchers.
pub fn set_ignore_patterns_impl(state: &WatcherState, patterns: &[String]) {
    let matcher = IgnoreMatcher::new(patterns);
    {
        let mut current = state
            .ignore_matcher
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *current = matcher;
    }
    if WATCH_EACH_DIR {
        let map = state
            .watchers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for handle in map.values() {
            handle.rescan.store(true, Ordering::SeqCst);
            let _ = handle.wake.send(Message::Wake);
        }
    }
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

    let initial_matcher = state
        .ignore_matcher
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let (tx, rx) = mpsc::channel::<Message>();
    let wake = tx.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let rescan = Arc::new(AtomicBool::new(false));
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
        watch_tree(&mut watcher, &canonical, &canonical, &stop, &initial_matcher).map(|_| ())
    } else {
        watcher.watch(&canonical, RecursiveMode::Recursive)
    }
    .map_err(|err| format!("Cannot watch project folder: {err}"))?;

    let thread_root = canonical.clone();
    let thread_root_string = root_string.clone();
    let thread_stop = stop.clone();
    let thread_rescan = rescan.clone();
    let thread_matcher = state.ignore_matcher.clone();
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
                if WATCH_EACH_DIR && thread_rescan.swap(false, Ordering::SeqCst) {
                    let matcher = thread_matcher
                        .read()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Err(err) = watch_tree(
                        &mut watcher,
                        &thread_root,
                        &thread_root,
                        &thread_stop,
                        &matcher,
                    ) {
                        eprintln!(
                            "[farledge] cannot rescan watcher for {}: {err}",
                            thread_root.display()
                        );
                    }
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
                        let matcher = thread_matcher
                            .read()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if WATCH_EACH_DIR {
                            for dir in new_directories(&thread_root, &event, &matcher) {
                                match watch_tree(
                                    &mut watcher,
                                    &thread_root,
                                    &dir,
                                    &thread_stop,
                                    &matcher,
                                ) {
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
                            if is_relevant(&thread_root, &path, &matcher) {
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
            rescan,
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
        let watchers = window.state::<WatcherState>();
        let result = unwatch_project_impl(&watchers, &root, window.label());
        stop_unused_followers(&window.state::<CheckpointState>(), &watchers);
        result
    })
    .await
}

#[tauri::command]
pub async fn set_watcher_ignore_patterns(
    window: tauri::WebviewWindow,
    patterns: Vec<String>,
) -> Result<(), String> {
    blocking(move || {
        set_ignore_patterns_impl(&window.state::<WatcherState>(), &patterns);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_matcher_ignores_noisy_directories_but_reports_source_changes() {
        let matcher = IgnoreMatcher::default();
        for path in [
            "node_modules/pkg/index.js",
            "src-tauri/target/debug/app",
            "dist/assets/index.js",
            ".next/static/chunk.js",
            ".turbo/build.log",
            ".pnpm-store/v3/files",
            ".venv/lib/python3.11/site.py",
            "__pycache__/module.cpython-311.pyc",
            "foo.pyc",
            ".git/objects/ab/cdef",
            ".git/logs/HEAD",
            ".DS_Store",
            "cmake-build-debug/a.o",
            "apps/a/.venv/lib/x.py",
            "packages/b/.git/objects/ab/cd",
            "pkg/__pycache__/x.py",
            "build/classes/App.class",
            "DerivedData/Build/x",
            "Pods/Manifest.lock",
            ".build/debug/x",
        ] {
            assert!(
                is_ignored_relative(Path::new(path), &matcher),
                "expected {path} to be ignored"
            );
        }

        for path in [
            "src/App.tsx",
            ".git/HEAD",
            "README.md",
            "bin/cli.sh",
            "vendor/lib.go",
            "logs/archive/a.txt",
        ] {
            assert!(
                !is_ignored_relative(Path::new(path), &matcher),
                "expected {path} not to be ignored"
            );
        }
    }

    #[test]
    fn default_patterns_match_typescript_defaults() {
        let expected: Vec<String> = DEFAULT_IGNORE_PATTERNS
            .iter()
            .map(|pattern| pattern.to_string())
            .collect();
        assert_eq!(
            expected,
            vec![
                ".git/objects",
                ".git/logs",
                ".DS_Store",
                "Thumbs.db",
                ".cache",
                "node_modules",
                "dist",
                ".next",
                ".nuxt",
                ".turbo",
                ".pnpm-store",
                ".vite",
                ".output",
                "coverage",
                "target",
                ".venv",
                "venv",
                "__pycache__",
                ".pytest_cache",
                ".mypy_cache",
                ".ruff_cache",
                "*.pyc",
                "*.egg-info",
                ".gradle",
                "build",
                "out",
                "*.class",
                "DerivedData",
                "Pods",
                ".build",
                "cmake-build-*",
                "*.o",
            ]
        );
    }

    #[test]
    fn custom_patterns_support_paths_globs_and_nesting() {
        let patterns: Vec<String> = ["logs/archive", "*.log", "cache-?", ".git/objects", "dist"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let matcher = IgnoreMatcher::new(&patterns);

        assert!(is_ignored_relative(Path::new("logs/archive/a.txt"), &matcher));
        assert!(is_ignored_relative(
            Path::new("apps/web/logs/archive/a.txt"),
            &matcher
        ));
        assert!(!is_ignored_relative(Path::new("logs/archive-old/a.txt"), &matcher));
        assert!(!is_ignored_relative(Path::new("logs/a.txt"), &matcher));
        assert!(is_ignored_relative(Path::new("debug.log"), &matcher));
        assert!(is_ignored_relative(Path::new("nested/app/debug.log"), &matcher));
        assert!(!is_ignored_relative(Path::new("debug.log.txt"), &matcher));
        assert!(is_ignored_relative(Path::new("cache-1/item"), &matcher));
        assert!(!is_ignored_relative(Path::new("cache-12/item"), &matcher));
        assert!(is_ignored_relative(
            Path::new("packages/b/.git/objects/ab/cd"),
            &matcher
        ));
        assert!(!is_ignored_relative(Path::new("packages/b/.git/HEAD"), &matcher));
        assert!(is_ignored_relative(Path::new("dist/assets/index.js"), &matcher));
    }

    #[test]
    fn pattern_normalization_handles_noise_duplicates_and_case() {
        let patterns = vec![
            "  ./Node_Modules/  ".to_string(),
            "A\\B\\".to_string(),
            "a/b".to_string(),
            "foo//bar".to_string(),
            "/target/".to_string(),
            "   ".to_string(),
            "/".to_string(),
            "*.PYC".to_string(),
        ];
        let matcher = IgnoreMatcher::new(&patterns);

        assert!(is_ignored_relative(Path::new("node_modules/x.js"), &matcher));
        assert!(is_ignored_relative(Path::new("sub/NODE_MODULES/x.js"), &matcher));
        assert!(is_ignored_relative(Path::new("a/b/c.txt"), &matcher));
        assert!(is_ignored_relative(Path::new("sub/A/B/c.txt"), &matcher));
        assert!(is_ignored_relative(Path::new("foo/bar/c.txt"), &matcher));
        assert!(is_ignored_relative(Path::new("target/debug/app"), &matcher));
        assert!(is_ignored_relative(Path::new("src/item.PyC"), &matcher));
        assert!(!is_ignored_relative(Path::new("src/App.tsx"), &matcher));

        assert_eq!(normalize_pattern("  ./Foo//Bar/ "), "foo/bar");
        assert_eq!(normalize_pattern("  \\A\\B\\ "), "a/b");
        assert_eq!(normalize_pattern("/"), "");
        let long = "x".repeat(MAX_IGNORE_PATTERN_LEN + 50);
        assert_eq!(
            normalize_pattern(&long).chars().count(),
            MAX_IGNORE_PATTERN_LEN
        );
    }

    #[test]
    fn temp_files_and_access_events_stay_ignored_with_empty_patterns() {
        let empty = IgnoreMatcher::new(&[]);
        assert!(is_ignored_relative(
            Path::new("src/.farledge-12-1.tmp"),
            &empty
        ));
        assert!(!is_ignored_relative(Path::new(".DS_Store"), &empty));
        assert!(matches!(
            EventKind::Access(notify::event::AccessKind::Any),
            kind if !is_change(&kind)
        ));
        assert!(is_change(&EventKind::Modify(
            notify::event::ModifyKind::Any
        )));
        assert!(is_change(&EventKind::Create(CreateKind::File)));
    }

    #[test]
    fn live_pattern_updates_apply_to_running_watcher() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("logs/archive")).unwrap();
        let state = WatcherState::default();
        set_ignore_patterns_impl(&state, &["logs/archive".to_string()]);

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
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}

        let file = root.join("logs/archive/a.txt");
        std::fs::write(&file, "one").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());

        // Disabling the rule must apply without recreating the watcher.
        set_ignore_patterns_impl(&state, &[]);
        thread::sleep(Duration::from_millis(150));
        std::fs::write(&file, "two").unwrap();
        let paths = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(
            paths.contains(&file.to_string_lossy().into_owned()),
            "{paths:?}"
        );

        // Re-enabling filters new events again.
        set_ignore_patterns_impl(&state, &["logs/archive".to_string()]);
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}
        std::fs::write(&file, "three").unwrap();
        assert!(rx.recv_timeout(Duration::from_millis(500)).is_err());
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

        let matcher = IgnoreMatcher::default();
        let watched =
            watch_tree(&mut watcher, &root, &root, &AtomicBool::new(false), &matcher).unwrap();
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
        let matcher = IgnoreMatcher::default();
        assert!(is_relevant(
            root,
            Path::new("/tmp/farledge-root/src/main.ts"),
            &matcher
        ));
        assert!(!is_relevant(
            root,
            Path::new("/tmp/farledge-root-other/src/main.ts"),
            &matcher
        ));
        assert!(!is_relevant(
            root,
            Path::new("/tmp/elsewhere/file.txt"),
            &matcher
        ));
        assert!(!is_relevant(
            root,
            Path::new("/tmp/farledge-root/node_modules/a.js"),
            &matcher
        ));
    }
}
