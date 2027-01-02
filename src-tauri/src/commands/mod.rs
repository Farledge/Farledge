pub mod checkpoints;
pub mod clipboard;
pub mod fs;
pub mod git;
pub mod history;
pub mod media;
pub mod pty;
pub mod session;
pub mod system;
pub mod watcher;

/// Run blocking work on Tauri's blocking pool. Synchronous commands execute on
/// the main thread, so anything touching disk or processes goes through here.
pub(crate) async fn blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| format!("Background task failed: {err}"))?
}
