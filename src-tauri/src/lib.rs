mod commands;
pub mod ipc_control;

use commands::media::{self, MediaRootsState};
use commands::pty::{self, PtyState};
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
            ipc_control::control_reply,
        ])
        .setup(|app| {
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
                if let Some(state) = window.try_state::<MediaRootsState>() {
                    media::cleanup_window_media_roots(&state, &label);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Farledge")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                ipc_control::cleanup_control_socket(app_handle);
            }
        });
}
