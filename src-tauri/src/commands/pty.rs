//! Pseudo-terminal sessions for Farledge's integrated terminal.
//!
//! Sessions are spawned through `portable-pty` and stream raw output bytes as
//! base64 through a Tauri `Channel<PtyEvent>` so ordered, low-latency delivery
//! is guaranteed and multi-byte UTF-8 split across read boundaries is lossless.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use portable_pty::{
    native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize,
};
use serde::Serialize;
use tauri::ipc::Channel;

use super::fs::canonical_root;

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const MIN_DIMENSION: u16 = 2;
const MAX_DIMENSION: u16 = 1000;
const READ_CHUNK_SIZE: usize = 16 * 1024;
const KILL_GRACE: Duration = Duration::from_millis(350);

// ---------------------------------------------------------------------------
// Public wire types
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Output {
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    Exit {
        code: Option<i32>,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnResult {
    pub id: String,
    pub shell: String,
    pub cwd: String,
}

// ---------------------------------------------------------------------------
// Shell resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellSpec {
    pub program: String,
    pub args: Vec<String>,
    pub login: bool,
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && (meta.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

/// Choose the user's shell. On Unix, a valid `$SHELL` wins, otherwise we fall
/// back to `/bin/zsh`, `/bin/bash`, `/bin/sh`. The shell is launched as a
/// login shell (`-l`) so GUI-launched apps inherit the real login PATH.
pub fn resolve_shell() -> ShellSpec {
    #[cfg(windows)]
    {
        if let Some(comspec) = std::env::var_os("COMSPEC") {
            let candidate = Path::new(&comspec);
            if candidate.is_file() {
                return ShellSpec {
                    program: candidate.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    login: false,
                };
            }
        }
        return ShellSpec {
            program: "powershell.exe".to_string(),
            args: Vec::new(),
            login: false,
        };
    }

    #[cfg(not(windows))]
    {
        if let Some(shell_env) = std::env::var_os("SHELL") {
            let candidate = Path::new(&shell_env);
            if is_executable_file(candidate) {
                return ShellSpec {
                    program: candidate.to_string_lossy().into_owned(),
                    args: vec!["-l".to_string()],
                    login: true,
                };
            }
        }
        let fallbacks: &[&str] = if cfg!(target_os = "macos") {
            &["/bin/zsh", "/bin/bash", "/bin/sh"]
        } else {
            &["/bin/bash", "/bin/zsh", "/bin/sh"]
        };
        for fallback in fallbacks {
            let candidate = Path::new(fallback);
            if is_executable_file(candidate) {
                return ShellSpec {
                    program: (*fallback).to_string(),
                    args: vec!["-l".to_string()],
                    login: true,
                };
            }
        }
        ShellSpec {
            program: "/bin/sh".to_string(),
            args: vec!["-l".to_string()],
            login: true,
        }
    }
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

struct PtySession {
    owner_window: String,
    cwd: String,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<Box<dyn Write + Send>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    reader_thread: Option<JoinHandle<()>>,
    done_rx: Option<Receiver<()>>,
}

#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<String, PtySession>>,
}

impl Drop for PtyState {
    fn drop(&mut self) {
        let sessions = match self.sessions.get_mut() {
            Ok(map) => map.drain().map(|(_, session)| session).collect::<Vec<_>>(),
            Err(poisoned) => poisoned
                .into_inner()
                .drain()
                .map(|(_, session)| session)
                .collect::<Vec<_>>(),
        };
        for session in sessions {
            shutdown_session(session);
        }
    }
}

fn lock_sessions(
    state: &PtyState,
) -> Result<std::sync::MutexGuard<'_, HashMap<String, PtySession>>, String> {
    state
        .sessions
        .lock()
        .map_err(|_| "Terminal state is unavailable".to_string())
}

fn shutdown_session(mut session: PtySession) {
    // Ask the shell to hang up (SIGHUP on Unix, TerminateProcess on Windows).
    let _ = session.killer.kill();
    // Closing our ends also sends EOF / hangup to the PTY slave.
    drop(session.writer.take());
    drop(session.master.take());

    let finished = match session.done_rx.take() {
        Some(rx) => rx.recv_timeout(KILL_GRACE).is_ok(),
        None => true,
    };

    if !finished {
        #[cfg(unix)]
        if let Some(pid) = session.pid {
            // The shell is a session/process-group leader; take down the group
            // if it ignored SIGHUP so no orphan shell survives.
            let pgid = pid as i32;
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
                libc::kill(pgid, libc::SIGKILL);
            }
        }
    }

    if let Some(thread) = session.reader_thread.take() {
        let _ = thread.join();
    }
}

pub fn clamp_dimensions(cols: u16, rows: u16) -> (u16, u16) {
    let cols = if cols == 0 {
        DEFAULT_COLS
    } else {
        cols.clamp(MIN_DIMENSION, MAX_DIMENSION)
    };
    let rows = if rows == 0 {
        DEFAULT_ROWS
    } else {
        rows.clamp(MIN_DIMENSION, MAX_DIMENSION)
    };
    (cols, rows)
}

fn reader_loop(
    mut reader: Box<dyn Read + Send>,
    mut child: Box<dyn Child + Send + Sync>,
    on_event: Channel<PtyEvent>,
    done_tx: mpsc::Sender<()>,
) {
    let mut buffer = vec![0u8; READ_CHUNK_SIZE];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                let data_base64 = STANDARD.encode(&buffer[..count]);
                if on_event
                    .send(PtyEvent::Output { data_base64 })
                    .is_err()
                {
                    // The webview channel is gone; stop the shell and exit.
                    let _ = child.kill();
                    break;
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }

    let code = match child.wait() {
        Ok(status) => Some(status.exit_code() as i32),
        Err(_) => None,
    };
    let _ = on_event.send(PtyEvent::Exit { code });
    let _ = done_tx.send(());
}

// ---------------------------------------------------------------------------
// Pure implementations (unit-testable)
// ---------------------------------------------------------------------------

pub fn pty_spawn_impl(
    state: &PtyState,
    owner_window: &str,
    cwd: &str,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<PtySpawnResult, String> {
    let cwd_path = canonical_root(cwd)?;
    let cwd_string = cwd_path.to_string_lossy().into_owned();
    let (cols, rows) = clamp_dimensions(cols, rows);
    let shell = resolve_shell();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| format!("Cannot open pseudo-terminal: {err}"))?;

    let mut command = CommandBuilder::new(&shell.program);
    for arg in &shell.args {
        command.arg(arg);
    }
    command.cwd(&cwd_path);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");

    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|err| format!("Cannot start shell {}: {err}", shell.program))?;
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|err| format!("Cannot read from pseudo-terminal: {err}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|err| format!("Cannot write to pseudo-terminal: {err}"))?;

    let killer = child.clone_killer();
    let pid = child.process_id();
    let id = format!(
        "pty-{}-{}",
        std::process::id(),
        NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed)
    );

    let (done_tx, done_rx) = mpsc::channel::<()>();
    let thread_name = format!("farledge-pty-{id}");
    let reader_thread = match thread::Builder::new()
        .name(thread_name)
        .spawn(move || reader_loop(reader, child, on_event, done_tx))
    {
        Ok(handle) => handle,
        Err(err) => {
            let mut killer = killer;
            let _ = killer.kill();
            return Err(format!("Cannot start terminal reader thread: {err}"));
        }
    };

    let session = PtySession {
        owner_window: owner_window.to_string(),
        cwd: cwd_string.clone(),
        master: Some(pair.master),
        writer: Some(writer),
        killer,
        pid,
        reader_thread: Some(reader_thread),
        done_rx: Some(done_rx),
    };
    lock_sessions(state)?.insert(id.clone(), session);

    Ok(PtySpawnResult {
        id,
        shell: shell.program,
        cwd: cwd_string,
    })
}

