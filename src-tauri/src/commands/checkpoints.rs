//! Checkpoints for the webview. Restore plans stay on this side: the webview
//! refers to their steps by number, so what is restored is exactly what was
//! listed, even for names that cannot be shown as text.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use super::fs::{
    canonical_root, mime_for_extension, resolve_existing, MAX_BINARY_BYTES, MAX_TEXT_BYTES,
};
use super::watcher::WatcherState;
use crate::checkpoint::{
    Blocked, Change, CheckpointError, CheckpointService, Control, EntryKind, Follower, Manifest,
    NotProtected, Origin, Outcome, Progress, ProjectSettings, Protection, Recovery, RelPath,
    RestorePlan, Settings, SkipReason, Unprotected,
};
use crate::history::Excluded;

const CHANGED_EVENT: &str = "farledge://checkpoints-changed";
/// The cleanup at startup holds a project's lock only for a moment.
const BUSY_PATIENCE: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct CheckpointState {
    /// Running operations, by the ID the webview chose.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// The list each window shows for each project.
    plans: Mutex<HashMap<(String, PathBuf), ShownPlan>>,
    /// By project and checkpoint. Reading large manifests takes a while, and
    /// they never change.
    summaries: Mutex<HashMap<PathBuf, HashMap<String, Summary>>>,
    /// Projects whose changes are followed, from their first checkpoint until
    /// no window has them open.
    followers: Mutex<HashMap<PathBuf, Arc<Follower>>>,
}

#[derive(Clone)]
struct ShownPlan {
    token: u64,
    plan: RestorePlan,
    /// Files the user was told cannot be saved first.
    cannot_undo: Vec<RelPath>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

pub fn cleanup_window(state: &CheckpointState, label: &str) {
    locked(&state.plans).retain(|(window, _), _| window != label);
}

/// Stop following projects that no window has open any more.
pub fn stop_unused_followers(state: &CheckpointState, watchers: &WatcherState) {
    locked(&state.followers).retain(|root, _| watchers.is_watched(root));
}

/// Returns `None` when every checkpoint needs a full scan.
fn follower(app: &AppHandle, service: &CheckpointService) -> Option<Arc<Follower>> {
    // Otherwise nothing would tell when to stop.
    if !app.state::<WatcherState>().is_watched(service.root()) {
        return None;
    }
    let state = app.state::<CheckpointState>();
    let existing = locked(&state.followers).get(service.root()).cloned();
    if let Some(follower) = existing.filter(|follower| service.can_use(follower)) {
        return Some(follower);
    }
    // Not under the lock: this lists the whole project, and closing a window
    // must not wait for it.
    let started = service.follow().map(Arc::new);
    let mut followers = locked(&state.followers);
    match &started {
        Some(follower) => followers.insert(service.root().to_path_buf(), follower.clone()),
        None => followers.remove(service.root()),
    };
    started
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    code: &'static str,
    message: String,
    paths: Vec<String>,
}

impl Failure {
    pub(super) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            paths: Vec::new(),
        }
    }

    fn outdated() -> Self {
        Self::new("outdated", "This list is out of date")
    }
}

impl From<CheckpointError> for Failure {
    fn from(err: CheckpointError) -> Self {
        let (code, paths) = match &err {
            CheckpointError::Busy => ("busy", &[][..]),
            CheckpointError::Cancelled => ("cancelled", &[][..]),
            CheckpointError::NotFound => ("notFound", &[][..]),
            CheckpointError::RestorePending => ("restorePending", &[][..]),
            CheckpointError::ChangedSincePlan(paths) => ("changed", &paths[..]),
            CheckpointError::CannotUndo(paths) => ("cannotUndo", &paths[..]),
            CheckpointError::NoSpace => ("noSpace", &[][..]),
            CheckpointError::Damaged(_) => ("damaged", &[][..]),
            CheckpointError::Io(_) => ("io", &[][..]),
        };
        Self {
            code,
            message: err.to_string(),
            paths: paths.iter().map(shown).collect(),
        }
    }
}

pub(super) type Reply<T> = Result<T, Failure>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    enabled: bool,
    skip: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    id: String,
    created_ms: i64,
    origin: Origin,
    protected: usize,
    not_protected: usize,
    skipped: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    project: ProjectView,
    /// Newest first.
    checkpoints: Vec<Summary>,
    unreadable: usize,
    used_bytes: u64,
    restore_interrupted: bool,
    has_trash: bool,
}

