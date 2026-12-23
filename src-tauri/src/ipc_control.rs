//! Lightweight local control plane for Farledge.
//!
//! A small Unix-domain socket accepts newline-delimited JSON requests from the
//! `farledge` CLI (`ping`, `context`, `open`, `diff`, `reveal`) and forwards UI
//! work to the focused WebView window via the `farledge://control-command`
//! event. The surface is intentionally read-only / navigation-only: there is no
//! shell execution and no filesystem mutation over IPC.
//!
//! Wire format: one JSON object per line, capped at 256 KB in both directions.
//! Socket reads and writes time out after 5 seconds.

use std::io::{BufRead, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Maximum size (in bytes) of a single request or response line.
pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;
/// Per-read / per-write socket timeout.
pub const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
/// Event emitted to the WebView window that should execute a control command.
pub const CONTROL_COMMAND_EVENT: &str = "farledge://control-command";
/// Error reported on platforms without local Unix sockets.
pub const NOT_UNIX_ERROR: &str = "Local control CLI is currently supported on Unix systems only";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ControlRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ControlResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ControlResponse {
    pub fn ok(id: impl Into<String>, result: serde_json::Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlClientError {
    /// No live Farledge control socket could be reached.
    NotRunning,
    /// The socket operation timed out.
    Timeout,
    Other(String),
}

impl std::fmt::Display for ControlClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ControlClientError::NotRunning => write!(f, "Farledge is not running"),
            ControlClientError::Timeout => write!(f, "Timed out talking to Farledge"),
            ControlClientError::Other(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for ControlClientError {}

// ---------------------------------------------------------------------------
// Socket path resolution
// ---------------------------------------------------------------------------

/// Pure socket-path resolution: `FARLEDGE_SOCKET`, then
/// `$XDG_RUNTIME_DIR/farledge/control.sock`, then `/tmp/farledge-<uid>/control.sock`.
pub fn socket_path_from(
    env_socket: Option<&str>,
    xdg_runtime_dir: Option<&str>,
    uid: u32,
) -> PathBuf {
    if let Some(value) = env_socket.filter(|value| !value.is_empty()) {
        return PathBuf::from(value);
    }
    if let Some(value) = xdg_runtime_dir.filter(|value| !value.is_empty()) {
        return PathBuf::from(value).join("farledge").join("control.sock");
    }
    PathBuf::from(format!("/tmp/farledge-{uid}"))
        .join("control.sock")
}

fn absolutize(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        return path;
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(&path))
        .unwrap_or(path)
}

#[cfg(unix)]
pub fn resolve_socket_path() -> PathBuf {
    let env_socket = std::env::var("FARLEDGE_SOCKET").ok();
    let xdg_runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok();
    let uid = unsafe { libc::geteuid() };
    absolutize(socket_path_from(
        env_socket.as_deref(),
        xdg_runtime_dir.as_deref(),
        uid,
    ))
}

#[cfg(not(unix))]
pub fn resolve_socket_path() -> PathBuf {
    let env_socket = std::env::var("FARLEDGE_SOCKET").ok();
    if let Some(value) = env_socket.filter(|value| !value.is_empty()) {
        return absolutize(PathBuf::from(value));
    }
    std::env::temp_dir()
        .join(format!("farledge-{}", std::process::id()))
        .join("control.sock")
}

// ---------------------------------------------------------------------------
// Message framing
// ---------------------------------------------------------------------------

/// Read one newline-terminated message, enforcing the 256 KB cap.
/// Returns `Ok(None)` at EOF before any bytes were read.
pub fn read_limited_line<R: BufRead>(
    reader: &mut R,
    max: usize,
) -> Result<Option<String>, String> {
    let mut buf: Vec<u8> = Vec::new();
    let mut limited = reader.take((max + 1) as u64);
    let read = limited
        .read_until(b'\n', &mut buf)
        .map_err(|err| format!("Cannot read message: {err}"))?;
    if read == 0 {
        return Ok(None);
    }
    let ended_with_newline = buf.last() == Some(&b'\n');
    if ended_with_newline {
        buf.pop();
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
    }
    if buf.len() > max || (!ended_with_newline && read > max) {
        return Err(format!(
            "Message exceeds maximum size of {max} bytes"
        ));
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| "Message is not valid UTF-8".to_string())
}

pub fn parse_request_line(line: &str) -> Result<ControlRequest, String> {
    let value: serde_json::Value =
        serde_json::from_str(line).map_err(|err| format!("Invalid JSON request: {err}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "Request must be a JSON object".to_string())?;
    let id = object
        .get("id")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Request field \"id\" must be a non-empty string".to_string())?
        .to_string();
    let method = object
        .get("method")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Request field \"method\" must be a non-empty string".to_string())?
        .to_string();
    let params = match object.get("params") {
        None | Some(serde_json::Value::Null) => serde_json::json!({}),
        Some(value @ serde_json::Value::Object(_)) => value.clone(),
        Some(_) => return Err("Request field \"params\" must be an object".to_string()),
    };
    Ok(ControlRequest { id, method, params })
}

fn extract_request_id(line: &str) -> String {
    serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .and_then(|value| {
            value
                .get("id")
                .and_then(|id| id.as_str())
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// Serialize a response and write it as one newline-terminated line.
/// Oversized responses are replaced with a compact error response.
pub fn write_response_line<W: Write>(
    writer: &mut W,
    response: &ControlResponse,
) -> Result<(), String> {
    let mut encoded =
        serde_json::to_string(response).map_err(|err| format!("Cannot encode response: {err}"))?;
    if encoded.len() > MAX_MESSAGE_BYTES {
        let fallback = ControlResponse::err(
            response.id.clone(),
            format!("Response exceeds maximum size of {MAX_MESSAGE_BYTES} bytes"),
        );
        encoded =
            serde_json::to_string(&fallback).map_err(|err| format!("Cannot encode response: {err}"))?;
    }
    writer
        .write_all(encoded.as_bytes())
        .and_then(|_| writer.write_all(b"\n"))
        .and_then(|_| writer.flush())
        .map_err(|err| format!("Cannot write response: {err}"))
}

/// Methods that can be answered without a WebView window.
pub fn base_response(req: &ControlRequest, socket_path: Option<&str>) -> Option<ControlResponse> {
    match req.method.as_str() {
        "ping" => Some(ControlResponse::ok(
            req.id.clone(),
            serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "pid": std::process::id(),
                "socket": socket_path,
            }),
        )),
        "open" | "diff" | "reveal" | "context" => None,
        other => Some(ControlResponse::err(
            req.id.clone(),
            format!("Unknown control method: {other}"),
        )),
    }
}

/// Serve exactly one request on a Unix socket connection and write the reply.
/// Exposed so tests can exercise the real wire framing without a Tauri app.
#[cfg(unix)]
pub fn serve_connection<F>(mut stream: std::os::unix::net::UnixStream, socket_path: Option<&str>, handler: F)
where
    F: FnOnce(&ControlRequest, Option<&str>) -> ControlResponse,
{
    let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));
    let response = {
        let mut reader = std::io::BufReader::new(&stream);
        match read_limited_line(&mut reader, MAX_MESSAGE_BYTES) {
            Ok(Some(line)) => match parse_request_line(&line) {
                Ok(request) => match base_response(&request, socket_path) {
                    Some(local) => local,
                    None => handler(&request, socket_path),
                },
                Err(err) => ControlResponse::err(extract_request_id(&line), err),
            },
            Ok(None) => ControlResponse::err("", "Empty control request"),
            Err(err) => ControlResponse::err("", err),
        }
    };
    let _ = write_response_line(&mut stream, &response);
}

// ---------------------------------------------------------------------------
// Client side (used by cli.rs)
// ---------------------------------------------------------------------------

#[cfg(unix)]
pub fn send_request(
    socket_path: &Path,
    request: &ControlRequest,
) -> Result<ControlResponse, ControlClientError> {
    use std::io::BufReader;
    use std::os::unix::net::UnixStream;

    let encoded = serde_json::to_string(request)
        .map_err(|err| ControlClientError::Other(format!("Cannot encode request: {err}")))?;
    if encoded.len() > MAX_MESSAGE_BYTES {
        return Err(ControlClientError::Other(format!(
            "Request exceeds maximum size of {MAX_MESSAGE_BYTES} bytes"
        )));
    }

    let mut stream = match UnixStream::connect(socket_path) {
        Ok(stream) => stream,
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) =>
        {
            return Err(ControlClientError::NotRunning)
        }
        Err(err) => {
            return Err(ControlClientError::Other(format!(
                "Cannot connect to Farledge control socket {}: {err}",
                socket_path.display()
            )))
        }
    };
    let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));

    let write_result = stream
        .write_all(encoded.as_bytes())
        .and_then(|_| stream.write_all(b"\n"))
        .and_then(|_| stream.flush());
    if let Err(err) = write_result {
        return Err(if is_timeout_error(&err) {
            ControlClientError::Timeout
        } else {
            ControlClientError::Other(format!("Cannot write control request: {err}"))
        });
    }

    let mut reader = BufReader::new(&stream);
    let line = match read_limited_line(&mut reader, MAX_MESSAGE_BYTES) {
        Ok(Some(line)) => line,
        Ok(None) => {
            return Err(ControlClientError::Other(
                "Farledge closed the control connection without replying".to_string(),
            ))
        }
        Err(err) => return Err(map_client_read_error(err)),
    };
    let response: ControlResponse = serde_json::from_str(&line)
        .map_err(|err| ControlClientError::Other(format!("Invalid response from Farledge: {err}")))?;
    if response.id != request.id {
        return Err(ControlClientError::Other(format!(
            "Mismatched control response id: expected {}, got {}",
            request.id, response.id
        )));
    }
    Ok(response)
}