pub fn pty_write_impl(
    state: &PtyState,
    window_label: &str,
    id: &str,
    data: &str,
) -> Result<(), String> {
    let mut sessions = lock_sessions(state)?;
    let session = sessions
        .get_mut(id)
        .filter(|session| session.owner_window == window_label)
        .ok_or_else(|| format!("Terminal session not found: {id}"))?;
    let writer = session
        .writer
        .as_mut()
        .ok_or_else(|| "Terminal session is closed".to_string())?;
    writer
        .write_all(data.as_bytes())
        .map_err(|err| format!("Cannot write to terminal: {err}"))?;
    writer
        .flush()
        .map_err(|err| format!("Cannot flush terminal input: {err}"))
}

pub fn pty_resize_impl(
    state: &PtyState,
    window_label: &str,
    id: &str,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let (cols, rows) = clamp_dimensions(cols, rows);
    let sessions = lock_sessions(state)?;
    let session = sessions
        .get(id)
        .filter(|session| session.owner_window == window_label)
        .ok_or_else(|| format!("Terminal session not found: {id}"))?;
    let master = session
        .master
        .as_ref()
        .ok_or_else(|| "Terminal session is closed".to_string())?;
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|err| format!("Cannot resize terminal: {err}"))
}

/// Remove and shut down one session. A window can only kill its own sessions;
/// attempting to kill another window's session is rejected.
pub fn pty_kill_impl(state: &PtyState, window_label: &str, id: &str) -> Result<(), String> {
    let session = {
        let mut sessions = lock_sessions(state)?;
        match sessions.get(id) {
            None => None,
            Some(session) if session.owner_window == window_label => sessions.remove(id),
            Some(_) => return Err(format!("Terminal session not found: {id}")),
        }
    };
    // Never hold the global map lock while killing / joining the reader thread.
    if let Some(session) = session {
        shutdown_session(session);
    }
    Ok(())
}

