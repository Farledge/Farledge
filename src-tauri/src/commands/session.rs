//! Multi-window session & saved-workspace persistence.
//!
//! Every window (main and `win-*`) persists its open projects and active root
//! in `<app_data_dir>/session.json`, alongside the auto-tracked multi-project
//! workspaces. Writes go through a temp file + rename so a crash mid-write
//! cannot corrupt the store.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use super::system::{create_app_window, percent_encode};

const SESSION_VERSION: u32 = 1;
const SESSION_FILE_NAME: &str = "session.json";
const MAX_UNPINNED_WORKSPACES: usize = 12;
pub const WORKSPACES_CHANGED_EVENT: &str = "farledge://workspaces-changed";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSession {
    #[serde(default)]
    pub roots: Vec<String>,
    #[serde(default)]
    pub active_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expanded_roots: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWorkspace {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub roots: Vec<String>,
    #[serde(default)]
    pub active_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expanded_roots: Option<Vec<String>>,
    #[serde(default)]
    pub last_opened_at: u64,
    #[serde(default)]
    pub pinned: bool,
}

fn default_session_version() -> u32 {
    SESSION_VERSION
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStore {
    #[serde(default = "default_session_version")]
    pub version: u32,
    #[serde(default)]
    pub windows: BTreeMap<String, WindowSession>,
    #[serde(default)]
    pub workspaces: Vec<SavedWorkspace>,
}

impl Default for SessionStore {
    fn default() -> Self {
        Self {
            version: SESSION_VERSION,
            windows: BTreeMap::new(),
            workspaces: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResult {
    #[serde(default)]
    pub session: Option<WindowSession>,
    #[serde(default)]
    pub needs_legacy_migration: bool,
}

// ---- pure helpers ---------------------------------------------------------

fn dedup_non_empty(roots: &[String], mut keep: impl FnMut(&str) -> bool) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut normalized = Vec::new();
    for root in roots {
        if root.is_empty() || !seen.insert(root.as_str()) {
            continue;
        }
        if keep(root.as_str()) {
            normalized.push(root.clone());
        }
    }
    normalized
}

fn normalize_roots(roots: &[String]) -> Vec<String> {
    dedup_non_empty(roots, |_| true)
}

fn normalize_active_root(roots: &[String], active_root: Option<&str>) -> Option<String> {
    active_root
        .filter(|value| !value.is_empty())
        .filter(|value| roots.iter().any(|root| root.as_str() == *value))
        .map(ToOwned::to_owned)
        .or_else(|| roots.first().cloned())
}

fn normalize_expanded_roots(
    roots: &[String],
    expanded_roots: Option<&[String]>,
) -> Option<Vec<String>> {
    let list = expanded_roots?;
    Some(dedup_non_empty(list, |root| {
        roots.iter().any(|candidate| candidate.as_str() == root)
    }))
}

fn normalize_workspace_id(workspace_id: Option<&str>) -> Option<String> {
    workspace_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn root_display_name(root: &str) -> String {
    let trimmed = root.trim_end_matches(|value| value == '/' || value == '\\');
    if trimmed.is_empty() {
        return root.to_string();
    }
    let base = trimmed
        .rsplit(|value| value == '/' || value == '\\')
        .next()
        .unwrap_or(trimmed);
    if base.is_empty() {
        root.to_string()
    } else {
        base.to_string()
    }
}

/// Deterministic key for a set of project roots: order-independent and
/// deduplicated so `[A, B]` and `[B, A]` resolve to the same workspace.
pub fn workspace_signature(roots: &[String]) -> String {
    let mut sorted: Vec<&str> = roots
        .iter()
        .map(String::as_str)
        .filter(|root| !root.is_empty())
        .collect();
    sorted.sort_unstable();
    sorted.dedup();
    sorted.join("\0")
}

pub fn default_workspace_name(roots: &[String]) -> String {
    let names: Vec<String> = roots
        .iter()
        .filter(|root| !root.is_empty())
        .map(|root| root_display_name(root))
        .collect();
    match names.len() {
        0 => "Workspace".to_string(),
        1 => names[0].clone(),
        2 => format!("{} + {}", names[0], names[1]),
        count => format!("{} + {} + {}", names[0], names[1], count - 2),
    }
}

fn stable_workspace_id(signature: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in signature.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("ws-{hash:016x}")
}

fn sort_and_prune_workspaces(workspaces: &mut Vec<SavedWorkspace>) {
    workspaces.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.last_opened_at.cmp(&a.last_opened_at))
    });
    let mut unpinned = 0usize;
    workspaces.retain(|workspace| {
        if workspace.pinned {
            true
        } else if unpinned < MAX_UNPINNED_WORKSPACES {
            unpinned += 1;
            true
        } else {
            false
        }
    });
}

fn apply_window_to_workspace(
    existing: &mut SavedWorkspace,
    roots: Vec<String>,
    active_root: Option<String>,
    expanded_roots: Option<Vec<String>>,
    now_ms: u64,
) {
    existing.roots = roots;
    existing.active_root = active_root;
    if expanded_roots.is_some() {
        existing.expanded_roots = expanded_roots;
    }
    existing.last_opened_at = now_ms;
}

fn prune_stale_workspace_ids(
    windows: &mut BTreeMap<String, WindowSession>,
    workspaces: &[SavedWorkspace],
) {
    for session in windows.values_mut() {
        if let Some(id) = session.workspace_id.as_deref() {
            if !workspaces.iter().any(|workspace| workspace.id == id) {
                session.workspace_id = None;
            }
        }
    }
}

/// Sync a window's multi-project state into saved workspaces.
///
/// When `workspace_id` refers to an existing **pinned** workspace, updates that
/// workspace in place so adding/removing folders never silently strands them in
/// an unpinned auto-named duplicate. Overlapping unpinned duplicates are pruned
/// (while other pinned workspaces are left untouched).
pub fn sync_workspace_from_window(
    workspaces: &mut Vec<SavedWorkspace>,
    roots: &[String],
    active_root: Option<&str>,
    expanded_roots: Option<&[String]>,
    workspace_id: Option<&str>,
    now_ms: u64,
) -> bool {
    let normalized = normalize_roots(roots);
    if normalized.len() < 2 {
        return false;
    }
    let signature = workspace_signature(&normalized);
    let active_root = normalize_active_root(&normalized, active_root);
    let expanded_roots = normalize_expanded_roots(&normalized, expanded_roots);
    let workspace_id = normalize_workspace_id(workspace_id);
    let before = workspaces.clone();

    if let Some(target_id) = workspace_id
        .as_deref()
        .filter(|id| workspaces.iter().any(|workspace| workspace.id == *id && workspace.pinned))
    {
        if let Some(existing) = workspaces.iter_mut().find(|workspace| workspace.id == target_id) {
            apply_window_to_workspace(existing, normalized, active_root, expanded_roots, now_ms);
        }
        // Remove any other unpinned entry that now duplicates the updated
        // pinned workspace's root set.
        workspaces.retain(|workspace| {
            workspace.id == target_id
                || workspace.pinned
                || workspace_signature(&workspace.roots) != signature
        });
    } else if let Some(existing) = workspaces
        .iter_mut()
        .find(|workspace| workspace_signature(&workspace.roots) == signature)
    {
        apply_window_to_workspace(existing, normalized, active_root, expanded_roots, now_ms);
    } else {
        let id = stable_workspace_id(&signature);
        let name = default_workspace_name(&normalized);
        workspaces.push(SavedWorkspace {
            id,
            name,
            roots: normalized,
            active_root,
            expanded_roots,
            last_opened_at: now_ms,
            pinned: false,
        });
    }

    sort_and_prune_workspaces(workspaces);
    *workspaces != before
}

pub fn rename_workspace(
    workspaces: &mut Vec<SavedWorkspace>,
    id: &str,
    name: &str,
) -> Result<bool, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Workspace name cannot be empty".to_string());
    }
    let Some(workspace) = workspaces.iter_mut().find(|workspace| workspace.id == id) else {
        return Ok(false);
    };
    workspace.name = trimmed.to_string();
    workspace.pinned = true;
    sort_and_prune_workspaces(workspaces);
    Ok(true)
}

