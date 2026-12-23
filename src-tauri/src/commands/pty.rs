//! Pseudo-terminal sessions for Farledge's integrated terminal.
//!
//! Sessions are spawned through `portable-pty` and stream raw output bytes as
//! base64 through a Tauri `Channel<PtyEvent>` so ordered, low-latency delivery
//! is guaranteed and multi-byte UTF-8 split across read boundaries is lossless.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use portable_pty::{
    native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize,
};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::Manager;

use super::blocking;
use super::fs::canonical_root;

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const MIN_DIMENSION: u16 = 2;
const MAX_DIMENSION: u16 = 1000;
const READ_CHUNK_SIZE: usize = 16 * 1024;
const WRITE_CHUNK_SIZE: usize = 4 * 1024;
/// Input accepted but not yet consumed by the terminal, per session.
const MAX_QUEUED_INPUT: usize = 16 * 1024 * 1024;
/// Output sent to the webview but not yet acknowledged, per session. Once reached
/// we stop reading, the PTY fills up and the program itself is made to wait.
/// Must stay well above `ACK_BATCH_BYTES` in `terminal.ts`.
const MAX_UNACKED_OUTPUT: usize = 512 * 1024;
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

/// Keeps the reader from outrunning the terminal view.
#[derive(Default)]
struct OutputFlow {
    unacked: Mutex<usize>,
    changed: Condvar,
}

impl OutputFlow {
    fn unacked(&self) -> MutexGuard<'_, usize> {
        self.unacked.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn sent(&self, bytes: usize) {
        *self.unacked() += bytes;
    }

    fn acknowledge(&self, bytes: usize) {
        let mut unacked = self.unacked();
        *unacked = unacked.saturating_sub(bytes);
        self.changed.notify_all();
    }

    /// Wait for room to send more; returns early once the session is closing.
    fn wait_for_room(&self, closing: &AtomicBool) {
        let _room = self
            .changed
            .wait_while(self.unacked(), |unacked| {
                *unacked >= MAX_UNACKED_OUTPUT && !closing.load(Ordering::SeqCst)
            })
            .unwrap_or_else(PoisonError::into_inner);
    }

    fn close(&self, closing: &AtomicBool) {
        // Set under the lock, so a reader about to wait cannot miss it.
        let _unacked = self.unacked();
        closing.store(true, Ordering::SeqCst);
        self.changed.notify_all();
    }
}