/// Window-scoped cwd cleanup: only sessions owned by `window_label` are killed.
pub fn pty_kill_for_cwd_impl(
    state: &PtyState,
    window_label: &str,
    cwd: &str,
) -> Result<(), String> {
    let canonical = canonical_root(cwd)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| cwd.to_string());
    let removed: Vec<PtySession> = {
        let mut sessions = lock_sessions(state)?;
        let ids: Vec<String> = sessions
            .iter()
            .filter(|(_, session)| {
                session.owner_window == window_label && session.cwd == canonical
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| sessions.remove(&id))
            .collect()
    };
    for session in removed {
        shutdown_session(session);
    }
    Ok(())
}

/// Called when a native window is destroyed: removes and shuts down ONLY that
/// window's PTY sessions, leaving every other window's shells running.
pub fn cleanup_window_ptys(state: &PtyState, window_label: &str) {
    let removed: Vec<PtySession> = {
        let mut sessions = match lock_sessions(state) {
            Ok(sessions) => sessions,
            Err(_) => return,
        };
        let ids: Vec<String> = sessions
            .iter()
            .filter(|(_, session)| session.owner_window == window_label)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| sessions.remove(&id))
            .collect()
    };
    for session in removed {
        shutdown_session(session);
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn pty_spawn(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    cwd: String,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<PtySpawnResult, String> {
    pty_spawn_impl(&state, window.label(), &cwd, cols, rows, on_event)
}

#[tauri::command]
pub fn pty_write(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    id: String,
    data: String,
) -> Result<(), String> {
    pty_write_impl(&state, window.label(), &id, &data)
}

#[tauri::command]
pub fn pty_resize(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    pty_resize_impl(&state, window.label(), &id, cols, rows)
}

#[tauri::command]
pub fn pty_kill(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    id: String,
) -> Result<(), String> {
    pty_kill_impl(&state, window.label(), &id)
}

#[tauri::command]
pub fn pty_kill_for_cwd(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    cwd: String,
) -> Result<(), String> {
    pty_kill_for_cwd_impl(&state, window.label(), &cwd)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Sender;
    use std::sync::Arc;
    use tauri::ipc::InvokeResponseBody;

    #[test]
    fn clamp_dimensions_defaults_and_bounds() {
        assert_eq!(clamp_dimensions(0, 0), (80, 24));
        assert_eq!(clamp_dimensions(1, 1), (2, 2));
        assert_eq!(clamp_dimensions(80, 24), (80, 24));
        assert_eq!(clamp_dimensions(2000, 5000), (1000, 1000));
        assert_eq!(clamp_dimensions(120, 1), (120, 2));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_shell_returns_existing_login_shell() {
        use std::os::unix::fs::PermissionsExt;
        let spec = resolve_shell();
        assert!(spec.login);
        assert_eq!(spec.args, vec!["-l".to_string()]);
        let meta = std::fs::metadata(&spec.program)
            .unwrap_or_else(|err| panic!("shell {} missing: {err}", spec.program));
        assert!(meta.is_file());
        assert!(meta.permissions().mode() & 0o111 != 0);
    }

    #[test]
    fn pty_event_serializes_with_camel_case_fields() {
        let output = serde_json::to_value(PtyEvent::Output {
            data_base64: "aGk=".to_string(),
        })
        .unwrap();
        assert_eq!(
            output,
            serde_json::json!({ "type": "output", "dataBase64": "aGk=" })
        );
        let exit = serde_json::to_value(PtyEvent::Exit { code: Some(0) }).unwrap();
        assert_eq!(exit, serde_json::json!({ "type": "exit", "code": 0 }));
        let exit_none = serde_json::to_value(PtyEvent::Exit { code: None }).unwrap();
        assert_eq!(exit_none, serde_json::json!({ "type": "exit", "code": null }));
    }

    #[cfg(unix)]
    fn collect_channel() -> (Channel<PtyEvent>, Receiver<serde_json::Value>) {
        let (tx, rx) = mpsc::channel::<serde_json::Value>();
        let tx = Arc::new(Mutex::new(tx));
        let channel = Channel::new(move |body: InvokeResponseBody| {
            if let InvokeResponseBody::Json(json) = body {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) {
                    let sender: &Mutex<Sender<serde_json::Value>> = &tx;
                    if let Ok(guard) = sender.lock() {
                        let _ = guard.send(value);
                    }
                }
            }
            Ok(())
        });
        (channel, rx)
    }

    #[cfg(unix)]
    fn wait_for_output(
        rx: &Receiver<serde_json::Value>,
        predicate: impl Fn(&str) -> bool,
        timeout: Duration,
    ) -> String {
        let deadline = std::time::Instant::now() + timeout;
        let mut bytes: Vec<u8> = Vec::new();
        while std::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(value) => {
                    if value.get("type").and_then(|v| v.as_str()) == Some("output") {
                        if let Some(encoded) = value.get("dataBase64").and_then(|v| v.as_str()) {
                            let chunk = STANDARD.decode(encoded).expect("valid base64 chunk");
                            bytes.extend_from_slice(&chunk);
                            let text = String::from_utf8_lossy(&bytes).into_owned();
                            if predicate(&text) {
                                return text;
                            }
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn pty_spawn_write_utf8_resize_kill_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let (channel, rx) = collect_channel();

        let spawned = pty_spawn_impl(&state, "win-test", &cwd, 80, 24, channel).unwrap();
        assert!(!spawned.id.is_empty());
        assert_eq!(spawned.cwd, cwd);
        assert!(!spawned.shell.is_empty());

        pty_write_impl(&state, "win-test", &spawned.id, "echo FARLEDGE_PTY_OK\n").unwrap();
        pty_write_impl(&state, "win-test", &spawned.id, "echo 你好\n").unwrap();

        let output = wait_for_output(
            &rx,
            |text| text.contains("FARLEDGE_PTY_OK\r\n") && text.contains("你好"),
            Duration::from_secs(8),
        );
        assert!(
            output.contains("FARLEDGE_PTY_OK"),
            "expected marker in PTY output, got: {output:?}"
        );
        assert!(
            output.contains("你好"),
            "expected multibyte UTF-8 echo in PTY output, got: {output:?}"
        );

        pty_resize_impl(&state, "win-test", &spawned.id, 132, 43).unwrap();
        {
            let sessions = state.sessions.lock().unwrap();
            let size = sessions[&spawned.id]
                .master
                .as_ref()
                .unwrap()
                .get_size()
                .unwrap();
            assert_eq!((size.cols, size.rows), (132, 43));
        }
        // Out-of-range dimensions are clamped rather than rejected.
        pty_resize_impl(&state, "win-test", &spawned.id, 0, 0).unwrap();
        {
            let sessions = state.sessions.lock().unwrap();
            let size = sessions[&spawned.id]
                .master
                .as_ref()
                .unwrap()
                .get_size()
                .unwrap();
            assert_eq!((size.cols, size.rows), (80, 24));
        }

        pty_kill_impl(&state, "win-test", &spawned.id).unwrap();
        {
            let sessions = state.sessions.lock().unwrap();
            assert!(!sessions.contains_key(&spawned.id));
        }
        // Second kill is idempotent.
        pty_kill_impl(&state, "win-test", &spawned.id).unwrap();
        // Writes to a dead session fail cleanly.
        assert!(pty_write_impl(&state, "win-test", &spawned.id, "x").is_err());
        assert!(pty_resize_impl(&state, "win-test", &spawned.id, 80, 24).is_err());

        // The reader thread emits an Exit event once the child exits.
        let mut saw_exit = false;
        let exit_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < exit_deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(value) if value.get("type").and_then(|v| v.as_str()) == Some("exit") => {
                    saw_exit = true;
                    break;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        assert!(saw_exit, "expected an exit event after killing the shell");

        pty_kill_for_cwd_impl(&state, "win-test", &cwd).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn pty_kill_for_cwd_only_removes_matching_sessions() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let cwd_a = dir_a.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let cwd_b = dir_b.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let (channel_a, _rx_a) = collect_channel();
        let (channel_b, _rx_b) = collect_channel();

        let a = pty_spawn_impl(&state, "win-test", &cwd_a, 80, 24, channel_a).unwrap();
        let b = pty_spawn_impl(&state, "win-test", &cwd_b, 80, 24, channel_b).unwrap();

        pty_kill_for_cwd_impl(&state, "win-test", &cwd_a).unwrap();
        {
            let sessions = state.sessions.lock().unwrap();
            assert!(!sessions.contains_key(&a.id));
            assert!(sessions.contains_key(&b.id));
        }
        pty_kill_impl(&state, "win-test", &b.id).unwrap();
        assert!(state.sessions.lock().unwrap().is_empty());

        // Invalid cwd is rejected.
        let (channel_c, _rx_c) = collect_channel();
        assert!(pty_spawn_impl(&state, "win-test", "/definitely/not/a/real/dir/farledge", 80, 24, channel_c).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_window_ptys_only_kills_sessions_owned_by_destroyed_window() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let (channel_a, _rx_a) = collect_channel();
        let (channel_b, _rx_b) = collect_channel();
        let (channel_a2, _rx_a2) = collect_channel();
        let (channel_b2, _rx_b2) = collect_channel();

        // Both windows run shells in the exact same project cwd.
        let a = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a).unwrap();
        let b = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b).unwrap();
        let a2 = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a2).unwrap();
        let b2 = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b2).unwrap();

        // A window cannot kill another window's session.
        assert!(pty_kill_impl(&state, "win-a", &b.id).is_err());
        assert!(pty_kill_impl(&state, "win-a", &b2.id).is_err());
        // A window cannot write to or resize another window's session.
        assert!(pty_write_impl(&state, "win-a", &b.id, "x").is_err());
        assert!(pty_resize_impl(&state, "win-a", &b.id, 100, 30).is_err());

        // Destroying win-a cleans up both of its sessions but leaves win-b alive.
        cleanup_window_ptys(&state, "win-a");
        {
            let sessions = state.sessions.lock().unwrap();
            assert!(!sessions.contains_key(&a.id));
            assert!(!sessions.contains_key(&a2.id));
            assert!(sessions.contains_key(&b.id));
            assert!(sessions.contains_key(&b2.id));
            assert_eq!(sessions[&b.id].cwd, cwd);
        }
        // The surviving window's shell is still responsive.
        pty_write_impl(&state, "win-b", &b.id, "echo STILL_ALIVE\n").unwrap();

        // Window-scoped cwd cleanup only kills the caller's remaining sessions.
        pty_kill_for_cwd_impl(&state, "win-b", &cwd).unwrap();
        assert!(state.sessions.lock().unwrap().is_empty());

        // Cross-window ownership is also checked for cwd cleanup.
        let (channel_a3, _rx_a3) = collect_channel();
        let (channel_b3, _rx_b3) = collect_channel();
        let a3 = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a3).unwrap();
        let b3 = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b3).unwrap();
        pty_kill_for_cwd_impl(&state, "win-a", &cwd).unwrap();
        {
            let sessions = state.sessions.lock().unwrap();
            assert!(!sessions.contains_key(&a3.id));
            assert!(sessions.contains_key(&b3.id));
        }
        cleanup_window_ptys(&state, "win-b");
        assert!(state.sessions.lock().unwrap().is_empty());
    }
}