pub fn remove_workspace(workspaces: &mut Vec<SavedWorkspace>, id: &str) -> bool {
    let before = workspaces.len();
    workspaces.retain(|workspace| workspace.id != id);
    workspaces.len() != before
}

fn normalize_window_session(session: WindowSession) -> Option<WindowSession> {
    let roots = normalize_roots(&session.roots);
    if roots.is_empty() {
        return None;
    }
    let active_root = normalize_active_root(&roots, session.active_root.as_deref());
    let expanded_roots = normalize_expanded_roots(&roots, session.expanded_roots.as_deref());
    let workspace_id = normalize_workspace_id(session.workspace_id.as_deref());
    Some(WindowSession {
        roots,
        active_root,
        expanded_roots,
        workspace_id,
    })
}

/// Split the saved window sessions into the one that becomes `main` and the
/// extras to respawn as `win-*`. Stale labels are cleared; each live window
/// re-registers its actual label as it restores.
pub fn plan_restore(
    store: &mut SessionStore,
) -> (Option<WindowSession>, Vec<(String, WindowSession)>) {
    let windows = std::mem::take(&mut store.windows);
    let mut entries: Vec<(String, WindowSession)> = windows.into_iter().collect();
    let mut main_session: Option<WindowSession> = None;
    let mut extras: Vec<(String, WindowSession)> = Vec::new();

    if let Some(index) = entries.iter().position(|(label, _)| label == "main") {
        let (_, session) = entries.remove(index);
        main_session = normalize_window_session(session);
    }

    for (label, session) in entries {
        let Some(session) = normalize_window_session(session) else {
            continue;
        };
        if main_session.is_none() {
            main_session = Some(session);
        } else {
            extras.push((label, session));
        }
    }

    (main_session, extras)
}