#[cfg(unix)]
fn is_timeout_error(err: &std::io::Error) -> bool {
    matches!(err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock)
}

#[cfg(unix)]
fn map_client_read_error(err: String) -> ControlClientError {
    let lower = err.to_lowercase();
    if lower.contains("timed out")
        || lower.contains("resource temporarily unavailable")
        || lower.contains("wouldblock")
    {
        ControlClientError::Timeout
    } else {
        ControlClientError::Other(err)
    }
}

#[cfg(not(unix))]
pub fn send_request(
    _socket_path: &Path,
    _request: &ControlRequest,
) -> Result<ControlResponse, ControlClientError> {
    Err(ControlClientError::Other(NOT_UNIX_ERROR.to_string()))
}

// ---------------------------------------------------------------------------
// Path validation (shared by the server; unit-tested without Tauri)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedTarget {
    pub canonical_path: PathBuf,
    pub project_root: PathBuf,
}

/// Compute the project-relative path with forward slashes.
pub fn relative_to_root(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn infer_project_root(canonical_path: &Path) -> PathBuf {
    let fallback = canonical_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| canonical_path.to_path_buf());
    let start = if canonical_path.is_dir() {
        Some(canonical_path)
    } else {
        canonical_path.parent()
    };
    let mut cursor = start;
    while let Some(dir) = cursor {
        if dir.join(".git").exists() {
            return dir.to_path_buf();
        }
        cursor = dir.parent();
    }
    fallback
}

