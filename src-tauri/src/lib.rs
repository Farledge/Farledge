pub mod checkpoint;
mod commands;
pub mod history;
pub mod ipc_control;

use commands::checkpoints::{self, CheckpointState};
use commands::history::{self as history_commands, HistoryState};
use commands::media::{self, MediaRootsState};
use commands::pty::{self, PtyState};
use commands::session::SessionState;
use commands::watcher::{self, WatcherState};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(WatcherState::default())
        .manage(PtyState::default())
        .manage(MediaRootsState::default())
        .manage(CheckpointState::default())
        .manage(HistoryState::default())
        .manage(ipc_control::ControlState::default())
        .register_asynchronous_uri_scheme_protocol(media::MEDIA_SCHEME, |ctx, request, responder| {
            media::handle_media_request(ctx.app_handle(), request, responder);
        })
        .invoke_handler(tauri::generate_handler![
            commands::fs::list_dir,
            commands::fs::read_text_file,
            commands::fs::read_binary_base64,
            commands::fs::write_text_file,
            commands::fs::create_entry,
            commands::fs::rename_entry,
            commands::fs::delete_entry,
            commands::fs::trash_entry,
            commands::fs::copy_entry,
            commands::fs::import_entries,
            commands::clipboard::write_clipboard_files,
            commands::clipboard::read_clipboard_files,
            commands::watcher::watch_project,
            commands::watcher::unwatch_project,
            commands::watcher::set_watcher_ignore_patterns,
            commands::media::register_media_root,
            commands::media::unregister_media_root,
            commands::system::canonicalize_root,
            commands::system::open_external,
            commands::system::reveal_in_folder,
            commands::system::open_external_url,
            commands::git::git_status,
            commands::git::git_diff_file,
            commands::git::git_stage,
            commands::git::git_unstage,
            commands::git::git_discard,
            commands::git::git_commit,
            commands::git::git_log,
            commands::pty::pty_spawn,
            commands::pty::pty_write,
            commands::pty::pty_ack,
            commands::pty::pty_resize,
            commands::pty::pty_kill,
            commands::pty::pty_kill_for_cwd,
            commands::system::create_window,
            commands::session::session_bootstrap,
            commands::session::session_take_window_restore,
            commands::session::session_update_window,
            commands::session::session_list_workspaces,
            commands::session::session_get_workspace,
            commands::session::session_rename_workspace,
            commands::session::session_remove_workspace,
            commands::session::session_open_workspace_in_new_window,
            commands::checkpoints::checkpoint_settings,
            commands::checkpoints::checkpoint_save_settings,
            commands::checkpoints::checkpoint_overview,
            commands::checkpoints::checkpoint_set_enabled,
            commands::checkpoints::checkpoint_skip_folder,
            commands::checkpoints::checkpoint_unskip_folder,
            commands::checkpoints::checkpoint_create,
            commands::checkpoints::checkpoint_cancel,
            commands::checkpoints::checkpoint_changes,
            commands::checkpoints::checkpoint_recovery,
            commands::checkpoints::checkpoint_compare,
            commands::checkpoints::checkpoint_open_version,
            commands::checkpoints::checkpoint_restore,
            commands::checkpoints::checkpoint_dismiss_restore,
            commands::checkpoints::checkpoint_clear,
            commands::history::history_settings,
            commands::history::history_save_settings,
            commands::history::history_data_folder,
            commands::history::history_check_folder,
            commands::history::history_change_folder,
            commands::history::history_overview,
            commands::history::history_set_on,
            commands::history::history_preview,
            commands::history::history_save,
            commands::history::history_remove,
            commands::history::history_delete,
            commands::history::history_version,
            commands::history::history_plan,
            commands::history::history_restore,
            commands::history::history_dismiss_restore,
            commands::history::history_compare,
            commands::history::history_open_version,
            ipc_control::control_reply,
        ])
        .setup(|app| {
            let session_dir = app.path().app_data_dir().ok();
            if let Some(data_dir) = session_dir.clone() {
                // Saved file versions can hold private data, so they must also
                // expire for projects that are never opened again.
                std::thread::spawn(move || {
                    let limits = checkpoint::Settings::load(&data_dir).limits();
                    for (dir, err) in checkpoint::cleanup_all(&data_dir, &limits) {
                        eprintln!("[farledge] checkpoint cleanup in {}: {err}", dir.display());
                    }
                });
            }
            app.manage(SessionState::load(session_dir));
            if let Err(err) = ipc_control::start_control_server(app.handle().clone()) {
                eprintln!("[farledge] local control server unavailable: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label().to_string();
                if let Some(state) = window.try_state::<WatcherState>() {
                    watcher::cleanup_window_watchers(&state, &label);
                }
                if let Some(state) = window.try_state::<PtyState>() {
                    pty::cleanup_window_ptys(&state, &label);
                }
                if let Some(state) = window.try_state::<CheckpointState>() {
                    checkpoints::cleanup_window(&state, &label);
                    if let Some(watchers) = window.try_state::<WatcherState>() {
                        checkpoints::stop_unused_followers(&state, &watchers);
                    }
                }
                if let Some(state) = window.try_state::<HistoryState>() {
                    history_commands::cleanup_window(&state, &label);
                }
                if let Some(state) = window.try_state::<MediaRootsState>() {
                    media::cleanup_window_media_roots(&state, &label);
                }
                if let Some(state) = window.try_state::<SessionState>() {
                    let has_other_windows = window
                        .app_handle()
                        .webview_windows()
                        .keys()
                        .any(|other| other.as_str() != label.as_str());
                    state.handle_window_destroyed(&label, has_other_windows);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Farledge")
        .run(|app_handle, event| match event {
            tauri::RunEvent::Exit => {
                ipc_control::cleanup_control_socket(app_handle);
            }
            tauri::RunEvent::ExitRequested { .. } => {
                if let Some(state) = app_handle.try_state::<SessionState>() {
                    state.mark_quitting();
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                if has_visible_windows || !app_handle.webview_windows().is_empty() {
                    return;
                }
                if let Some(state) = app_handle.try_state::<SessionState>() {
                    state.reset_for_reopen();
                }
                if let Err(error) = commands::system::create_main_window(app_handle) {
                    eprintln!("[farledge] failed to recreate main window: {error}");
                }
            }
            _ => {}
        });
}
