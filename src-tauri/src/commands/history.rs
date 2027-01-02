//! The project history for the webview.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

// Running operations are cancelled with `checkpoint_cancel` as well.
use super::checkpoints::{
    blocking, current_version, data_dir, shown, version_of, Comparison, Failure, Operation,
    Problem, RecoveryChoice, Reply, RestoreResult, Version as FileVersion,
};
use super::fs::canonical_root;
use super::watcher::WatcherState;
use crate::checkpoint::{Change, Progress, RelPath};
use crate::history::{
    has_ignore_file, uses_git, Blocked, Candidate, Content, DataFolder, Excluded, History,
    HistoryError, Keep, NotIncluded, Outcome, Plan, Reason, Recovery, Switch, Version, Warning,
};

const CHANGED_EVENT: &str = "farledge://history-changed";
/// Enough to look through. The total is always shown.
const MAX_LISTED: usize = 500;

/// The list each window shows for each project. Plans stay on this side, so
/// what is put back is exactly what was listed.
#[derive(Default)]
pub struct HistoryState {
    plans: Mutex<HashMap<(String, PathBuf), (u64, Plan)>>,
}

impl HistoryState {
    fn plans(&self) -> MutexGuard<'_, HashMap<(String, PathBuf), (u64, Plan)>> {
        self.plans.lock().unwrap_or_else(|err| err.into_inner())
    }
}

pub fn cleanup_window(state: &HistoryState, label: &str) {
    state.plans().retain(|(window, _), _| window != label);
}