fn optional_string_param(params: &serde_json::Value, key: &str) -> Result<Option<String>, String> {
    match params.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("Parameter \"{key}\" must be a string")),
    }
}

/// Validate `path` (must exist) and optional `project`:
/// - `project` is validated with `canonical_root` when given;
/// - otherwise it is inferred from the nearest ancestor `.git` directory, or
///   the parent directory of the path;
/// - the canonical path must live inside the canonical project root.
pub fn validate_target(params: &serde_json::Value) -> Result<ValidatedTarget, String> {
    use crate::commands::fs::{canonical_root, resolve_existing};

    let raw_path = optional_string_param(params, "path")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Missing required parameter: path".to_string())?;
    let canonical_path = PathBuf::from(&raw_path)
        .canonicalize()
        .map_err(|err| format!("Path not found: {err}"))?;

    let project_root = match optional_string_param(params, "project")? {
        Some(project) => {
            if project.is_empty() {
                return Err("Project path cannot be empty".into());
            }
            canonical_root(&project)?
        }
        None => {
            let inferred = infer_project_root(&canonical_path);
            canonical_root(&inferred.to_string_lossy())?
        }
    };

    let canonical_string = canonical_path.to_string_lossy().into_owned();
    let resolved = resolve_existing(&project_root, &canonical_string)?;
    Ok(ValidatedTarget {
        canonical_path: resolved,
        project_root,
    })
}