#[derive(Serialize)]
pub struct NotProtectedView {
    path: String,
    reason: NotProtected,
}

#[derive(Serialize)]
pub struct SkippedView {
    path: String,
    reason: SkipReason,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    path: String,
    change: Change,
    is_directory: bool,
}

#[derive(Serialize)]
pub struct BlockedView {
    path: String,
    reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    /// Refers to this list when restoring.
    token: u64,
    checkpoint: String,
    is_recovery: bool,
    steps: Vec<StepView>,
    blocked: Vec<BlockedView>,
    not_protected: Vec<NotProtectedView>,
    skipped: Vec<SkippedView>,
}

#[derive(Serialize)]
pub struct Problem {
    pub(super) path: String,
    pub(super) message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// The checkpoint made right before.
    pub(super) undo: String,
    pub(super) done: usize,
    pub(super) left_in_place: Vec<Problem>,
    pub(super) changed: Vec<Problem>,
    pub(super) failed: Vec<Problem>,
}

/// One side of a comparison.
#[derive(Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Version {
    /// There is nothing at this path.
    Missing,
    /// It existed, but the checkpoint has no copy of it.
    NotSaved {
        reason: NotProtected,
    },
    /// The same, for a version in the history.
    NotIncluded {
        reason: Excluded,
    },
    Folder,
    Link {
        target: String,
    },
    TooLarge {
        size: u64,
    },
    /// Neither text nor an image.
    Binary {
        size: u64,
    },
    Text {
        size: u64,
        content: String,
    },
    Image {
        size: u64,
        mime: &'static str,
        data_base64: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    pub(super) before: Version,
    pub(super) after: Version,
    /// Both versions are known to have the same contents.
    pub(super) is_same: bool,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryChoice {
    Finish,
    Undo,
}

/// For display only, in the same form as the paths of open tabs.
pub(super) fn shown(path: &RelPath) -> String {
    path.0
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn summary(manifest: &Manifest) -> Summary {
    Summary {
        id: manifest.id.clone(),
        created_ms: manifest.started_ns / 1_000_000,
        origin: manifest.origin,
        protected: manifest.saved_files().count(),
        not_protected: manifest.not_protected().count(),
        skipped: manifest.skipped.len(),
    }
}

/// Newest first, and the number of unreadable ones.
fn summaries(
    state: &CheckpointState,
    service: &CheckpointService,
) -> Result<(Vec<Summary>, usize), CheckpointError> {
    let mut known = locked(&state.summaries)
        .get(service.root())
        .cloned()
        .unwrap_or_default();
    let mut found = Vec::new();
    let mut unreadable = 0;
    for id in service.manifest_ids()?.into_iter().rev() {
        let result = match known.remove(&id) {
            Some(summary) => Ok(summary),
            None => service.load(&id).map(|manifest| summary(&manifest)),
        };
        match result {
            Ok(summary) => found.push(summary),
            // Removed in the meantime.
            Err(CheckpointError::NotFound) => {}
            Err(_) => unreadable += 1,
        }
    }
    let fresh = found.iter().map(|item| (item.id.clone(), item.clone()));
    locked(&state.summaries).insert(service.root().to_path_buf(), fresh.collect());
    Ok((found, unreadable))
}

fn project_view(settings: &ProjectSettings) -> ProjectView {
    ProjectView {
        enabled: settings.enabled,
        skip: settings.skip.iter().map(shown).collect(),
    }
}

fn blocked_reason(blocked: Blocked) -> &'static str {
    match blocked {
        Blocked::NotProtected(reason) => match reason {
            NotProtected::TooLarge => "tooLarge",
            NotProtected::ProjectLimit => "projectLimit",
            NotProtected::NoSpace => "noSpace",
            NotProtected::Unreadable => "wasUnreadable",
            NotProtected::OnlineOnly => "onlineOnly",
            NotProtected::KeptChanging => "keptChanging",
            NotProtected::SpecialFile => "specialFile",
        },
        Blocked::Replaced => "replaced",
        Blocked::Unreadable => "unreadable",
        Blocked::Unsupported => "unsupported",
    }
}

pub(super) fn data_dir(app: &AppHandle) -> Reply<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|err| Failure::new("io", format!("No app data folder: {err}")))
}

