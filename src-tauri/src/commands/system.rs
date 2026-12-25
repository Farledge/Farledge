//! Small system-integration commands.
//!
//! Opening a file or revealing it in the OS file manager is routed through
//! Rust so the path is validated against the project root first; the webview
//! itself is not granted an opener scope.

use std::sync::atomic::{AtomicU64, Ordering};

use tauri::window::Color;
use tauri::{AppHandle, Theme, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use super::blocking;
use super::fs::{canonical_root, resolve_existing};

static NEXT_WINDOW_ID: AtomicU64 = AtomicU64::new(1);

/// Percent-encode a UTF-8 string for use in a URL query value (RFC 3986
/// unreserved characters are kept; spaces become %20, `#`, `&`, `?`, `%` and
/// all non-ASCII bytes are escaped).
pub fn percent_encode(value: &str) -> String {
    fn hex(byte: u8) -> char {
        match byte {
            0..=9 => (b'0' + byte) as char,
            _ => (b'A' + (byte - 10)) as char,
        }
    }
    let mut encoded = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                encoded.push('%');
                encoded.push(hex(byte >> 4));
                encoded.push(hex(byte & 0x0f));
            }
        }
    }
    encoded
}

/// Compute the window title and `WebviewUrl::App` path for a new window.
/// An explicit `New Window` request starts blank (`?window=new`) so it never
/// triggers a session restore; `initial_root` opens `?project=<encoded>`.
pub fn project_window_target(initial_root: Option<&str>) -> Result<(String, String), String> {
    match initial_root {
        None => Ok(("Farledge".to_string(), "index.html?window=new".to_string())),
        Some(raw) => {
            let canonical = canonical_root(raw)?;
            let canonical_string = canonical.to_string_lossy().into_owned();
            let name = canonical
                .file_name()
                .map(|value| value.to_string_lossy().into_owned())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| canonical_string.clone());
            let title = format!("Farledge — {name}");
            let url = format!("index.html?project={}", percent_encode(&canonical_string));
            Ok((title, url))
        }
    }
}

pub fn next_window_label() -> String {
    format!("win-{}", NEXT_WINDOW_ID.fetch_add(1, Ordering::Relaxed))
}

#[tauri::command]
pub async fn canonicalize_root(path: String) -> Result<String, String> {
    blocking(move || Ok(canonical_root(&path)?.to_string_lossy().into_owned())).await
}

#[tauri::command]
pub fn open_external(app: AppHandle, root: String, path: String) -> Result<(), String> {
    let root_path = canonical_root(&root)?;
    let target = resolve_existing(&root_path, &path)?;
    app.opener()
        .open_path(target.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|err| format!("Cannot open file: {err}"))
}

#[tauri::command]
pub fn reveal_in_folder(app: AppHandle, root: String, path: String) -> Result<(), String> {
    let root_path = canonical_root(&root)?;
    let target = resolve_existing(&root_path, &path)?;
    app.opener()
        .reveal_item_in_dir(target)
        .map_err(|err| format!("Cannot reveal file: {err}"))
}

#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let allowed = trimmed.starts_with("https://")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("mailto:");
    if !allowed {
        return Err("Only http, https and mailto links can be opened".into());
    }
    app.opener()
        .open_url(trimmed.to_string(), None::<&str>)
        .map_err(|err| format!("Cannot open link: {err}"))
}

fn build_app_window(
    app: &AppHandle,
    label: &str,
    title: String,
    url_path: String,
) -> Result<(), String> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(url_path.into()))
        .title(title)
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 600.0)
        .background_color(Color(12, 13, 16, 255))
        .theme(Some(Theme::Dark))
        .build()
        .map_err(|err| format!("Cannot create window: {err}"))?;
    Ok(())
}

/// Open a new `win-*` window with its own Cordis + React runtime.
pub fn create_app_window(
    app: &AppHandle,
    title: String,
    url_path: String,
) -> Result<String, String> {
    let label = next_window_label();
    build_app_window(app, &label, title, url_path)?;
    Ok(label)
}

/// Recreate the original `main` window (used when macOS reopens the app).
pub fn create_main_window(app: &AppHandle) -> Result<String, String> {
    build_app_window(
        app,
        "main",
        "Farledge".to_string(),
        "index.html".to_string(),
    )?;
    Ok("main".to_string())
}

/// Open a new native Tauri window with its own Cordis + React runtime.
/// Optionally starts with a project (validated + query-encoded) already open.
/// Must stay async: building a window in a sync command deadlocks on Windows.
#[tauri::command]
pub async fn create_window(app: AppHandle, initial_root: Option<String>) -> Result<String, String> {
    let (title, url_path) = project_window_target(initial_root.as_deref())?;
    create_app_window(&app, title, url_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn percent_decode(value: &str) -> String {
        let bytes = value.as_bytes();
        let mut out: Vec<u8> = Vec::new();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] == b'%' && index + 2 < bytes.len() {
                let hi = (bytes[index + 1] as char).to_digit(16).unwrap() as u8;
                let lo = (bytes[index + 2] as char).to_digit(16).unwrap() as u8;
                out.push((hi << 4) | lo);
                index += 3;
            } else {
                out.push(bytes[index]);
                index += 1;
            }
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn percent_encode_handles_spaces_hash_ampersand_and_unicode() {
        assert_eq!(percent_encode("plain-name_1.0~"), "plain-name_1.0~");
        assert_eq!(percent_encode("a b"), "a%20b");
        assert_eq!(percent_encode("a#b&c?d=e%f"), "a%23b%26c%3Fd%3De%25f");
        assert_eq!(percent_encode("中文 / 你好"), "%E4%B8%AD%E6%96%87%20%2F%20%E4%BD%A0%E5%A5%BD");
        for sample in ["plain", "a b", "a#b&c?d=e%f", "中文 / 你好", "/Users/me/My #1 & 项目?"] {
            assert_eq!(percent_decode(&percent_encode(sample)), sample);
        }
    }

    #[test]
    fn project_window_target_encodes_query_and_builds_title() {
        let (title, url) = project_window_target(None).unwrap();
        assert_eq!(title, "Farledge");
        assert_eq!(url, "index.html?window=new");

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj #1 & 中文 ?");
        std::fs::create_dir(&root).unwrap();
        let canonical = root.canonicalize().unwrap().to_string_lossy().into_owned();

        let (title, url) = project_window_target(Some(root.to_str().unwrap())).unwrap();
        assert_eq!(title, "Farledge — proj #1 & 中文 ?");
        assert!(url.starts_with("index.html?project="));
        let encoded = url.strip_prefix("index.html?project=").unwrap();
        assert!(!encoded.contains(' '));
        assert!(!encoded.contains('#'));
        assert!(!encoded.contains('&'));
        assert!(!encoded.contains('?'));
        assert!(encoded.contains("%23"));
        assert!(encoded.contains("%26"));
        assert!(encoded.contains("%E4%B8%AD%E6%96%87"));
        assert_eq!(percent_decode(encoded), canonical);
    }

    #[test]
    fn project_window_target_rejects_missing_or_non_directory_roots() {
        assert!(project_window_target(Some("/definitely/not/a/real/farledge/path")).is_err());
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file.txt");
        std::fs::write(&file, "x").unwrap();
        assert!(project_window_target(Some(file.to_str().unwrap())).is_err());
    }

    #[test]
    fn window_labels_are_unique() {
        let first = next_window_label();
        let second = next_window_label();
        assert!(first.starts_with("win-"));
        assert!(second.starts_with("win-"));
        assert_ne!(first, second);
    }
}