// ---------------------------------------------------------------------------
// Tauri server state & dispatch
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct PendingReply {
    pub ok: bool,
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
}

/// Shared Tauri-managed state: pending frontend replies plus the socket this
/// server bound (so PTYs can inherit `FARLEDGE_SOCKET` and app exit cleans up
/// only our own socket file).
pub struct ControlState {
    pending: std::sync::Mutex<std::collections::HashMap<String, std::sync::mpsc::Sender<PendingReply>>>,
    socket_path: std::sync::Mutex<Option<PathBuf>>,
    owned: std::sync::atomic::AtomicBool,
}

impl Default for ControlState {
    fn default() -> Self {
        Self {
            pending: std::sync::Mutex::new(std::collections::HashMap::new()),
            socket_path: std::sync::Mutex::new(None),
            owned: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl ControlState {
    /// The active control socket path, if this window owns/registered one.
    pub fn socket_path_string(&self) -> Option<String> {
        self.socket_path
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|path| path.to_string_lossy().into_owned()))
    }

    fn take_pending(&self, id: &str) -> Option<std::sync::mpsc::Sender<PendingReply>> {
        self.pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(id))
    }
}

impl Drop for ControlState {
    fn drop(&mut self) {
        if self.owned.load(std::sync::atomic::Ordering::SeqCst) {
            if let Some(path) = self
                .socket_path
                .lock()
                .ok()
                .and_then(|mut guard| guard.take())
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

/// Remove this server's socket file on app exit (only when this instance bound
/// it). Safe to call more than once; `ControlState::drop` is the fallback.
pub fn cleanup_control_socket(app: &tauri::AppHandle) {
    use tauri::Manager;

    if let Some(state) = app.try_state::<ControlState>() {
        if state.owned.swap(false, std::sync::atomic::Ordering::SeqCst) {
            if let Some(path) = state
                .socket_path
                .lock()
                .ok()
                .and_then(|mut guard| guard.take())
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

/// Reply from a WebView window to a pending CLI request.
#[tauri::command]
pub fn control_reply(
    state: tauri::State<'_, ControlState>,
    request_id: String,
    ok: bool,
    result: Option<serde_json::Value>,
    error: Option<String>,
) {
    if let Some(sender) = state.take_pending(&request_id) {
        let _ = sender.send(PendingReply { ok, result, error });
    }
}

// ---------------------------------------------------------------------------
// Unix server implementation
// ---------------------------------------------------------------------------

#[cfg(unix)]
pub enum ControlBind {
    Bound(std::os::unix::net::UnixListener),
    AlreadyRunning,
}

#[cfg(unix)]
fn secure_parent_dir(parent: &Path) -> Result<(), String> {
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    match fs::symlink_metadata(parent) {
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)
                .map_err(|err| {
                    format!(
                        "Cannot create control socket directory {}: {err}",
                        parent.display()
                    )
                })?;
            // DirBuilderExt::mode is filtered by umask; set 0o700 explicitly.
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|err| {
                format!(
                    "Cannot secure control socket directory {}: {err}",
                    parent.display()
                )
            })?;
        }
        Err(err) => {
            return Err(format!(
                "Cannot inspect control socket directory {}: {err}",
                parent.display()
            ))
        }
    }

    let meta = fs::symlink_metadata(parent).map_err(|err| {
        format!(
            "Cannot inspect control socket directory {}: {err}",
            parent.display()
        )
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(format!(
            "Control socket directory {} must be a real directory, not a symlink",
            parent.display()
        ));
    }
    let euid = unsafe { libc::geteuid() };
    if meta.uid() != euid {
        return Err(format!(
            "Control socket directory {} is not owned by the current user",
            parent.display()
        ));
    }
    if meta.permissions().mode() & 0o022 != 0 {
        return Err(format!(
            "Control socket directory {} must not be writable by group or others",
            parent.display()
        ));
    }
    Ok(())
}

/// True when an existing socket has a listener that accepts a connection.
/// Connect errors like `ConnectionRefused` / `NotFound` mean the socket is stale.
#[cfg(unix)]
fn socket_is_live(path: &Path) -> Result<bool, String> {
    use std::os::unix::net::UnixStream;

    match UnixStream::connect(path) {
        Ok(mut stream) => {
            // A listener accepted the connection; send a quick ping and give it
            // a moment to answer, but never clobber a socket that accepted us.
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
            let request = ControlRequest {
                id: "probe".to_string(),
                method: "ping".to_string(),
                params: serde_json::json!({}),
            };
            if let Ok(mut line) = serde_json::to_string(&request) {
                line.push('\n');
                let _ = stream.write_all(line.as_bytes());
                let mut reader = std::io::BufReader::new(&stream);
                let mut response = String::new();
                let _ = reader.read_line(&mut response);
            }
            Ok(true)
        }
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::ConnectionRefused | ErrorKind::NotFound
            ) =>
        {
            Ok(false)
        }
        Err(err) => Err(format!(
            "Cannot inspect existing control socket {}: {err}",
            path.display()
        )),
    }
}

/// Bind the control socket with Unix permission and stale-socket checks.
/// Returns `AlreadyRunning` (leaving the live socket untouched) if another
/// Farledge instance is listening there.
#[cfg(unix)]
pub fn bind_control_listener(path: &Path) -> Result<ControlBind, String> {
    use std::fs;
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use std::os::unix::net::UnixListener;

    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    secure_parent_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(path) {
        if !meta.file_type().is_socket() {
            return Err(format!(
                "Control socket path {} exists and is not a socket",
                path.display()
            ));
        }
        if socket_is_live(path)? {
            eprintln!(
                "[farledge] a live server is already listening at {}; leaving it untouched",
                path.display()
            );
            return Ok(ControlBind::AlreadyRunning);
        }
        fs::remove_file(path).map_err(|err| {
            format!(
                "Cannot remove stale control socket {}: {err}",
                path.display()
            )
        })?;
    }

    let listener = UnixListener::bind(path)
        .map_err(|err| format!("Cannot bind control socket {}: {err}", path.display()))?;
    if let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
        let _ = fs::remove_file(path);
        return Err(format!("Cannot secure control socket permissions: {err}"));
    }
    Ok(ControlBind::Bound(listener))
}

#[cfg(unix)]
fn pick_target_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    use tauri::Manager;

    let windows = app.webview_windows();
    if let Some(focused) = windows
        .values()
        .find(|window| window.is_focused().unwrap_or(false))
    {
        return Some(focused.clone());
    }
    if let Some(main) = windows.get("main") {
        return Some(main.clone());
    }
    let mut labels: Vec<&String> = windows.keys().collect();
    labels.sort();
    labels
        .first()
        .and_then(|label| windows.get(*label).cloned())
}

#[cfg(unix)]
fn forward_to_window(
    app: &tauri::AppHandle,
    state: &ControlState,
    request: &ControlRequest,
    target: Option<&ValidatedTarget>,
) -> ControlResponse {
    use tauri::Emitter;

    let Some(window) = pick_target_window(app) else {
        return ControlResponse::err(
            request.id.clone(),
            "No Farledge window is currently available",
        );
    };

    if request.method != "context" {
        let _ = window.set_focus();
    }

    let mut params = request.params.clone();
    if let Some(target) = target {
        if let Some(object) = params.as_object_mut() {
            object.insert(
                "path".to_string(),
                serde_json::Value::String(target.canonical_path.to_string_lossy().into_owned()),
            );
            object.insert(
                "project".to_string(),
                serde_json::Value::String(target.project_root.to_string_lossy().into_owned()),
            );
            object.insert(
                "relativePath".to_string(),
                serde_json::Value::String(relative_to_root(
                    &target.project_root,
                    &target.canonical_path,
                )),
            );
        }
    }

    let payload = serde_json::json!({
        "id": request.id.clone(),
        "method": request.method.clone(),
        "params": params,
    });

    let (tx, rx) = std::sync::mpsc::channel::<PendingReply>();
    {
        let mut pending = match state.pending.lock() {
            Ok(pending) => pending,
            Err(_) => {
                return ControlResponse::err(
                    request.id.clone(),
                    "Control state is unavailable",
                )
            }
        };
        pending.insert(request.id.clone(), tx);
    }

    if let Err(err) = window.emit(CONTROL_COMMAND_EVENT, payload) {
        state.take_pending(&request.id);
        return ControlResponse::err(
            request.id.clone(),
            format!("Cannot send command to Farledge window: {err}"),
        );
    }

    match rx.recv_timeout(CONTROL_TIMEOUT) {
        Ok(reply) => ControlResponse {
            id: request.id.clone(),
            ok: reply.ok,
            result: reply.result,
            error: reply.error,
        },
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            state.take_pending(&request.id);
            ControlResponse::err(
                request.id.clone(),
                "Timed out waiting for Farledge window",
            )
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            state.take_pending(&request.id);
            ControlResponse::err(
                request.id.clone(),
                "Timed out waiting for Farledge window",
            )
        }
    }
}