fn open(app: &AppHandle, root: &str) -> Reply<CheckpointService> {
    let root = canonical_root(root).map_err(|err| Failure::new("io", err))?;
    let data_dir = data_dir(app)?;
    let limits = Settings::load(&data_dir).limits();
    Ok(CheckpointService::open(&data_dir, &root, limits)?)
}

pub(super) async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Reply<T> + Send + 'static,
) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| Failure::new("io", format!("Background task failed: {err}")))?
}

fn patiently<T>(
    mut task: impl FnMut() -> Result<T, CheckpointError>,
) -> Result<T, CheckpointError> {
    let started = Instant::now();
    loop {
        match task() {
            Err(CheckpointError::Busy) if started.elapsed() < BUSY_PATIENCE => {
                std::thread::sleep(Duration::from_millis(50));
            }
            result => return result,
        }
    }
}

/// Lets other windows update. `root` is `None` when it concerns all projects.
fn announce(window: &WebviewWindow, root: Option<&str>) {
    for (label, _) in window.app_handle().webview_windows() {
        if label != window.label() {
            let _ = window.emit_to(label.as_str(), CHANGED_EVENT, root);
        }
    }
}

/// Registers an operation for as long as it runs.
pub(super) struct Operation {
    app: AppHandle,
    id: String,
}

impl Operation {
    pub(super) fn start(
        app: &AppHandle,
        id: String,
        progress: Channel<Progress>,
    ) -> (Self, Control) {
        let cancelled = Arc::new(AtomicBool::new(false));
        locked(&app.state::<CheckpointState>().running).insert(id.clone(), cancelled.clone());
        let control = Control::new(cancelled, move |step| {
            let _ = progress.send(step);
        });
        let app = app.clone();
        (Self { app, id }, control)
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        locked(&self.app.state::<CheckpointState>().running).remove(&self.id);
    }
}

#[tauri::command]
pub async fn checkpoint_settings(app: AppHandle) -> Reply<Settings> {
    blocking(move || Ok(Settings::load(&data_dir(&app)?))).await
}