struct PtySession {
    owner_window: String,
    cwd: String,
    master: Option<Box<dyn MasterPty + Send>>,
    input_tx: Option<Sender<Vec<u8>>>,
    queued_input: Arc<AtomicUsize>,
    output_flow: Arc<OutputFlow>,
    /// Tells the reader and writer threads to stop at their next wake-up.
    closing: Arc<AtomicBool>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    /// Signalled once the reader has drained the PTY and reaped the shell.
    done_rx: Receiver<()>,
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
        shutdown_sessions(sessions);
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

/// Returns the sessions whose reader has not finished by `deadline`.
fn wait_until(sessions: Vec<PtySession>, deadline: Instant) -> Vec<PtySession> {
    sessions
        .into_iter()
        .filter(|session| {
            let remaining = deadline.saturating_duration_since(Instant::now());
            session.done_rx.recv_timeout(remaining) == Err(mpsc::RecvTimeoutError::Timeout)
        })
        .collect()
}

/// Shut sessions down together, in bounded time (at most two grace periods).
///
/// The I/O threads are deliberately not joined: a process that outlives the
/// shell (`cmd & disown`, `setsid cmd`) keeps the PTY open, so the reader sees
/// no EOF until that process exits. A leftover reader stops on the next output
/// or EOF, whichever comes first.
fn shutdown_sessions(mut sessions: Vec<PtySession>) {
    for session in &mut sessions {
        session.output_flow.close(&session.closing);
        // Ask the shell to hang up (SIGHUP on Unix, TerminateProcess on Windows).
        let _ = session.killer.kill();
        drop(session.input_tx.take());
        drop(session.master.take());
    }

    let stubborn = wait_until(sessions, Instant::now() + KILL_GRACE);
    if stubborn.is_empty() {
        return;
    }
    #[cfg(unix)]
    for session in &stubborn {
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
    wait_until(stubborn, Instant::now() + KILL_GRACE);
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
    output_flow: Arc<OutputFlow>,
    closing: Arc<AtomicBool>,
    done_tx: Sender<()>,
) {
    let mut buffer = vec![0u8; READ_CHUNK_SIZE];
    loop {
        output_flow.wait_for_room(&closing);
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                if closing.load(Ordering::SeqCst) {
                    break;
                }
                output_flow.sent(count);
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

    // Release our end of the PTY before waiting on the shell.
    drop(reader);

    let code = match child.wait() {
        Ok(status) => Some(status.exit_code() as i32),
        Err(_) => None,
    };
    let _ = on_event.send(PtyEvent::Exit { code });
    let _ = done_tx.send(());
}

/// Feeds queued input to the PTY in order. Writes block while the foreground
/// program is not reading, and so does dropping the writer (it sends EOF), which
/// is why the writer lives entirely on this thread.
fn writer_loop(
    mut writer: Box<dyn Write + Send>,
    input_rx: Receiver<Vec<u8>>,
    queued_input: Arc<AtomicUsize>,
    closing: Arc<AtomicBool>,
) {
    for data in input_rx {
        for chunk in data.chunks(WRITE_CHUNK_SIZE) {
            if closing.load(Ordering::SeqCst) {
                return;
            }
            if writer.write_all(chunk).and_then(|_| writer.flush()).is_err() {
                return;
            }
            queued_input.fetch_sub(chunk.len(), Ordering::SeqCst);
        }
    }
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
    control_socket: Option<&str>,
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
    if let Some(socket_path) = control_socket.filter(|value| !value.is_empty()) {
        // Agents launched inside this terminal automatically target this
        // Farledge instance's local control socket.
        command.env("FARLEDGE_SOCKET", socket_path);
    }

    let mut child = pair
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

    let closing = Arc::new(AtomicBool::new(false));
    let queued_input = Arc::new(AtomicUsize::new(0));
    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
    let writer_queued = queued_input.clone();
    let writer_closing = closing.clone();
    if let Err(err) = thread::Builder::new()
        .name(format!("farledge-pty-in-{id}"))
        .spawn(move || writer_loop(writer, input_rx, writer_queued, writer_closing))
    {
        let _ = child.kill();
        return Err(format!("Cannot start terminal writer thread: {err}"));
    }

    let (done_tx, done_rx) = mpsc::channel::<()>();
    let output_flow = Arc::new(OutputFlow::default());
    let reader_flow = output_flow.clone();
    let reader_closing = closing.clone();
    if let Err(err) = thread::Builder::new()
        .name(format!("farledge-pty-{id}"))
        .spawn(move || reader_loop(reader, child, on_event, reader_flow, reader_closing, done_tx))
    {
        let mut killer = killer;
        let _ = killer.kill();
        return Err(format!("Cannot start terminal reader thread: {err}"));
    }

    let session = PtySession {
        owner_window: owner_window.to_string(),
        cwd: cwd_string.clone(),
        master: Some(pair.master),
        input_tx: Some(input_tx),
        queued_input,
        output_flow,
        closing,
        killer,
        pid,
        done_rx,
    };
    lock_sessions(state)?.insert(id.clone(), session);

    Ok(PtySpawnResult {
        id,
        shell: shell.program,
        cwd: cwd_string,
    })
}

/// Queue input for the session's writer thread; never blocks on the PTY.
pub fn pty_write_impl(
    state: &PtyState,
    window_label: &str,
    id: &str,
    data: &str,
) -> Result<(), String> {
    let sessions = lock_sessions(state)?;
    let session = sessions
        .get(id)
        .filter(|session| session.owner_window == window_label)
        .ok_or_else(|| format!("Terminal session not found: {id}"))?;
    let input_tx = session
        .input_tx
        .as_ref()
        .ok_or_else(|| "Terminal session is closed".to_string())?;
    if session.queued_input.load(Ordering::SeqCst) + data.len() > MAX_QUEUED_INPUT {
        return Err("Terminal is not reading input; too much is already queued".into());
    }
    session.queued_input.fetch_add(data.len(), Ordering::SeqCst);
    input_tx
        .send(data.as_bytes().to_vec())
        .map_err(|_| "Terminal session is closed".to_string())
}

/// The view has processed `bytes` of output; let the reader send more.
pub fn pty_ack_impl(
    state: &PtyState,
    window_label: &str,
    id: &str,
    bytes: usize,
) -> Result<(), String> {
    let sessions = lock_sessions(state)?;
    let session = sessions
        .get(id)
        .filter(|session| session.owner_window == window_label)
        .ok_or_else(|| format!("Terminal session not found: {id}"))?;
    session.output_flow.acknowledge(bytes);
    Ok(())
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
    // Never hold the global map lock while waiting for shells to exit.
    shutdown_sessions(session.into_iter().collect());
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
    shutdown_sessions(removed);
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
    shutdown_sessions(removed);
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn pty_spawn(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    control: tauri::State<'_, crate::ipc_control::ControlState>,
    cwd: String,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<PtySpawnResult, String> {
    let control_socket = control.socket_path_string();
    pty_spawn_impl(
        &state,
        window.label(),
        &cwd,
        cols,
        rows,
        on_event,
        control_socket.as_deref(),
    )
}

// `pty_write` and `pty_resize` stay synchronous on purpose: the main thread
// delivers them in call order, while the blocking pool could reorder keystrokes.
// Neither blocks: writes are only queued here.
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
pub fn pty_ack(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PtyState>,
    id: String,
    bytes: usize,
) -> Result<(), String> {
    pty_ack_impl(&state, window.label(), &id, bytes)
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
pub async fn pty_kill(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    blocking(move || pty_kill_impl(&window.state::<PtyState>(), window.label(), &id)).await
}

#[tauri::command]
pub async fn pty_kill_for_cwd(window: tauri::WebviewWindow, cwd: String) -> Result<(), String> {
    blocking(move || pty_kill_for_cwd_impl(&window.state::<PtyState>(), window.label(), &cwd)).await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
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

    #[cfg(unix)]
    #[test]
    fn pty_spawn_injects_control_socket_env() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let (channel, rx) = collect_channel();
        let socket = "/tmp/farledge-test/control.sock";
        let spawned =
            pty_spawn_impl(&state, "win-test", &cwd, 80, 24, channel, Some(socket)).unwrap();
        pty_write_impl(
            &state,
            "win-test",
            &spawned.id,
            "printf 'SOCKET=%s\\n' \"$FARLEDGE_SOCKET\"\n",
        )
        .unwrap();
        let output = wait_for_output(
            &rx,
            |text| text.contains(&format!("SOCKET={socket}")),
            Duration::from_secs(8),
        );
        assert!(
            output.contains(&format!("SOCKET={socket}")),
            "expected FARLEDGE_SOCKET in PTY output, got: {output:?}"
        );
        pty_kill_impl(&state, "win-test", &spawned.id).unwrap();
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

        let spawned = pty_spawn_impl(&state, "win-test", &cwd, 80, 24, channel, None).unwrap();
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
    fn closing_does_not_wait_for_processes_that_outlive_the_shell() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        // The subshell ignores SIGHUP and keeps the PTY open after the shell dies.
        let command = "(trap '' HUP; echo HOLDER_$((40+2)); exec sleep 6) &\n";
        let mut receivers = Vec::new();
        for _ in 0..3 {
            let (channel, rx) = collect_channel();
            let spawned = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel, None).unwrap();
            pty_write_impl(&state, "win-a", &spawned.id, command).unwrap();
            let output =
                wait_for_output(&rx, |text| text.contains("HOLDER_42"), Duration::from_secs(8));
            assert!(output.contains("HOLDER_42"), "got: {output:?}");
            receivers.push(rx);
        }

        // Window teardown runs on the main thread and must stay bounded overall,
        // not per session.
        let started = Instant::now();
        cleanup_window_ptys(&state, "win-a");
        assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
        assert!(state.sessions.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn large_input_to_a_busy_program_does_not_block_and_keeps_order() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let (channel, rx) = collect_channel();
        let spawned = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel, None).unwrap();
        let write = |data: &str| pty_write_impl(&state, "win-a", &spawned.id, data);

        // Ignore input for a while, then consume exactly what was sent.
        let lines: Vec<String> = (0..20_000).map(|n| format!("line-{n:06}\n")).collect();
        let total: usize = lines.iter().map(String::len).sum();
        write(&format!(
            "stty raw -echo; echo READY_$((40+2)); sleep 1; head -c {total} > got.txt; stty sane; echo DONE_$((40+2))\n"
        ))
        .unwrap();
        let output = wait_for_output(&rx, |text| text.contains("READY_42"), Duration::from_secs(8));
        assert!(output.contains("READY_42"), "got: {output:?}");

        let started = Instant::now();
        for batch in lines.chunks(500) {
            write(&batch.concat()).unwrap();
        }
        pty_resize_impl(&state, "win-a", &spawned.id, 100, 30).unwrap();
        assert!(started.elapsed() < Duration::from_millis(500), "{:?}", started.elapsed());

        let output = wait_for_output(&rx, |text| text.contains("DONE_42"), Duration::from_secs(10));
        assert!(output.contains("DONE_42"), "got: {output:?}");
        assert_eq!(std::fs::read_to_string(dir.path().join("got.txt")).unwrap(), lines.concat());

        // Closing with input still stuck in the queue is bounded too, and the
        // queue refuses to grow without limit.
        write("stty raw -echo; echo BUSY_$((40+2)); sleep 6\n").unwrap();
        let output = wait_for_output(&rx, |text| text.contains("BUSY_42"), Duration::from_secs(8));
        assert!(output.contains("BUSY_42"), "got: {output:?}");
        write(&"x".repeat(MAX_QUEUED_INPUT - 1024)).unwrap();
        assert!(write(&"x".repeat(MAX_QUEUED_INPUT / 2)).is_err());
        let started = Instant::now();
        pty_kill_impl(&state, "win-a", &spawned.id).unwrap();
        assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn output_waits_for_acknowledgement() {
        const TOTAL: usize = 3_000_000;
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let state = PtyState::default();
        let command = format!("head -c {TOTAL} /dev/zero | tr '\\0' x; echo DONE_$((40+2))\n");
        let received = |rx: &Receiver<serde_json::Value>, quiet: Duration| -> Vec<u8> {
            let mut bytes = Vec::new();
            while let Ok(value) = rx.recv_timeout(quiet) {
                if let Some(encoded) = value.get("dataBase64").and_then(|v| v.as_str()) {
                    bytes.extend(STANDARD.decode(encoded).unwrap());
                }
            }
            bytes
        };

        let (channel, rx) = collect_channel();
        let spawned = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel, None).unwrap();
        pty_write_impl(&state, "win-a", &spawned.id, &command).unwrap();

        // Nobody acknowledges: the reader stops at the limit.
        let mut output = received(&rx, Duration::from_millis(1500));
        assert!(output.len() >= MAX_UNACKED_OUTPUT, "{}", output.len());
        assert!(output.len() < MAX_UNACKED_OUTPUT + READ_CHUNK_SIZE, "{}", output.len());
        assert!(pty_ack_impl(&state, "win-b", &spawned.id, output.len()).is_err());

        // Acknowledging releases the rest, complete.
        let mut acked = 0;
        let deadline = Instant::now() + Duration::from_secs(20);
        while !output.ends_with(b"DONE_42\r\n") && Instant::now() < deadline {
            pty_ack_impl(&state, "win-a", &spawned.id, output.len() - acked).unwrap();
            acked = output.len();
            output.extend(received(&rx, Duration::from_millis(100)));
            if String::from_utf8_lossy(&output[output.len().saturating_sub(4096)..])
                .contains("DONE_42\r\n")
            {
                break;
            }
        }
        let printed = output.iter().filter(|byte| **byte == b'x').count();
        assert!((TOTAL..TOTAL + 100).contains(&printed), "{printed}");

        // Closing a session that is stuck waiting stays prompt.
        let (channel, rx) = collect_channel();
        let stuck = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel, None).unwrap();
        pty_write_impl(&state, "win-a", &stuck.id, &command).unwrap();
        assert!(received(&rx, Duration::from_millis(1500)).len() >= MAX_UNACKED_OUTPUT);
        let started = Instant::now();
        pty_kill_impl(&state, "win-a", &stuck.id).unwrap();
        assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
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

        let a = pty_spawn_impl(&state, "win-test", &cwd_a, 80, 24, channel_a, None).unwrap();
        let b = pty_spawn_impl(&state, "win-test", &cwd_b, 80, 24, channel_b, None).unwrap();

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
        assert!(pty_spawn_impl(&state, "win-test", "/definitely/not/a/real/dir/farledge", 80, 24, channel_c, None).is_err());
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
        let a = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a, None).unwrap();
        let b = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b, None).unwrap();
        let a2 = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a2, None).unwrap();
        let b2 = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b2, None).unwrap();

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
        let a3 = pty_spawn_impl(&state, "win-a", &cwd, 80, 24, channel_a3, None).unwrap();
        let b3 = pty_spawn_impl(&state, "win-b", &cwd, 80, 24, channel_b3, None).unwrap();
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