fn window_title_for_session(session: &WindowSession) -> String {
    let name = session
        .active_root
        .as_deref()
        .or_else(|| session.roots.first().map(String::as_str))
        .map(root_display_name)
        .filter(|value| !value.is_empty());
    match name {
        Some(name) => format!("Farledge — {name}"),
        None => "Farledge".to_string(),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

// ---- atomic disk store ----------------------------------------------------

fn save_store_atomic(path: &Path, store: &SessionStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Cannot create session directory: {error}"))?;
        }
    }
    let mut payload = serde_json::to_vec_pretty(store)
        .map_err(|error| format!("Cannot serialize session store: {error}"))?;
    payload.push(b'\n');

    let mut temp_os = path.as_os_str().to_os_string();
    temp_os.push(".tmp");
    let temp_path = PathBuf::from(temp_os);
    fs::write(&temp_path, &payload)
        .map_err(|error| format!("Cannot write temporary session file: {error}"))?;
    fs::rename(&temp_path, path)
        .map_err(|error| format!("Cannot replace session file: {error}"))?;
    Ok(())
}

fn load_store(path: &Path) -> SessionStore {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(_) => return SessionStore::default(),
    };
    match serde_json::from_slice::<SessionStore>(&raw) {
        Ok(mut store) => {
            store.version = SESSION_VERSION;
            store
        }
        Err(error) => {
            eprintln!("[farledge] ignoring unreadable session store: {error}");
            SessionStore::default()
        }
    }
}

// ---- managed state & commands --------------------------------------------

fn next_available_window_key(
    windows: &BTreeMap<String, WindowSession>,
    preferred: &str,
) -> String {
    if !windows.contains_key(preferred) {
        return preferred.to_string();
    }
    let mut suffix = 1u32;
    loop {
        let candidate = format!("{preferred}-restore-{suffix}");
        if !windows.contains_key(&candidate) {
            return candidate;
        }
        suffix += 1;
    }
}

struct SessionStateInner {
    path: Option<PathBuf>,
    store: SessionStore,
    pending_restores: HashMap<String, WindowSession>,
    restored_once: bool,
    quitting: bool,
}

impl SessionStateInner {
    fn persist(&self) {
        let Some(path) = &self.path else {
            return;
        };
        if let Err(error) = save_store_atomic(path, &self.store) {
            eprintln!("[farledge] failed to save session store: {error}");
        }
    }
}

pub struct SessionState {
    inner: Mutex<SessionStateInner>,
}