#[tauri::command]
pub async fn checkpoint_save_settings(
    window: WebviewWindow,
    settings: Settings,
) -> Reply<Settings> {
    blocking(move || {
        settings
            .save(&data_dir(window.app_handle())?)
            .map_err(CheckpointError::from)?;
        announce(&window, None);
        Ok(settings)
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_overview(app: AppHandle, root: String) -> Reply<Overview> {
    blocking(move || {
        let service = open(&app, &root)?;
        let (checkpoints, unreadable) = summaries(&app.state::<CheckpointState>(), &service)?;
        let restore_interrupted = match service.has_pending_restore() {
            Ok(pending) => pending,
            // Something is running right now, so nothing is interrupted.
            Err(CheckpointError::Busy) => false,
            Err(err) => return Err(err.into()),
        };
        Ok(Overview {
            project: project_view(service.settings()),
            checkpoints,
            unreadable,
            used_bytes: service.used_space(),
            restore_interrupted,
            has_trash: cfg!(target_os = "macos"),
        })
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_set_enabled(
    window: WebviewWindow,
    root: String,
    enabled: bool,
) -> Reply<ProjectView> {
    change_project(window, root, move |_, settings| {
        settings.enabled = enabled;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_skip_folder(
    window: WebviewWindow,
    root: String,
    folder: String,
) -> Reply<ProjectView> {
    change_project(window, root, move |service, settings| {
        let folder = service
            .folder_inside(Path::new(&folder))
            .ok_or_else(|| Failure::new("outside", "Choose a folder inside this project"))?;
        if !settings.skip.contains(&folder) {
            settings.skip.push(folder);
            settings.skip.sort();
        }
        Ok(())
    })
    .await
}

/// `folder` as shown in the settings.
#[tauri::command]
pub async fn checkpoint_unskip_folder(
    window: WebviewWindow,
    root: String,
    folder: String,
) -> Reply<ProjectView> {
    change_project(window, root, move |_, settings| {
        settings.skip.retain(|skipped| shown(skipped) != folder);
        Ok(())
    })
    .await
}

async fn change_project(
    window: WebviewWindow,
    root: String,
    change: impl FnOnce(&CheckpointService, &mut ProjectSettings) -> Reply<()> + Send + 'static,
) -> Reply<ProjectView> {
    blocking(move || {
        let mut service = open(window.app_handle(), &root)?;
        let mut settings = service.settings().clone();
        change(&service, &mut settings)?;
        service.save_settings(settings)?;
        announce(&window, Some(&root));
        Ok(project_view(service.settings()))
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_create(
    window: WebviewWindow,
    root: String,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<Summary> {
    let (_operation, control) = Operation::start(window.app_handle(), operation, progress);
    blocking(move || {
        let app = window.app_handle();
        let service = open(app, &root)?.with_control(control);
        if !Settings::load(&data_dir(app)?).enabled || !service.settings().enabled {
            return Err(Failure::new("disabled", "Checkpoints are turned off"));
        }
        let follower = follower(app, &service);
        let result = patiently(|| service.create_following(&[], follower.as_deref()));
        // The project may have been closed in the meantime.
        stop_unused_followers(
            &app.state::<CheckpointState>(),
            &app.state::<WatcherState>(),
        );
        // Even a cancelled one may have removed old checkpoints for room.
        announce(&window, Some(&root));
        Ok(summary(&result?))
    })
    .await
}

#[tauri::command]
pub fn checkpoint_cancel(state: State<'_, CheckpointState>, operation: String) {
    if let Some(cancelled) = locked(&state.running).get(&operation) {
        cancelled.store(true, Ordering::Relaxed);
    }
}

/// What is different from a checkpoint, and what it does not cover.
#[tauri::command]
pub async fn checkpoint_changes(
    window: WebviewWindow,
    root: String,
    id: String,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<Changes> {
    let (_operation, control) = Operation::start(window.app_handle(), operation, progress);
    blocking(move || {
        let service = open(window.app_handle(), &root)?.with_control(control);
        let plan = service.plan_restore(&id, None)?;
        show(&window, &service, plan)
    })
    .await
}

/// How to finish or undo an interrupted restore.
#[tauri::command]
pub async fn checkpoint_recovery(
    window: WebviewWindow,
    root: String,
    choice: RecoveryChoice,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<Changes> {
    let (_operation, control) = Operation::start(window.app_handle(), operation, progress);
    blocking(move || {
        let service = open(window.app_handle(), &root)?.with_control(control);
        let recovery = match choice {
            RecoveryChoice::Finish => Recovery::Finish,
            RecoveryChoice::Undo => Recovery::Undo,
        };
        let plan = patiently(|| service.plan_recovery(recovery))?;
        show(&window, &service, plan)
    })
    .await
}

/// Remember a plan as the one this window shows.
fn show(window: &WebviewWindow, service: &CheckpointService, plan: RestorePlan) -> Reply<Changes> {
    static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let manifest = service.load(&plan.checkpoint)?;
    let changes = Changes {
        token,
        checkpoint: plan.checkpoint.clone(),
        is_recovery: plan.is_recovery(),
        steps: plan
            .steps
            .iter()
            .map(|step| StepView {
                path: shown(&step.path),
                change: step.change(),
                is_directory: step.is_directory(),
            })
            .collect(),
        blocked: plan
            .blocked
            .iter()
            .map(|(path, reason)| BlockedView {
                path: shown(path),
                reason: blocked_reason(*reason),
            })
            .collect(),
        not_protected: manifest
            .not_protected()
            .map(|(path, reason)| NotProtectedView {
                path: shown(path),
                reason,
            })
            .collect(),
        skipped: manifest
            .skipped
            .iter()
            .map(|skipped| SkippedView {
                path: shown(&skipped.path),
                reason: skipped.reason,
            })
            .collect(),
    };
    locked(&window.state::<CheckpointState>().plans).insert(
        (window.label().to_string(), service.root().to_path_buf()),
        ShownPlan {
            token,
            plan,
            cannot_undo: Vec::new(),
        },
    );
    Ok(changes)
}

/// Carry out the list with this token, or only the steps with these numbers.
/// `overwrite` accepts losing what the previous attempt said it cannot save.
#[tauri::command]
pub async fn checkpoint_restore(
    window: WebviewWindow,
    root: String,
    token: u64,
    steps: Option<Vec<usize>>,
    overwrite: bool,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<RestoreResult> {
    let (_operation, control) = Operation::start(window.app_handle(), operation, progress);
    blocking(move || {
        let service = open(window.app_handle(), &root)?.with_control(control);
        let state = window.state::<CheckpointState>();
        let key = (window.label().to_string(), service.root().to_path_buf());
        let shown_plan = locked(&state.plans)
            .get(&key)
            .filter(|shown| shown.token == token)
            .cloned()
            .ok_or_else(Failure::outdated)?;
        let plan = match steps {
            Some(steps) => shown_plan.plan.only(&steps).ok_or_else(Failure::outdated)?,
            None => shown_plan.plan,
        };
        let unprotected = if overwrite {
            Unprotected::Overwrite(&shown_plan.cannot_undo)
        } else {
            Unprotected::Refuse
        };
        let result = patiently(|| service.restore(&plan, unprotected));
        announce(&window, Some(&root));
        let report = match result {
            Ok(report) => report,
            Err(err) => {
                if let CheckpointError::CannotUndo(paths) = &err {
                    let mut plans = locked(&state.plans);
                    if let Some(shown) = plans.get_mut(&key) {
                        if shown.token == token {
                            shown.cannot_undo = paths.clone();
                        }
                    }
                }
                return Err(err.into());
            }
        };

        let mut result = RestoreResult {
            undo: report.undo,
            done: 0,
            left_in_place: Vec::new(),
            changed: Vec::new(),
            failed: Vec::new(),
        };
        for (path, outcome) in &report.outcomes {
            let problem = |message| Problem {
                path: shown(path),
                message,
            };
            match outcome {
                Outcome::Done => result.done += 1,
                Outcome::LeftInPlace => result.left_in_place.push(problem(None)),
                Outcome::Changed => result.changed.push(problem(None)),
                Outcome::Failed(message) => result.failed.push(problem(Some(message.clone()))),
            }
        }
        Ok(result)
    })
    .await
}

/// The extension decides what is shown, the contents only whether it is text.
pub(super) fn version_of<E>(
    path: &Path,
    size: u64,
    read: impl FnOnce() -> Result<Vec<u8>, E>,
) -> Result<Version, E> {
    let extension = path.extension().map(|ext| ext.to_string_lossy());
    let mime = mime_for_extension(extension.as_deref());
    // SVG is text that can be shown as an image as well.
    let is_image = mime.starts_with("image/") && mime != "image/svg+xml";
    if size
        > if is_image {
            MAX_BINARY_BYTES
        } else {
            MAX_TEXT_BYTES
        }
    {
        return Ok(Version::TooLarge { size });
    }
    let bytes = read()?;
    // The current file may have changed since its size was read.
    let size = bytes.len() as u64;
    if is_image {
        return Ok(Version::Image {
            size,
            mime,
            data_base64: STANDARD.encode(bytes),
        });
    }
    if bytes.contains(&0) {
        return Ok(Version::Binary { size });
    }
    Ok(match String::from_utf8(bytes) {
        Ok(content) => Version::Text { size, content },
        Err(_) => Version::Binary { size },
    })
}

fn compare(
    service: &CheckpointService,
    id: &str,
    path: &str,
) -> Result<Comparison, CheckpointError> {
    let manifest = service.load(id)?;
    let relative = RelPath(path.into());
    if !relative.is_contained() {
        return Err(CheckpointError::NotFound);
    }
    let entry = manifest
        .entries
        .iter()
        .find(|entry| shown(&entry.path) == path);
    let mut saved_hash = None;
    let before = match entry.map(|entry| &entry.kind) {
        None => Version::Missing,
        Some(EntryKind::Directory { .. }) => Version::Folder,
        Some(EntryKind::Symlink { target }) => Version::Link {
            target: shown(target),
        },
        Some(EntryKind::Other { reason }) => Version::NotSaved { reason: *reason },
        Some(EntryKind::File { stamp, protection }) => match protection {
            Protection::NotProtected(reason) => Version::NotSaved { reason: *reason },
            Protection::Saved(saved) => {
                saved_hash = saved.hash.clone();
                version_of(&relative.0, stamp.size, || service.read(stamp, saved))?
            }
        },
    };
    let relative = entry.map_or(&relative, |entry| &entry.path);
    let (after, hash) = current_version(service.root(), &relative.0)?;
    let is_same = match (&before, &after) {
        (Version::Link { target: a }, Version::Link { target: b }) => a == b,
        _ => saved_hash.is_some() && saved_hash == hash,
    };
    Ok(Comparison {
        before,
        after,
        is_same,
    })
}

/// With the content hash of a regular file.
pub(super) fn current_version(
    root: &Path,
    relative: &Path,
) -> Result<(Version, Option<String>), CheckpointError> {
    let path = root.join(relative);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        // The second one means that a parent folder became a file.
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok((Version::Missing, None))
        }
        Err(err) => return Err(err.into()),
    };
    if meta.is_dir() {
        return Ok((Version::Folder, None));
    }
    if meta.file_type().is_symlink() {
        let target = shown(&RelPath(fs::read_link(&path)?));
        return Ok((Version::Link { target }, None));
    }
    if !meta.is_file() {
        return Ok((Version::Binary { size: 0 }, None));
    }
    // A parent folder may have become a link that leads out of the project.
    let path = resolve_existing(root, &path.to_string_lossy())
        .map_err(|err| io::Error::new(io::ErrorKind::PermissionDenied, err))?;
    let mut hash = None;
    let version = version_of(relative, meta.len(), || -> io::Result<_> {
        let mut bytes = Vec::new();
        fs::File::open(&path)?
            .take(MAX_BINARY_BYTES)
            .read_to_end(&mut bytes)?;
        hash = Some(blake3::hash(&bytes).to_hex().to_string());
        Ok(bytes)
    })?;
    Ok((version, hash))
}

/// A file as it was in a checkpoint, and as it is now. `path` is one that was
/// listed by `checkpoint_changes`.
#[tauri::command]
pub async fn checkpoint_compare(
    app: AppHandle,
    root: String,
    id: String,
    path: String,
) -> Reply<Comparison> {
    blocking(move || Ok(compare(&open(&app, &root)?, &id, &path)?)).await
}

/// Open a saved version with its default app. `label` tells it apart from the
/// current file.
#[tauri::command]
pub async fn checkpoint_open_version(
    app: AppHandle,
    root: String,
    id: String,
    path: String,
    label: String,
) -> Reply<()> {
    blocking(move || {
        let service = open(&app, &root)?;
        let manifest = service.load(&id)?;
        let entry = manifest
            .entries
            .iter()
            .find(|entry| shown(&entry.path) == path)
            .ok_or(CheckpointError::NotFound)?;
        let copy = service.copy_for_opening(&id, entry, &label)?;
        app.opener()
            .open_path(copy.to_string_lossy(), None::<&str>)
            .map_err(|err| Failure::new("io", format!("Cannot open file: {err}")))
    })
    .await
}

/// Leave the project as an interrupted restore left it.
#[tauri::command]
pub async fn checkpoint_dismiss_restore(window: WebviewWindow, root: String) -> Reply<()> {
    blocking(move || {
        let service = open(window.app_handle(), &root)?;
        patiently(|| service.dismiss_pending_restore())?;
        announce(&window, Some(&root));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn checkpoint_clear(window: WebviewWindow, root: String) -> Reply<()> {
    blocking(move || {
        let service = open(window.app_handle(), &root)?;
        patiently(|| service.clear())?;
        announce(&window, Some(&root));
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoint::Limits;

    #[test]
    fn lists_summaries_newest_first_and_notices_removed_ones() {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let limits = Limits {
            reserve: 0,
            max_file: 1024,
            ..Limits::default()
        };
        let service = CheckpointService::open(data.path(), project.path(), limits).unwrap();
        let state = CheckpointState::default();
        assert_eq!(summaries(&state, &service).unwrap().0.len(), 0);

        fs::write(project.path().join("small"), vec![1; 100]).unwrap();
        let first = service.create(&[]).unwrap().id;
        fs::write(project.path().join("large"), vec![1; 2000]).unwrap();
        let second = service.create(&[]).unwrap().id;
        for _ in 0..2 {
            let (list, unreadable) = summaries(&state, &service).unwrap();
            let ids: Vec<_> = list.iter().map(|item| item.id.clone()).collect();
            assert_eq!(ids, [second.clone(), first.clone()]);
            assert_eq!((list[0].protected, list[0].not_protected), (1, 1));
            assert_eq!(unreadable, 0);
        }
        assert_eq!(service.used_space(), 100);

        service.clear().unwrap();
        assert_eq!(summaries(&state, &service).unwrap().0.len(), 0);
        assert_eq!(service.used_space(), 0);
    }

    fn text(content: &str) -> Version {
        Version::Text {
            size: content.len() as u64,
            content: content.into(),
        }
    }

    #[test]
    fn compares_a_checkpoint_with_the_current_files() {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let limits = Limits {
            reserve: 0,
            max_file: 1024,
            ..Limits::default()
        };
        let path = |name: &str| project.path().join(name);
        let service = CheckpointService::open(data.path(), project.path(), limits).unwrap();
        fs::create_dir(path("docs")).unwrap();
        fs::write(path("docs/a.md"), "before").unwrap();
        fs::write(path("same"), "same").unwrap();
        fs::write(path("gone"), "gone").unwrap();
        fs::write(path("pic.PNG"), "png").unwrap();
        fs::write(path("data.bin"), [1, 0, 2]).unwrap();
        fs::write(path("large"), vec![b'x'; 2000]).unwrap();
        let id = service.create(&[]).unwrap().id;

        fs::write(path("docs/a.md"), "after").unwrap();
        fs::remove_file(path("gone")).unwrap();
        fs::write(path("new"), "new").unwrap();
        fs::write(path("data.bin"), [0xff, 0xfe]).unwrap();
        let versions = |name: &str| {
            let result = compare(&service, &id, name).unwrap();
            assert_eq!(
                result.is_same,
                name == "same" || name == "pic.PNG",
                "{name}"
            );
            (result.before, result.after)
        };
        assert_eq!(versions("docs/a.md"), (text("before"), text("after")));
        assert_eq!(versions("same"), (text("same"), text("same")));
        assert_eq!(versions("gone"), (text("gone"), Version::Missing));
        assert_eq!(versions("new"), (Version::Missing, text("new")));
        assert_eq!(versions("docs"), (Version::Folder, Version::Folder));
        assert_eq!(
            versions("data.bin"),
            (Version::Binary { size: 3 }, Version::Binary { size: 2 })
        );
        assert!(matches!(
            versions("pic.PNG").0,
            Version::Image {
                mime: "image/png",
                ..
            }
        ));
        assert_eq!(
            versions("large").0,
            Version::NotSaved {
                reason: NotProtected::TooLarge
            }
        );

        for outside in ["../x", "/etc/hosts", ""] {
            assert!(compare(&service, &id, outside).is_err());
        }
    }

    #[test]
    fn never_shows_a_damaged_version() {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let limits = Limits {
            reserve: 0,
            ..Limits::default()
        };
        let service = CheckpointService::open(data.path(), project.path(), limits).unwrap();
        fs::write(project.path().join("a"), "before").unwrap();
        let manifest = service.create(&[]).unwrap();
        let (_, _, saved) = manifest.saved_files().next().unwrap();
        let blob = walk(data.path())
            .into_iter()
            .find(|path| path.ends_with(&saved.blob))
            .unwrap();
        fs::write(blob, "BEFORE").unwrap();
        assert!(matches!(
            compare(&service, &manifest.id, "a"),
            Err(CheckpointError::Damaged(_))
        ));
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .flat_map(|item| {
                let path = item.unwrap().path();
                if path.is_dir() {
                    walk(&path)
                } else {
                    vec![path]
                }
            })
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn does_not_read_through_links_that_leave_the_project() {
        use std::os::unix::fs::symlink;
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let limits = Limits {
            reserve: 0,
            ..Limits::default()
        };
        let service = CheckpointService::open(data.path(), project.path(), limits).unwrap();
        fs::create_dir(project.path().join("docs")).unwrap();
        fs::write(project.path().join("docs/a"), "mine").unwrap();
        let id = service.create(&[]).unwrap().id;
        fs::remove_dir_all(project.path().join("docs")).unwrap();
        fs::write(outside.path().join("a"), "secret").unwrap();
        symlink(outside.path(), project.path().join("docs")).unwrap();
        assert!(compare(&service, &id, "docs/a").is_err());
        assert!(matches!(
            compare(&service, &id, "docs").unwrap().after,
            Version::Link { .. }
        ));
    }
}
