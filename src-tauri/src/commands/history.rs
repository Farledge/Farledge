//! The project history for the webview.

use std::fs;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

// Running operations are cancelled with `checkpoint_cancel` as well.
use super::checkpoints::{blocking, data_dir, shown, Failure, Operation, Reply};
use super::fs::canonical_root;
use crate::checkpoint::Progress;
use crate::history::{
    has_ignore_file, uses_git, Excluded, History, HistoryError, HistorySettings, Keep, NotIncluded,
    Reason, Version,
};

const CHANGED_EVENT: &str = "farledge://history-changed";
/// Enough to look through. The total is always shown.
const MAX_LISTED: usize = 500;

impl From<HistoryError> for Failure {
    fn from(err: HistoryError) -> Self {
        let code = match &err {
            HistoryError::Busy => "busy",
            HistoryError::Cancelled => "cancelled",
            HistoryError::UsesGit => "usesGit",
            HistoryError::NotFound => "notFound",
            HistoryError::NoSpace => "noSpace",
            HistoryError::Damaged(_) => "damaged",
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
pub struct RemoveResult {
    versions: usize,
    bytes: u64,
}

fn open(app: &AppHandle, root: &str) -> Reply<History> {
    let root = canonical_root(root).map_err(|err| Failure::new("io", err))?;
    let data_dir = data_dir(app)?;
    // The default folder. One the user chose would have to exist.
    fs::create_dir_all(&data_dir).map_err(HistoryError::from)?;
    let settings = HistorySettings::load(&data_dir);
    Ok(History::open(&data_dir, &root, settings.max_file)?)
}

/// Lets other windows update. `root` is `None` when it concerns all projects.
fn announce(window: &WebviewWindow, root: Option<&str>) {
    for (label, _) in window.app_handle().webview_windows() {
        if label != window.label() {
            let _ = window.emit_to(label.as_str(), CHANGED_EVENT, root);
        }
    }
}

#[tauri::command]
pub async fn history_settings(app: AppHandle) -> Reply<HistorySettings> {
    blocking(move || Ok(HistorySettings::load(&data_dir(&app)?))).await
}

#[tauri::command]
pub async fn history_save_settings(
    window: WebviewWindow,
    settings: HistorySettings,
) -> Reply<HistorySettings> {
    blocking(move || {
        let data_dir = data_dir(window.app_handle())?;
        let saved = settings.save(&data_dir).map_err(HistoryError::from)?;
        announce(&window, None);
        Ok(saved)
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

        let id = fs::read_dir(data.path().join("history")).unwrap().next();
        let objects = id.unwrap().unwrap().path().join("repo/objects");
        fs::rename(&objects, objects.with_file_name("gone")).unwrap();
        let view = overview(&history);
        assert!(view.is_on && view.problem.is_some());
        history.delete().unwrap();
        assert!(overview(&history).problem.is_none());
    }
}