impl SessionState {
    /// Load the session store from `app_data_dir/session.json` (when available).
    /// Unreadable or corrupt files start from an empty store.
    pub fn load(app_data_dir: Option<PathBuf>) -> Self {
        let path = app_data_dir.map(|dir| dir.join(SESSION_FILE_NAME));
        let store = path.as_deref().map(load_store).unwrap_or_default();
        Self {
            inner: Mutex::new(SessionStateInner {
                path,
                store,
                pending_restores: HashMap::new(),
                restored_once: false,
                quitting: false,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, SessionStateInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn mark_quitting(&self) {
        let mut inner = self.lock();
        inner.quitting = true;
        let mut pending: Vec<(String, WindowSession)> =
            inner.pending_restores.drain().collect();
        pending.sort_by(|left, right| left.0.cmp(&right.0));
        let mut flushed = false;
        for (label, session) in pending {
            let key = next_available_window_key(&inner.store.windows, &label);
            inner.store.windows.insert(key, session);
            flushed = true;
        }
        if flushed {
            inner.persist();
        }
    }

    pub fn reset_for_reopen(&self) {
        let mut inner = self.lock();
        inner.restored_once = false;
        inner.quitting = false;
        inner.pending_restores.clear();
    }

    /// Closing a window only drops its session entry while another window is
    /// still open and the app is not quitting. Quitting (or closing the last
    /// window) keeps every window saved for the next launch / Dock reopen.
    pub fn handle_window_destroyed(&self, label: &str, has_other_windows: bool) {
        let mut inner = self.lock();
        if inner.quitting || !has_other_windows {
            return;
        }
        if inner.store.windows.remove(label).is_some() {
            inner.persist();
        }
    }
}

#[tauri::command]
pub async fn session_bootstrap(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, SessionState>,
) -> Result<BootstrapResult, String> {
    let label = window.label().to_string();
    let (result, extras) = {
        let mut inner = state.lock();
        if inner.restored_once {
            // A reload / HMR inside the main window must recover its already
            // saved session instead of coming back blank and overwriting it.
            let session = inner
                .store
                .windows
                .get(&label)
                .cloned()
                .and_then(normalize_window_session);
            return Ok(BootstrapResult {
                session,
                needs_legacy_migration: false,
            });
        }
        inner.restored_once = true;
        let (main_session, extras) = plan_restore(&mut inner.store);
        let needs_legacy_migration = main_session.is_none()
            && extras.is_empty()
            && inner.store.workspaces.is_empty();
        // Keep the main window's session on disk until it explicitly updates or
        // clears it, so a crash or reload during startup cannot lose it.
        if let Some(session) = &main_session {
            inner.store.windows.insert(label, session.clone());
        }
        for (token, session) in &extras {
            inner.pending_restores.insert(token.clone(), session.clone());
        }
        inner.persist();
        (
            BootstrapResult {
                session: main_session,
                needs_legacy_migration,
            },
            extras,
        )
    };

    for (token, session) in extras {
        let title = window_title_for_session(&session);
        let url_path = format!("index.html?restore={}", percent_encode(&token));
        if let Err(error) = create_app_window(&app, title, url_path) {
            eprintln!("[farledge] failed to restore window {token}: {error}");
            state.lock().pending_restores.remove(&token);
        }
    }

    Ok(result)
}

#[tauri::command]
pub fn session_take_window_restore(
    token: String,
    state: State<'_, SessionState>,
) -> Option<WindowSession> {
    state.lock().pending_restores.remove(&token)
}

#[tauri::command]
pub fn session_update_window(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, SessionState>,
    roots: Vec<String>,
    active_root: Option<String>,
    expanded_roots: Option<Vec<String>>,
    workspace_id: Option<String>,
) -> Result<(), String> {
    let roots = normalize_roots(&roots);
    let active_root = normalize_active_root(&roots, active_root.as_deref());
    let expanded_roots = normalize_expanded_roots(&roots, expanded_roots.as_deref());
    let workspace_id = normalize_workspace_id(workspace_id.as_deref());
    let label = window.label().to_string();

    let workspaces_changed = {
        let mut inner = state.lock();
        let workspaces_changed = if roots.is_empty() {
            // Closing the last project clears this window's saved session but
            // must never drop auto-tracked workspaces.
            inner.store.windows.remove(&label);
            false
        } else {
            inner.store.windows.insert(
                label,
                WindowSession {
                    roots: roots.clone(),
                    active_root: active_root.clone(),
                    expanded_roots: expanded_roots.clone(),
                    workspace_id: workspace_id.clone(),
                },
            );
            if roots.len() >= 2 {
                sync_workspace_from_window(
                    &mut inner.store.workspaces,
                    &roots,
                    active_root.as_deref(),
                    expanded_roots.as_deref(),
                    workspace_id.as_deref(),
                    now_ms(),
                )
            } else {
                false
            }
        };
        if workspaces_changed {
            let SessionStore {
                windows,
                workspaces,
                ..
            } = &mut inner.store;
            prune_stale_workspace_ids(windows, workspaces);
        }
        inner.persist();
        workspaces_changed
    };

    if workspaces_changed {
        let _ = app.emit(WORKSPACES_CHANGED_EVENT, ());
    }
    Ok(())
}

#[tauri::command]
pub fn session_list_workspaces(state: State<'_, SessionState>) -> Vec<SavedWorkspace> {
    state.lock().store.workspaces.clone()
}

#[tauri::command]
pub fn session_get_workspace(
    state: State<'_, SessionState>,
    id: String,
) -> Option<SavedWorkspace> {
    state
        .lock()
        .store
        .workspaces
        .iter()
        .find(|workspace| workspace.id == id)
        .cloned()
}

#[tauri::command]
pub fn session_rename_workspace(
    app: AppHandle,
    state: State<'_, SessionState>,
    id: String,
    name: String,
) -> Result<Vec<SavedWorkspace>, String> {
    let mut inner = state.lock();
    let renamed = rename_workspace(&mut inner.store.workspaces, &id, &name)?;
    if !renamed {
        return Err(format!("Workspace not found: {id}"));
    }
    inner.persist();
    let workspaces = inner.store.workspaces.clone();
    drop(inner);
    let _ = app.emit(WORKSPACES_CHANGED_EVENT, ());
    Ok(workspaces)
}

#[tauri::command]
pub fn session_remove_workspace(
    app: AppHandle,
    state: State<'_, SessionState>,
    id: String,
) -> Result<Vec<SavedWorkspace>, String> {
    let mut inner = state.lock();
    let removed = remove_workspace(&mut inner.store.workspaces, &id);
    if removed {
        let SessionStore {
            windows,
            workspaces,
            ..
        } = &mut inner.store;
        prune_stale_workspace_ids(windows, workspaces);
        inner.persist();
    }
    let workspaces = inner.store.workspaces.clone();
    drop(inner);
    if removed {
        let _ = app.emit(WORKSPACES_CHANGED_EVENT, ());
    }
    Ok(workspaces)
}

#[tauri::command]
pub async fn session_open_workspace_in_new_window(
    app: AppHandle,
    state: State<'_, SessionState>,
    id: String,
) -> Result<String, String> {
    let workspace = {
        let inner = state.lock();
        inner
            .store
            .workspaces
            .iter()
            .find(|workspace| workspace.id == id)
            .cloned()
    }
    .ok_or_else(|| format!("Workspace not found: {id}"))?;

    let title = format!("Farledge — {}", workspace.name);
    let url_path = format!("index.html?workspace={}", percent_encode(&workspace.id));
    create_app_window(&app, title, url_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn upsert_auto_workspace(
        workspaces: &mut Vec<SavedWorkspace>,
        roots: &[String],
        active_root: Option<&str>,
        now_ms: u64,
    ) -> bool {
        sync_workspace_from_window(workspaces, roots, active_root, None, None, now_ms)
    }

    #[test]
    fn workspace_signature_is_order_independent_and_deduplicates() {
        let first = roots(&["/b", "/a", "/b"]);
        let second = roots(&["/a", "/b"]);
        assert_eq!(workspace_signature(&first), workspace_signature(&second));
        assert_eq!(workspace_signature(&[]), "");
        assert_ne!(
            workspace_signature(&roots(&["/a", "/b"])),
            workspace_signature(&roots(&["/a", "/c"]))
        );
    }

    #[test]
    fn default_workspace_name_uses_basenames_and_counts_extras() {
        assert_eq!(default_workspace_name(&[]), "Workspace");
        assert_eq!(
            default_workspace_name(&roots(&["/Users/me/alpha/", "/Users/me/beta"])),
            "alpha + beta"
        );
        assert_eq!(
            default_workspace_name(&roots(&[
                "/one/alpha",
                "/two/beta/",
                "/three/gamma",
                "/four/delta",
            ])),
            "alpha + beta + 2"
        );
        assert_eq!(
            default_workspace_name(&roots(&["/", "/tmp/project/"])),
            "/ + project"
        );
    }

    #[test]
    fn upsert_auto_workspace_ignores_fewer_than_two_roots() {
        let mut workspaces = Vec::new();
        assert!(!upsert_auto_workspace(&mut workspaces, &[], None, 10));
        assert!(!upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a"]),
            None,
            10
        ));
        assert!(!upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/a", ""]),
            None,
            10
        ));
        assert!(workspaces.is_empty());
    }

    #[test]
    fn upsert_auto_workspace_creates_and_updates_by_signature() {
        let mut workspaces = Vec::new();
        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/missing"),
            100
        ));
        assert_eq!(workspaces.len(), 1);
        let workspace = &workspaces[0];
        assert!(workspace.id.starts_with("ws-"));
        assert_eq!(workspace.name, "a + b");
        assert_eq!(workspace.roots, roots(&["/a", "/b"]));
        assert_eq!(workspace.active_root.as_deref(), Some("/a"));
        assert_eq!(workspace.last_opened_at, 100);
        assert!(!workspace.pinned);

        // Identical input at the same timestamp is not a meaningful change.
        assert!(!upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/a"),
            100
        ));
        // Updating the timestamp is.
        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/a"),
            101
        ));
    }

    #[test]
    fn upsert_auto_workspace_preserves_custom_name_and_pin() {
        let mut workspaces = Vec::new();
        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/b"),
            100
        ));
        let id = workspaces[0].id.clone();
        assert!(rename_workspace(&mut workspaces, &id, "  Client Work  ").unwrap());
        assert!(workspaces[0].pinned);

        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/b", "/a"]),
            Some("/a"),
            200
        ));
        assert_eq!(workspaces.len(), 1);
        let workspace = &workspaces[0];
        assert_eq!(workspace.id, id);
        assert_eq!(workspace.name, "Client Work");
        assert!(workspace.pinned);
        assert_eq!(workspace.roots, roots(&["/b", "/a"]));
        assert_eq!(workspace.active_root.as_deref(), Some("/a"));
        assert_eq!(workspace.last_opened_at, 200);
    }

    #[test]
    fn upsert_auto_workspace_caps_unpinned_and_never_evicts_pinned() {
        let mut workspaces = Vec::new();
        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/pin/a", "/pin/b"]),
            None,
            1
        ));
        let pinned_id = workspaces[0].id.clone();
        rename_workspace(&mut workspaces, &pinned_id, "Pinned").unwrap();

        for index in 0..MAX_UNPINNED_WORKSPACES {
            let first = format!("/u{index}/a");
            let second = format!("/u{index}/b");
            let pair = vec![first, second];
            assert!(upsert_auto_workspace(
                &mut workspaces,
                &pair,
                None,
                100 + index as u64
            ));
        }
        assert_eq!(workspaces.len(), MAX_UNPINNED_WORKSPACES + 1);

        // A newer unpinned workspace evicts the oldest unpinned one.
        assert!(upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/new/a", "/new/b"]),
            None,
            500
        ));
        assert_eq!(workspaces.len(), MAX_UNPINNED_WORKSPACES + 1);
        assert!(workspaces[0].pinned);
        assert_eq!(workspaces[0].id, pinned_id);
        assert!(workspaces
            .iter()
            .any(|workspace| workspace.roots == roots(&["/new/a", "/new/b"])));
        assert!(!workspaces
            .iter()
            .any(|workspace| workspace.roots == roots(&["/u0/a", "/u0/b"])));
        assert_eq!(
            workspaces.iter().filter(|workspace| !workspace.pinned).count(),
            MAX_UNPINNED_WORKSPACES
        );
    }

    #[test]
    fn rename_workspace_trims_rejects_empty_and_pins() {
        let mut workspaces = Vec::new();
        upsert_auto_workspace(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            None,
            10,
        );
        let id = workspaces[0].id.clone();

        assert!(rename_workspace(&mut workspaces, &id, "  Team A  ").unwrap());
        assert_eq!(workspaces[0].name, "Team A");
        assert!(workspaces[0].pinned);

        assert!(rename_workspace(&mut workspaces, &id, "   ").is_err());
        assert_eq!(workspaces[0].name, "Team A");

        assert!(!rename_workspace(&mut workspaces, "missing", "Anything").unwrap());
    }

    #[test]
    fn remove_workspace_removes_only_the_matching_id() {
        let mut workspaces = Vec::new();
        upsert_auto_workspace(&mut workspaces, &roots(&["/a", "/b"]), None, 10);
        upsert_auto_workspace(&mut workspaces, &roots(&["/c", "/d"]), None, 20);
        let target = workspaces[0].id.clone();

        assert!(remove_workspace(&mut workspaces, &target));
        assert_eq!(workspaces.len(), 1);
        assert!(workspaces.iter().all(|workspace| workspace.id != target));
        assert!(!remove_workspace(&mut workspaces, &target));
    }

    #[test]
    fn plan_restore_prefers_main_and_promotes_first_sorted() {
        let mut store = SessionStore::default();
        store.windows.insert(
            "main".to_string(),
            WindowSession {
                roots: roots(&["/main"]),
                active_root: Some("/main".to_string()),
                ..Default::default()
            },
        );
        store.windows.insert(
            "win-1".to_string(),
            WindowSession {
                roots: roots(&["/one", "/one-too"]),
                active_root: Some("/one-too".to_string()),
                expanded_roots: Some(roots(&["/one-too", "/missing"])),
                workspace_id: Some("ws-1".to_string()),
            },
        );
        store.windows.insert(
            "empty".to_string(),
            WindowSession {
                roots: vec!["".to_string()],
                active_root: None,
                ..Default::default()
            },
        );
        store.workspaces.push(SavedWorkspace {
            id: "ws-1".to_string(),
            name: "Keep".to_string(),
            roots: roots(&["/x", "/y"]),
            active_root: Some("/x".to_string()),
            expanded_roots: None,
            last_opened_at: 5,
            pinned: false,
        });

        let (main, extras) = plan_restore(&mut store);
        assert_eq!(
            main,
            Some(WindowSession {
                roots: roots(&["/main"]),
                active_root: Some("/main".to_string()),
                ..Default::default()
            })
        );
        assert_eq!(
            extras,
            vec![(
                "win-1".to_string(),
                WindowSession {
                    roots: roots(&["/one", "/one-too"]),
                    active_root: Some("/one-too".to_string()),
                    expanded_roots: Some(roots(&["/one-too"])),
                    workspace_id: Some("ws-1".to_string()),
                }
            )]
        );
        assert!(store.windows.is_empty());
        assert_eq!(store.workspaces.len(), 1);

        // Without a main entry, the first non-empty sorted label becomes main.
        let mut store = SessionStore::default();
        store.windows.insert(
            "zeta".to_string(),
            WindowSession {
                roots: roots(&["/z"]),
                active_root: Some("/z".to_string()),
                ..Default::default()
            },
        );
        store.windows.insert(
            "alpha".to_string(),
            WindowSession {
                roots: roots(&["/a"]),
                active_root: Some("/a".to_string()),
                ..Default::default()
            },
        );
        let (main, extras) = plan_restore(&mut store);
        assert_eq!(main.unwrap().roots, roots(&["/a"]));
        assert_eq!(extras.len(), 1);
        assert_eq!(extras[0].0, "zeta");
        assert!(store.windows.is_empty());
    }

    #[test]
    fn plan_restore_returns_nothing_for_empty_store() {
        let mut store = SessionStore::default();
        store.windows.insert(
            "main".to_string(),
            WindowSession {
                roots: Vec::new(),
                active_root: None,
                ..Default::default()
            },
        );
        let (main, extras) = plan_restore(&mut store);
        assert_eq!(main, None);
        assert!(extras.is_empty());
        assert!(store.windows.is_empty());
    }

    #[test]
    fn session_store_round_trips_atomically_and_uses_camel_case() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SESSION_FILE_NAME);

        let mut store = SessionStore::default();
        store.windows.insert(
            "main".to_string(),
            WindowSession {
                roots: roots(&["/a", "/b"]),
                active_root: Some("/b".to_string()),
                expanded_roots: Some(roots(&["/b"])),
                workspace_id: Some("ws-1".to_string()),
            },
        );
        store.workspaces.push(SavedWorkspace {
            id: "ws-1".to_string(),
            name: "A + B".to_string(),
            roots: roots(&["/a", "/b"]),
            active_root: Some("/b".to_string()),
            expanded_roots: Some(Vec::new()),
            last_opened_at: 123,
            pinned: true,
        });

        save_store_atomic(&path, &store).unwrap();
        assert_eq!(load_store(&path), store);
        assert!(!dir.path().join("session.json.tmp").exists());

        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(json["version"], 1);
        assert_eq!(json["windows"]["main"]["activeRoot"], "/b");
        assert_eq!(json["windows"]["main"]["expandedRoots"], serde_json::json!(["/b"]));
        assert_eq!(json["windows"]["main"]["workspaceId"], "ws-1");
        assert_eq!(json["workspaces"][0]["expandedRoots"], serde_json::json!([]));
        assert_eq!(json["workspaces"][0]["lastOpenedAt"], 123);
        assert_eq!(json["workspaces"][0]["pinned"], true);
    }

    #[test]
    fn load_store_recovers_from_missing_corrupt_or_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SESSION_FILE_NAME);

        assert_eq!(load_store(&path), SessionStore::default());

        fs::write(&path, "{not valid json").unwrap();
        assert_eq!(load_store(&path), SessionStore::default());

        fs::write(&path, b"").unwrap();
        assert_eq!(load_store(&path), SessionStore::default());

        // Partial objects fall back to defaults instead of failing the load.
        fs::write(&path, r#"{"windows":{"main":{"roots":["/a"]}}}"#).unwrap();
        let loaded = load_store(&path);
        assert_eq!(loaded.version, 1);
        assert_eq!(loaded.windows["main"].roots, roots(&["/a"]));
        assert_eq!(loaded.windows["main"].active_root, None);
        assert!(loaded.workspaces.is_empty());
    }

    #[test]
    fn mark_quitting_flushes_untaken_pending_restores_to_disk() {
        let dir = tempfile::tempdir().unwrap();
        let state = SessionState::load(Some(dir.path().to_path_buf()));
        let main_session = WindowSession {
            roots: roots(&["/main"]),
            active_root: Some("/main".to_string()),
            ..Default::default()
        };
        let existing_win = WindowSession {
            roots: roots(&["/existing"]),
            active_root: Some("/existing".to_string()),
            ..Default::default()
        };
        let placeholder = WindowSession {
            roots: roots(&["/placeholder"]),
            active_root: Some("/placeholder".to_string()),
            ..Default::default()
        };
        let slow_secondary = WindowSession {
            roots: roots(&["/slow-a", "/slow-b"]),
            active_root: Some("/slow-b".to_string()),
            ..Default::default()
        };
        let fresh_secondary = WindowSession {
            roots: roots(&["/fresh"]),
            active_root: Some("/fresh".to_string()),
            ..Default::default()
        };
        {
            let mut inner = state.lock();
            inner
                .store
                .windows
                .insert("main".to_string(), main_session.clone());
            inner
                .store
                .windows
                .insert("win-1".to_string(), existing_win.clone());
            inner.store.windows.insert(
                "win-1-restore-1".to_string(),
                placeholder.clone(),
            );
            inner
                .pending_restores
                .insert("win-1".to_string(), slow_secondary.clone());
            inner
                .pending_restores
                .insert("win-2".to_string(), fresh_secondary.clone());
        }

        state.mark_quitting();

        let expected = {
            let inner = state.lock();
            assert!(inner.quitting);
            assert!(inner.pending_restores.is_empty());
            // Existing live window entries are untouched; the slow restore on a
            // colliding label is flushed under the next free key.
            assert_eq!(inner.store.windows.get("main"), Some(&main_session));
            assert_eq!(inner.store.windows.get("win-1"), Some(&existing_win));
            assert_eq!(
                inner.store.windows.get("win-1-restore-1"),
                Some(&placeholder)
            );
            assert_eq!(
                inner.store.windows.get("win-1-restore-2"),
                Some(&slow_secondary)
            );
            assert_eq!(inner.store.windows.get("win-2"), Some(&fresh_secondary));
            inner.store.clone()
        };

        let persisted = load_store(&dir.path().join(SESSION_FILE_NAME));
        assert_eq!(persisted, expected);
        assert_eq!(
            persisted.windows.get("win-1-restore-2"),
            Some(&slow_secondary)
        );
    }

    #[test]
    fn sync_workspace_from_window_updates_pinned_workspace_in_place() {
        let mut workspaces = Vec::new();
        assert!(sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/a"),
            Some(&roots(&["/a"])),
            None,
            100
        ));
        let pinned_id = workspaces[0].id.clone();
        rename_workspace(&mut workspaces, &pinned_id, "Articles").unwrap();

        // Simulate an unpinned duplicate that already existed for [a, b, c].
        assert!(sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b", "/c"]),
            Some("/c"),
            Some(&roots(&["/c"])),
            None,
            150
        ));
        assert_eq!(workspaces.len(), 2);

        // Adding /c inside the pinned Articles window updates Articles in place
        // and removes the overlapping unpinned duplicate.
        assert!(sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b", "/c"]),
            Some("/c"),
            Some(&roots(&["/a", "/c"])),
            Some(&pinned_id),
            200
        ));
        assert_eq!(workspaces.len(), 1);
        let updated = &workspaces[0];
        assert_eq!(updated.id, pinned_id);
        assert_eq!(updated.name, "Articles");
        assert!(updated.pinned);
        assert_eq!(updated.roots, roots(&["/a", "/b", "/c"]));
        assert_eq!(updated.active_root.as_deref(), Some("/c"));
        assert_eq!(updated.expanded_roots, Some(roots(&["/a", "/c"])));
        assert_eq!(updated.last_opened_at, 200);
    }

    #[test]
    fn sync_workspace_from_window_keeps_other_pinned_and_unpinned_history() {
        let mut workspaces = Vec::new();
        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/a"),
            None,
            None,
            10,
        );
        let first_pinned_id = workspaces[0].id.clone();
        rename_workspace(&mut workspaces, &first_pinned_id, "First").unwrap();

        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b", "/c"]),
            Some("/c"),
            None,
            None,
            20,
        );
        let second_pinned_id = workspaces
            .iter()
            .find(|w| w.id != first_pinned_id)
            .unwrap()
            .id
            .clone();
        rename_workspace(&mut workspaces, &second_pinned_id, "Second").unwrap();

        // Updating First to [a, b, c] must not delete the other pinned workspace.
        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b", "/c"]),
            Some("/b"),
            Some(&[]),
            Some(&first_pinned_id),
            30,
        );
        assert_eq!(workspaces.len(), 2);
        assert!(workspaces.iter().any(|w| w.id == second_pinned_id));
        let first = workspaces.iter().find(|w| w.id == first_pinned_id).unwrap();
        assert_eq!(first.expanded_roots, Some(Vec::new()));

        // An unpinned workspace_id falls back to signature matching.
        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/x", "/y"]),
            Some("/x"),
            Some(&roots(&["/x"])),
            None,
            40,
        );
        let unpinned_id = workspaces
            .iter()
            .find(|w| !w.pinned)
            .unwrap()
            .id
            .clone();
        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/x", "/y", "/z"]),
            Some("/z"),
            Some(&roots(&["/z"])),
            Some(&unpinned_id),
            50,
        );
        assert_eq!(workspaces.len(), 4);
    }

    #[test]
    fn normalize_expanded_roots_distinguishes_none_from_empty_and_filters() {
        let project_roots = roots(&["/a", "/b"]);
        assert_eq!(normalize_expanded_roots(&project_roots, None), None);
        assert_eq!(
            normalize_expanded_roots(&project_roots, Some(&[])),
            Some(Vec::new())
        );
        assert_eq!(
            normalize_expanded_roots(&project_roots, Some(&roots(&["/b", "", "/c", "/b", "/a"]))),
            Some(roots(&["/b", "/a"]))
        );
    }

    #[test]
    fn prune_stale_workspace_ids_clears_removed_references() {
        let mut workspaces = Vec::new();
        sync_workspace_from_window(
            &mut workspaces,
            &roots(&["/a", "/b"]),
            Some("/a"),
            None,
            None,
            10,
        );
        let kept_id = workspaces[0].id.clone();

        let mut windows = BTreeMap::new();
        windows.insert(
            "main".to_string(),
            WindowSession {
                roots: roots(&["/a", "/b"]),
                active_root: Some("/a".to_string()),
                expanded_roots: None,
                workspace_id: Some(kept_id.clone()),
            },
        );
        windows.insert(
            "win-2".to_string(),
            WindowSession {
                roots: roots(&["/x", "/y"]),
                active_root: Some("/x".to_string()),
                expanded_roots: None,
                workspace_id: Some("ws-removed".to_string()),
            },
        );

        prune_stale_workspace_ids(&mut windows, &workspaces);
        assert_eq!(
            windows.get("main").and_then(|s| s.workspace_id.as_deref()),
            Some(kept_id.as_str())
        );
        assert_eq!(
            windows.get("win-2").and_then(|s| s.workspace_id.as_deref()),
            None
        );
    }
}