impl From<HistoryError> for Failure {
    fn from(err: HistoryError) -> Self {
        let code = match &err {
            HistoryError::Busy => "busy",
            HistoryError::Cancelled => "cancelled",
            HistoryError::UsesGit => "usesGit",
            HistoryError::NotFound => "notFound",
            HistoryError::NoSpace => "noSpace",
            HistoryError::Damaged(_) => "damaged",
            HistoryError::DataFolderMissing(_) => "dataFolderMissing",
            HistoryError::UnsuitableFolder(_) => "unsuitable",
            HistoryError::RestorePending => "restorePending",
            HistoryError::Changed(_) => "changed",
            HistoryError::CannotSave(_) => "cannotUndo",
            HistoryError::Io(_) => "io",
        };
        Self::new(code, err.to_string())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionView {
    id: String,
    saved_ms: i64,
    reason: Reason,
    name: String,
}

impl From<Version> for VersionView {
    fn from(version: Version) -> Self {
        Self {
            id: version.id,
            saved_ms: version.saved_ms,
            reason: version.reason,
            name: version.name,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotIncludedView {
    path: String,
    reason: Excluded,
    is_folder: bool,
    size: Option<u64>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Count {
    reason: Excluded,
    count: usize,
}

#[derive(Serialize)]
pub struct NotIncludedList {
    total: usize,
    /// In the order of `items`.
    counts: Vec<Count>,
    /// The ones the user least expects first, and not all if there are many.
    items: Vec<NotIncludedView>,
}

impl From<Vec<NotIncluded>> for NotIncludedList {
    fn from(mut list: Vec<NotIncluded>) -> Self {
        // Stable, so paths stay sorted.
        list.sort_by_key(|item| rank(item.reason));
        let mut counts: Vec<Count> = Vec::new();
        for item in &list {
            match counts.last_mut() {
                Some(last) if last.reason == item.reason => last.count += 1,
                _ => counts.push(Count {
                    reason: item.reason,
                    count: 1,
                }),
            }
        }
        Self {
            total: list.len(),
            counts,
            items: list
                .iter()
                .take(MAX_LISTED)
                .map(|item| NotIncludedView {
                    path: shown(&item.path),
                    reason: item.reason,
                    is_folder: item.is_folder,
                    size: item.size,
                })
                .collect(),
        }
    }
}

fn rank(reason: Excluded) -> u8 {
    match reason {
        Excluded::Unreadable => 0,
        Excluded::KeptChanging => 1,
        Excluded::TooLarge => 2,
        Excluded::OnlineOnly => 3,
        Excluded::UsesGit => 4,
        Excluded::SpecialFile => 5,
        Excluded::OwnData => 6,
        // Chosen on purpose.
        Excluded::Ignored => 7,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryOverview {
    is_on: bool,
    /// Then no versions are saved, even if it is on.
    uses_git: bool,
    has_ignore_file: bool,
    /// Newest first.
    versions: Vec<VersionView>,
    used_bytes: u64,
    /// For the latest version.
    not_included: Option<NotIncludedList>,
    /// Why the versions cannot be read.
    problem: Option<String>,
    /// Farledge stopped while putting files back.
    restore_interrupted: bool,
    has_trash: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    version: VersionView,
    is_new: bool,
    /// As of now, also when no version was needed.
    not_included: NotIncludedList,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    path: String,
    change: Change,
    /// Always false: the history has no folders.
    is_directory: bool,
    changed_later: bool,
}

#[derive(Serialize)]
pub struct BlockedView {
    path: String,
    reason: BlockedReason,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum BlockedReason {
    NotIncluded(Excluded),
    Other(&'static str),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionChangesView {
    previous: Option<String>,
    steps: Vec<StepView>,
    blocked: Vec<BlockedView>,
    file_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanView {
    /// Refers to this list when carrying it out.
    token: u64,
    /// Where the files are taken from.
    version: String,
    is_recovery: bool,
    steps: Vec<StepView>,
    blocked: Vec<BlockedView>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PlanTarget {
    /// Everything as it was in a version.
    Return {
        id: String,
    },
    /// Without what a version changed.
    Undo {
        id: String,
    },
    Recovery {
        choice: RecoveryChoice,
    },
}

#[derive(Serialize)]
pub struct RemoveResult {
    versions: usize,
    bytes: u64,
}

fn data_folder(app: &AppHandle) -> Reply<DataFolder> {
    Ok(DataFolder::new(&data_dir(app)?))
}

fn open(app: &AppHandle, root: &str) -> Reply<History> {
    let root = canonical_root(root).map_err(|err| Failure::new("io", err))?;
    let folder = data_folder(app)?;
    let settings = folder.settings()?;
    let current = folder.current()?;
    let history = History::open(&current, &root, settings.max_file)?;
    Ok(history.while_in_use(move || folder.current().is_ok_and(|now| now == current)))
}

/// Lets other windows update. `root` is `None` when it concerns all projects.
fn announce(window: &WebviewWindow, root: Option<&str>) {
    for (label, _) in window.app_handle().webview_windows() {
        if label != window.label() {
            let _ = window.emit_to(label.as_str(), CHANGED_EVENT, root);
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    max_file: u64,
}

#[tauri::command]
pub async fn history_settings(app: AppHandle) -> Reply<SettingsView> {
    blocking(move || {
        let max_file = data_folder(&app)?.settings()?.max_file;
        Ok(SettingsView { max_file })
    })
    .await
}

#[tauri::command]
pub async fn history_save_settings(
    window: WebviewWindow,
    settings: SettingsView,
) -> Reply<SettingsView> {
    blocking(move || {
        let folder = data_folder(window.app_handle())?;
        let max_file = folder.set_max_file(settings.max_file)?.max_file;
        announce(&window, None);
        Ok(SettingsView { max_file })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderView {
    path: String,
    is_default: bool,
    /// Its drive may not be connected.
    is_missing: bool,
    /// A folder used before, which could not be deleted yet.
    leftover: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateView {
    path: String,
    has_data: bool,
    warning: Option<Warning>,
}

fn display(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    // Windows adds this to canonical paths.
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

#[tauri::command]
pub async fn history_data_folder(app: AppHandle) -> Reply<DataFolderView> {
    blocking(move || {
        let folder = data_folder(&app)?;
        let (path, is_default) = folder.location()?;
        let is_missing = match folder.current() {
            Ok(_) => false,
            Err(HistoryError::DataFolderMissing(_)) => true,
            Err(err) => return Err(err.into()),
        };
        Ok(DataFolderView {
            path: display(&path),
            is_default,
            is_missing,
            leftover: folder.clean_up().map(|path| display(&path)),
        })
    })
    .await
}

fn candidate(app: &AppHandle, path: Option<&str>) -> Reply<Candidate> {
    let projects = app.state::<WatcherState>().roots();
    let path = path.map(PathBuf::from);
    Ok(data_folder(app)?.check(path.as_deref(), &projects)?)
}

/// Look at a folder before changing to it. `None` is the default one.
#[tauri::command]
pub async fn history_check_folder(app: AppHandle, path: Option<String>) -> Reply<CandidateView> {
    blocking(move || {
        let found = candidate(&app, path.as_deref())?;
        Ok(CandidateView {
            path: display(&found.path),
            has_data: found.has_data,
            warning: found.warning,
        })
    })
    .await
}

/// `path` is the one that was checked.
#[tauri::command]
pub async fn history_change_folder(
    window: WebviewWindow,
    path: Option<String>,
    how: Switch,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<()> {
    blocking(move || {
        let app = window.app_handle();
        let (_operation, control) = Operation::start(app, operation, progress);
        let to = candidate(app, path.as_deref())?;
        let result = data_folder(app)?.switch(&to, how, &control);
        announce(&window, None);
        result?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn history_overview(app: AppHandle, root: String) -> Reply<HistoryOverview> {
    blocking(move || Ok(overview(&open(&app, &root)?))).await
}

fn overview(history: &History) -> HistoryOverview {
    let read = || -> Result<_, HistoryError> {
        let versions = history.versions()?;
        let not_included = match versions.first() {
            Some(latest) => Some(history.not_included(&latest.id)?.into()),
            None => None,
        };
        Ok((versions, not_included))
    };
    // Deleting it must stay possible if it is damaged.
    let (versions, not_included, problem) = match read() {
        Ok((versions, not_included)) => (versions, not_included, None),
        Err(err) => (Vec::new(), None, Some(err.to_string())),
    };
    HistoryOverview {
        is_on: history.is_on(),
        uses_git: uses_git(history.root()),
        has_ignore_file: has_ignore_file(history.root()),
        versions: versions.into_iter().map(VersionView::from).collect(),
        used_bytes: history.used_space(),
        not_included,
        problem,
        restore_interrupted: history.has_pending_restore(),
        has_trash: cfg!(target_os = "macos"),
    }
}

#[tauri::command]
pub async fn history_set_on(window: WebviewWindow, root: String, on: bool) -> Reply<()> {
    blocking(move || {
        let history = open(window.app_handle(), &root)?;
        if on {
            history.turn_on()?;
        } else {
            history.turn_off()?;
        }
        announce(&window, Some(&root));
        Ok(())
    })
    .await
}

/// What would not be included if the history was turned on.
#[tauri::command]
pub async fn history_preview(
    app: AppHandle,
    root: String,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<NotIncludedList> {
    blocking(move || {
        let (_operation, control) = Operation::start(&app, operation, progress);
        Ok(open(&app, &root)?.with_control(control).preview()?.into())
    })
    .await
}

#[tauri::command]
pub async fn history_save(
    window: WebviewWindow,
    root: String,
    name: String,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<SaveResult> {
    blocking(move || {
        let app = window.app_handle();
        let (_operation, control) = Operation::start(app, operation, progress);
        let history = open(app, &root)?.with_control(control);
        if !history.is_on() {
            return Err(Failure::new("off", "History is off for this project"));
        }
        let saved = history.save(Reason::Manual, &name)?;
        if saved.is_new {
            announce(&window, Some(&root));
        }
        Ok(SaveResult {
            version: saved.version.into(),
            is_new: saved.is_new,
            not_included: saved.not_included.into(),
        })
    })
    .await
}

/// Remove versions from before `since_ms`, or all but the latest one.
#[tauri::command]
pub async fn history_remove(
    window: WebviewWindow,
    root: String,
    since_ms: Option<i64>,
) -> Reply<RemoveResult> {
    blocking(move || {
        let history = open(window.app_handle(), &root)?;
        let keep = since_ms.map_or(Keep::Latest, Keep::Since);
        let removed = history.remove(keep, &[])?;
        announce(&window, Some(&root));
        Ok(RemoveResult {
            versions: removed.versions,
            bytes: removed.bytes,
        })
    })
    .await
}

#[tauri::command]
pub async fn history_delete(window: WebviewWindow, root: String) -> Reply<()> {
    blocking(move || {
        open(window.app_handle(), &root)?.delete()?;
        announce(&window, Some(&root));
        Ok(())
    })
    .await
}

/// What a version changed.
#[tauri::command]
pub async fn history_version(
    app: AppHandle,
    root: String,
    id: String,
) -> Reply<VersionChangesView> {
    blocking(move || {
        let found = open(&app, &root)?.changes(&id)?;
        Ok(VersionChangesView {
            previous: found.previous,
            steps: found
                .changes
                .iter()
                .map(|item| StepView {
                    path: shown(&item.path),
                    change: item.change,
                    is_directory: false,
                    changed_later: false,
                })
                .collect(),
            blocked: found
                .not_included
                .iter()
                .map(|(path, reason)| BlockedView {
                    path: shown(path),
                    reason: BlockedReason::NotIncluded(*reason),
                })
                .collect(),
            file_count: found.file_count,
        })
    })
    .await
}

/// List what would be put back. Nothing is changed.
#[tauri::command]
pub async fn history_plan(
    window: WebviewWindow,
    root: String,
    target: PlanTarget,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<PlanView> {
    static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
    blocking(move || {
        let app = window.app_handle();
        let (_operation, control) = Operation::start(app, operation, progress);
        let history = open(app, &root)?.with_control(control);
        let plan = match target {
            PlanTarget::Return { id } => history.plan_return(&id)?,
            PlanTarget::Undo { id } => history.plan_undo(&id)?,
            PlanTarget::Recovery { choice } => history.plan_recovery(match choice {
                RecoveryChoice::Finish => Recovery::Finish,
                RecoveryChoice::Undo => Recovery::Undo,
            })?,
        };
        let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
        let view = PlanView {
            token,
            version: plan.version.clone(),
            is_recovery: plan.is_recovery,
            steps: plan
                .steps
                .iter()
                .map(|step| StepView {
                    path: shown(&step.path),
                    change: step.change(),
                    is_directory: false,
                    changed_later: step.changed_later,
                })
                .collect(),
            blocked: plan
                .blocked
                .iter()
                .map(|(path, reason)| BlockedView {
                    path: shown(path),
                    reason: match reason {
                        Blocked::NotIncluded(reason) => BlockedReason::NotIncluded(*reason),
                        Blocked::Replaced => BlockedReason::Other("replaced"),
                        Blocked::Unreadable => BlockedReason::Other("unreadable"),
                        Blocked::Unsupported => BlockedReason::Other("unsupported"),
                    },
                })
                .collect(),
        };
        let key = (window.label().to_string(), history.root().to_path_buf());
        let state = window.state::<HistoryState>();
        state.plans().insert(key, (token, plan));
        Ok(view)
    })
    .await
}

/// Carry out the list with this token, or only the steps with these numbers.
#[tauri::command]
pub async fn history_restore(
    window: WebviewWindow,
    root: String,
    token: u64,
    steps: Option<Vec<usize>>,
    operation: String,
    progress: Channel<Progress>,
) -> Reply<RestoreResult> {
    blocking(move || {
        let app = window.app_handle();
        let (_operation, control) = Operation::start(app, operation, progress);
        let history = open(app, &root)?.with_control(control);
        let key = (window.label().to_string(), history.root().to_path_buf());
        let plan = window
            .state::<HistoryState>()
            .plans()
            .get(&key)
            .filter(|(shown, _)| *shown == token)
            .map(|(_, plan)| plan.clone())
            .and_then(|plan| match &steps {
                Some(steps) => plan.only(steps),
                None => Some(plan),
            })
            .ok_or_else(|| Failure::new("outdated", "This list is out of date"))?;
        let report = history.restore(&plan);
        announce(&window, Some(&root));
        let report = report?;
        let mut result = RestoreResult {
            undo: report.undo,
            done: 0,
            left_in_place: Vec::new(),
            changed: Vec::new(),
            failed: Vec::new(),
        };
        for (path, outcome) in report.outcomes {
            let problem = |message| Problem {
                path: shown(&path),
                message,
            };
            match outcome {
                Outcome::Done => result.done += 1,
                Outcome::LeftInPlace => result.left_in_place.push(problem(None)),
                Outcome::Changed => result.changed.push(problem(None)),
                Outcome::Failed(message) => result.failed.push(problem(Some(message))),
            }
        }
        Ok(result)
    })
    .await
}

/// Leave the project as an interrupted restore left it.
#[tauri::command]
pub async fn history_dismiss_restore(window: WebviewWindow, root: String) -> Reply<()> {
    blocking(move || {
        open(window.app_handle(), &root)?.dismiss_pending_restore()?;
        announce(&window, Some(&root));
        Ok(())
    })
    .await
}

/// A listed file in two versions. Without `after`, the second one is the
/// current file.
#[tauri::command]
pub async fn history_compare(
    app: AppHandle,
    root: String,
    before: String,
    after: Option<String>,
    path: String,
) -> Reply<Comparison> {
    blocking(move || compare(&open(&app, &root)?, &before, after.as_deref(), &path)).await
}

fn compare(history: &History, before: &str, after: Option<&str>, path: &str) -> Reply<Comparison> {
    let (then, then_blob, found) = saved_version(history, before, path)?;
    let (now, is_same) = match after {
        Some(after) => {
            let (now, now_blob, _) = saved_version(history, after, path)?;
            (now, then_blob.is_some() && then_blob == now_blob)
        }
        None => {
            let (now, _) = current_version(history.root(), &found.0)?;
            (now, history.is_current(before, &found)?)
        }
    };
    Ok(Comparison {
        before: then,
        after: now,
        is_same,
    })
}

/// A file in a version, with the ID of its contents and its exact path.
fn saved_version(
    history: &History,
    version: &str,
    path: &str,
) -> Reply<(FileVersion, Option<String>, RelPath)> {
    let relative = RelPath(path.into());
    if !relative.is_contained() {
        return Err(HistoryError::NotFound.into());
    }
    let files = history.files(version)?;
    let Some(file) = files.into_iter().find(|file| shown(&file.path) == path) else {
        let left_out = history.not_included(version)?;
        let left_out = left_out
            .iter()
            .find(|item| relative.0.starts_with(&item.path.0));
        let view = left_out.map_or(FileVersion::Missing, |item| FileVersion::NotIncluded {
            reason: item.reason,
        });
        return Ok((view, None, relative));
    };
    let view = match file.content {
        Content::Link => FileVersion::Link {
            target: String::from_utf8_lossy(&history.read(version, &file.path)?).into_owned(),
        },
        Content::File { .. } => version_of(&file.path.0, history.size(&file)?, || {
            history.read(version, &file.path)
        })?,
    };
    Ok((view, Some(file.blob), file.path))
}

/// Open a file from a version with its default app. `label` tells it apart
/// from the current one.
#[tauri::command]
pub async fn history_open_version(
    app: AppHandle,
    root: String,
    id: String,
    path: String,
    label: String,
) -> Reply<()> {
    blocking(move || {
        let history = open(&app, &root)?;
        let files = history.files(&id)?;
        let file = files
            .iter()
            .find(|file| shown(&file.path) == path && file.content != Content::Link)
            .ok_or(HistoryError::NotFound)?;
        let copy = history.copy_for_opening(&id, &file.path, &label)?;
        app.opener()
            .open_path(copy.to_string_lossy(), None::<&str>)
            .map_err(|err| Failure::new("io", format!("Cannot open file: {err}")))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoint::RelPath;

    #[test]
    fn unexpected_reasons_come_first_and_long_lists_are_cut() {
        let item = |name: String, reason| NotIncluded {
            path: RelPath(name.into()),
            reason,
            is_folder: false,
            size: None,
            modified_ns: None,
        };
        let mut list: Vec<_> = (0..600)
            .map(|number| item(format!("{number}.log"), Excluded::Ignored))
            .collect();
        list.push(item("z.mp4".into(), Excluded::TooLarge));
        let view = NotIncludedList::from(list);
        assert_eq!((view.total, view.items.len()), (601, MAX_LISTED));
        assert_eq!(view.items[0].path, "z.mp4");
        let counts: Vec<_> = view.counts.iter().map(|c| (c.reason, c.count)).collect();
        assert_eq!(counts, [(Excluded::TooLarge, 1), (Excluded::Ignored, 600)]);
    }

    #[test]
    fn overview_works_for_new_and_damaged_histories() {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let history = History::open(data.path(), project.path(), 1000).unwrap();
        let view = overview(&history);
        assert!(!view.is_on && !view.uses_git && view.not_included.is_none());
        history.turn_on().unwrap();
        history.save(Reason::Manual, "First").unwrap();
        let view = overview(&history);
        assert!(view.is_on && view.has_ignore_file && view.problem.is_none());
        assert_eq!(view.versions[0].name, "First");

        let histories = fs::read_dir(data.path().join("history")).unwrap();
        let objects = histories
            .map(|item| item.unwrap().path().join("repo/objects"))
            .find(|path| path.exists())
            .unwrap();
        fs::rename(&objects, objects.with_file_name("gone")).unwrap();
        let view = overview(&history);
        assert!(view.is_on && view.problem.is_some());
        history.delete().unwrap();
        assert!(overview(&history).problem.is_none());
    }

    #[test]
    fn compares_versions_with_each_other_and_with_now() {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| fs::write(project.path().join(path), text).unwrap();
        let history = History::open(data.path(), project.path(), 10).unwrap();
        write("a.txt", "1");
        write("large.txt", "larger than the limit");
        let first = history.save(Reason::Manual, "").unwrap().version.id;
        write("a.txt", "2");
        let second = history.save(Reason::Manual, "").unwrap().version.id;
        write("a.txt", "1");

        let text = |content: &str| FileVersion::Text {
            size: content.len() as u64,
            content: content.into(),
        };
        let found = compare(&history, &first, Some(&second), "a.txt").unwrap();
        assert!(found.before == text("1") && found.after == text("2") && !found.is_same);
        let found = compare(&history, &first, None, "a.txt").unwrap();
        assert!(found.after == text("1") && found.is_same);
        let found = compare(&history, &first, None, "large.txt").unwrap();
        let reason = Excluded::TooLarge;
        assert_eq!(found.before, FileVersion::NotIncluded { reason });
        let found = compare(&history, &first, None, "gone.txt").unwrap();
        assert!(found.before == FileVersion::Missing && found.after == FileVersion::Missing);
        assert!(compare(&history, &first, None, "../a.txt").is_err());
    }
}