#[cfg(unix)]
fn dispatch_request(app: &tauri::AppHandle, request: &ControlRequest) -> ControlResponse {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;

    let state = app.state::<ControlState>();
    match request.method.as_str() {
        "open" | "diff" | "reveal" => {
            let target = match validate_target(&request.params) {
                Ok(target) => target,
                Err(err) => return ControlResponse::err(request.id.clone(), err),
            };
            let reveal_in_os = request.method == "reveal"
                && request
                    .params
                    .get("os")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false);
            if reveal_in_os {
                match app
                    .opener()
                    .reveal_item_in_dir(target.canonical_path.clone())
                {
                    Ok(()) => ControlResponse::ok(
                        request.id.clone(),
                        serde_json::json!({
                            "revealed": true,
                            "path": target.canonical_path.to_string_lossy(),
                            "os": true,
                        }),
                    ),
                    Err(err) => ControlResponse::err(
                        request.id.clone(),
                        format!("Cannot reveal file: {err}"),
                    ),
                }
            } else {
                forward_to_window(app, &state, request, Some(&target))
            }
        }
        "context" => forward_to_window(app, &state, request, None),
        other => ControlResponse::err(
            request.id.clone(),
            format!("Unknown control method: {other}"),
        ),
    }
}

#[cfg(unix)]
fn handle_client(stream: std::os::unix::net::UnixStream, app: tauri::AppHandle) {
    use tauri::Manager;

    let socket_path = app.state::<ControlState>().socket_path_string();
    serve_connection(stream, socket_path.as_deref(), |request, _socket| {
        dispatch_request(&app, request)
    });
}

#[cfg(unix)]
fn accept_loop(listener: std::os::unix::net::UnixListener, app: tauri::AppHandle) {
    use std::thread;

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let client_app = app.clone();
                let _ = thread::Builder::new()
                    .name("farledge-control-client".into())
                    .spawn(move || handle_client(stream, client_app));
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

/// Bind the local control socket and start its accept thread. Safe to call
/// once during Tauri setup; failures are non-fatal to the GUI.
pub fn start_control_server(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(unix))]
    {
        let _ = app;
        Err(NOT_UNIX_ERROR.to_string())
    }

    #[cfg(unix)]
    {
        use std::sync::atomic::Ordering;
        use std::thread;
        use tauri::Manager;

        let path = resolve_socket_path();
        let listener = match bind_control_listener(&path)? {
            ControlBind::Bound(listener) => listener,
            ControlBind::AlreadyRunning => return Ok(()),
        };
        let state = app.state::<ControlState>();
        if let Ok(mut socket) = state.socket_path.lock() {
            *socket = Some(path.clone());
        }
        state.owned.store(true, Ordering::SeqCst);

        let server_app = app.clone();
        if let Err(err) = thread::Builder::new()
            .name("farledge-control".into())
            .spawn(move || accept_loop(listener, server_app))
        {
            state.owned.store(false, Ordering::SeqCst);
            if let Ok(mut socket) = state.socket_path.lock() {
                *socket = None;
            }
            let _ = std::fs::remove_file(&path);
            return Err(format!("Cannot start control server thread: {err}"));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_path_prefers_env_then_xdg_then_tmp() {
        assert_eq!(
            socket_path_from(Some("/custom/control.sock"), Some("/run/user/1"), 501),
            PathBuf::from("/custom/control.sock")
        );
        assert_eq!(
            socket_path_from(None, Some("/run/user/1"), 501),
            PathBuf::from("/run/user/1/farledge/control.sock")
        );
        assert_eq!(
            socket_path_from(Some(""), Some(""), 501),
            PathBuf::from("/tmp/farledge-501/control.sock")
        );
        assert_eq!(
            socket_path_from(None, None, 42),
            PathBuf::from("/tmp/farledge-42/control.sock")
        );
    }

    #[test]
    fn parse_request_line_validates_fields() {
        let req = parse_request_line(
            r#"{"id":"a1","method":"open","params":{"path":"/tmp/a"}}"#,
        )
        .unwrap();
        assert_eq!(req.id, "a1");
        assert_eq!(req.method, "open");
        assert_eq!(req.params["path"], "/tmp/a");

        let no_params = parse_request_line(r#"{"id":"a2","method":"ping"}"#).unwrap();
        assert_eq!(no_params.params, serde_json::json!({}));

        assert!(parse_request_line("not json").is_err());
        assert!(parse_request_line(r#"{"method":"ping"}"#).is_err());
        assert!(parse_request_line(r#"{"id":"x","method":"ping","params":[]}"#).is_err());
    }

    #[test]
    fn validate_target_rejects_paths_outside_project_root() {
        let outer = tempfile::tempdir().unwrap();
        let project = outer.path().join("project");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(project.join("src/main.ts"), "ok").unwrap();
        let secret = outer.path().join("secret.txt");
        std::fs::write(&secret, "secret").unwrap();
        let canonical_project = project.canonicalize().unwrap();

        // Explicit project: traversal and absolute outside paths are rejected.
        let traversal = serde_json::json!({
            "path": project.join("../secret.txt").to_string_lossy(),
            "project": canonical_project.to_string_lossy(),
        });
        let err = validate_target(&traversal).unwrap_err();
        assert!(err.contains("outside the project root"), "{err}");

        let absolute_outside = serde_json::json!({
            "path": secret.to_string_lossy(),
            "project": canonical_project.to_string_lossy(),
        });
        assert!(validate_target(&absolute_outside).is_err());

        // Inferred project via nearest `.git` ancestor.
        let inside = serde_json::json!({
            "path": project.join("src/main.ts").to_string_lossy(),
        });
        let target = validate_target(&inside).unwrap();
        assert_eq!(target.project_root, canonical_project);
        assert_eq!(target.canonical_path, project.join("src/main.ts").canonicalize().unwrap());

        // Without `.git`, the parent directory of the file is used.
        let plain = outer.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::write(plain.join("note.txt"), "hi").unwrap();
        let no_git = serde_json::json!({ "path": plain.join("note.txt").to_string_lossy() });
        let target = validate_target(&no_git).unwrap();
        assert_eq!(target.project_root, plain.canonicalize().unwrap());

        // Missing paths fail cleanly.
        let missing = serde_json::json!({ "path": project.join("nope.ts").to_string_lossy() });
        assert!(validate_target(&missing).is_err());
        assert!(validate_target(&serde_json::json!({})).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn validate_target_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let outer = tempfile::tempdir().unwrap();
        let project = outer.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(outer.path().join("secret.txt"), "secret").unwrap();
        symlink(outer.path().join("secret.txt"), project.join("link.txt")).unwrap();

        let params = serde_json::json!({
            "path": project.join("link.txt").to_string_lossy(),
            "project": project.to_string_lossy(),
        });
        assert!(validate_target(&params).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn unix_socket_round_trip_ping_and_error_response() {
        use std::os::unix::net::UnixListener;
        use std::thread;

        let dir = tempfile::tempdir().unwrap();
        let socket_path = dir.path().join("control.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let server_path = socket_path.clone();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (stream, _) = listener.accept().unwrap();
                let path_string = server_path.to_string_lossy().into_owned();
                serve_connection(stream, Some(&path_string), |req, _socket| {
                    ControlResponse::err(
                        req.id.clone(),
                        format!("Unhandled test method: {}", req.method),
                    )
                });
            }
        });

        let ping = ControlRequest {
            id: "req-1".to_string(),
            method: "ping".to_string(),
            params: serde_json::json!({}),
        };
        let response = send_request(&socket_path, &ping).unwrap();
        assert!(response.ok, "{:?}", response.error);
        assert_eq!(response.id, "req-1");
        let result = response.result.unwrap();
        assert_eq!(result["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(result["pid"], std::process::id());
        assert_eq!(result["socket"], socket_path.to_string_lossy().as_ref());

        let unknown = ControlRequest {
            id: "req-2".to_string(),
            method: "nope".to_string(),
            params: serde_json::json!({}),
        };
        let response = send_request(&socket_path, &unknown).unwrap();
        assert!(!response.ok);
        assert_eq!(response.id, "req-2");
        assert!(response.error.unwrap().contains("Unknown control method"));

        // Malformed JSON receives a structured error response instead of a crash.
        {
            use std::io::{BufRead, BufReader, Write};
            let mut raw = std::os::unix::net::UnixStream::connect(&socket_path).unwrap();
            raw.write_all(b"{not-json}\n").unwrap();
            let mut line = String::new();
            BufReader::new(&raw).read_line(&mut line).unwrap();
            let parsed: ControlResponse = serde_json::from_str(line.trim()).unwrap();
            assert!(!parsed.ok);
            assert!(parsed.error.unwrap().contains("Invalid JSON request"));
        }

        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stale_socket_is_replaced_and_live_socket_is_left_alone() {
        use std::os::unix::net::UnixListener;
        use std::thread;

        let dir = tempfile::tempdir().unwrap();
        let socket_path = dir.path().join("control.sock");

        // Simulate a crashed server: bind then drop, leaving a stale socket file.
        {
            let listener = UnixListener::bind(&socket_path).unwrap();
            drop(listener);
        }
        assert!(socket_path.exists());
        let first = bind_control_listener(&socket_path).unwrap();
        let listener = match first {
            ControlBind::Bound(listener) => listener,
            ControlBind::AlreadyRunning => panic!("stale socket should have been replaced"),
        };

        // The freshly bound socket is live: a second bind must not clobber it.
        let live_path = socket_path.clone();
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (stream, _) = listener.accept().unwrap();
                let path_string = live_path.to_string_lossy().into_owned();
                serve_connection(stream, Some(&path_string), |req, _socket| {
                    ControlResponse::err(req.id.clone(), "not used")
                });
            }
        });
        let second = bind_control_listener(&socket_path).unwrap();
        assert!(matches!(second, ControlBind::AlreadyRunning));

        // The original live server still answers on the untouched socket.
        let ping = ControlRequest {
            id: "live".to_string(),
            method: "ping".to_string(),
            params: serde_json::json!({}),
        };
        let response = send_request(&socket_path, &ping).unwrap();
        assert!(response.ok);
        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn socket_has_owner_only_permissions_and_private_parent_dir() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("farledge");
        let socket_path = nested.join("control.sock");
        let bound = bind_control_listener(&socket_path).unwrap();
        assert!(matches!(bound, ControlBind::Bound(_)));

        let parent_mode = std::fs::symlink_metadata(&nested)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(parent_mode, 0o700);
        let socket_meta = std::fs::symlink_metadata(&socket_path).unwrap();
        assert_eq!(socket_meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(socket_meta.uid(), unsafe { libc::geteuid() });

        // Group/world-writable parent directories are rejected.
        let loose = dir.path().join("loose");
        std::fs::create_dir(&loose).unwrap();
        std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(bind_control_listener(&loose.join("control.sock")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn control_state_removes_only_sockets_it_owns() {
        let dir = tempfile::tempdir().unwrap();
        let owned_path = dir.path().join("owned.sock");
        let listener = std::os::unix::net::UnixListener::bind(&owned_path).unwrap();
        let state = ControlState::default();
        *state.socket_path.lock().unwrap() = Some(owned_path.clone());
        state
            .owned
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            state.socket_path_string().as_deref(),
            owned_path.to_str()
        );
        drop(listener);
        drop(state);
        assert!(!owned_path.exists());

        let unowned_path = dir.path().join("unowned.sock");
        let unowned_listener = std::os::unix::net::UnixListener::bind(&unowned_path).unwrap();
        let state = ControlState::default();
        *state.socket_path.lock().unwrap() = Some(unowned_path.clone());
        drop(state);
        assert!(unowned_path.exists());
        drop(unowned_listener);
    }
}
