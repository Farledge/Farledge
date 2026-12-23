//! Secure streaming protocol for media and PDF previews.
//!
//! `farledge-media://localhost/stream?root=…&path=…` (or the
//! `http://farledge-media.localhost/stream` form on Windows) only serves
//! files inside canonical project roots that a live window has registered,
//! with symlink-safe confinement and an explicit media/PDF extension allowlist.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::http::response::Builder;
use tauri::http::{header, Method, Request, Response, StatusCode, Uri};
use tauri::{AppHandle, Manager, Runtime, State, UriSchemeResponder, WebviewWindow};

use super::fs::{canonical_root, mime_for_extension, resolve_existing};

pub const MEDIA_SCHEME: &str = "farledge-media";
pub const MEDIA_PATH: &str = "/stream";

/// Largest single byte range served from disk (keeps memory flat for huge videos).
pub const MAX_RANGE_CHUNK: u64 = 2 * 1024 * 1024;
/// Largest non-Range GET served directly; bigger files must use Range requests.
pub const MAX_DIRECT_BYTES: u64 = 64 * 1024 * 1024;

const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"];
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "webm", "mov", "mkv", "avi"];
const DOCUMENT_EXTENSIONS: &[&str] = &["pdf"];

const APP_ORIGINS: &[&str] = &["http://localhost:1420", "tauri://localhost", "http://tauri.localhost"];
const EXPOSE_HEADERS: &str = "Content-Length, Content-Range, Accept-Ranges, Content-Type";

#[derive(Default)]
pub struct MediaRootsState {
    roots: Mutex<HashMap<String, HashSet<PathBuf>>>,
}

impl MediaRootsState {
    pub fn register(&self, window_label: &str, root: PathBuf) {
        let mut guard = self.roots.lock().unwrap_or_else(|err| err.into_inner());
        guard
            .entry(window_label.to_string())
            .or_default()
            .insert(root);
    }

    pub fn unregister(&self, window_label: &str, root: &Path) {
        let mut guard = self.roots.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(roots) = guard.get_mut(window_label) {
            roots.remove(root);
            if roots.is_empty() {
                guard.remove(window_label);
            }
        }
    }

    pub fn cleanup_window(&self, window_label: &str) {
        let mut guard = self.roots.lock().unwrap_or_else(|err| err.into_inner());
        guard.remove(window_label);
    }

    /// True while any live window has this canonical root registered.
    pub fn contains_root(&self, root: &Path) -> bool {
        let guard = self.roots.lock().unwrap_or_else(|err| err.into_inner());
        guard.values().any(|roots| roots.contains(root))
    }
}

pub fn cleanup_window_media_roots(state: &MediaRootsState, window_label: &str) {
    state.cleanup_window(window_label);
}

#[tauri::command]
pub fn register_media_root(
    window: WebviewWindow,
    state: State<'_, MediaRootsState>,
    root: String,
) -> Result<String, String> {
    let canonical = canonical_root(&root)?;
    if !canonical.is_dir() {
        return Err("Project root is not a directory".into());
    }
    let canonical_string = canonical.to_string_lossy().into_owned();
    state.register(window.label(), canonical);
    Ok(canonical_string)
}

#[tauri::command]
pub fn unregister_media_root(
    window: WebviewWindow,
    state: State<'_, MediaRootsState>,
    root: String,
) -> Result<(), String> {
    let canonical = canonical_root(&root).unwrap_or_else(|_| PathBuf::from(&root));
    state.unregister(window.label(), &canonical);
    let raw = PathBuf::from(&root);
    if raw != canonical {
        state.unregister(window.label(), &raw);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Query decoding
// ---------------------------------------------------------------------------

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Decode `%XX` escapes only. A literal `+` stays `+` (paths may contain plus
/// signs; `encodeURIComponent` encodes spaces as `%20`).
pub fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1])?;
            let low = hex_value(bytes[index + 2])?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Read one percent-encoded query parameter; malformed escapes return `None`.
pub fn decode_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (name, value) = match pair.split_once('=') {
            Some(parts) => parts,
            None => (pair, ""),
        };
        if name == key {
            return percent_decode(value);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Byte ranges
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    /// Inclusive first byte offset.
    pub start: u64,
    /// Inclusive last byte offset.
    pub end: u64,
}

impl ByteRange {
    pub fn len(self) -> u64 {
        self.end - self.start + 1
    }
}

/// Parse a single `Range: bytes=…` request against a file of `total` bytes.
/// Closed, open-ended and suffix ranges are supported; every returned range
/// is capped to `MAX_RANGE_CHUNK` bytes.
pub fn parse_byte_range(header: &str, total: u64) -> Option<ByteRange> {
    if total == 0 {
        return None;
    }
    let trimmed = header.trim();
    let prefix = trimmed.get(..6)?;
    if !prefix.eq_ignore_ascii_case("bytes=") {
        return None;
    }
    let rest = &trimmed[6..];
    if rest.is_empty() || rest.contains(',') {
        return None;
    }
    let (start_part, end_part) = rest.split_once('-')?;

    if start_part.is_empty() {
        // Suffix range: last N bytes, capped to keep reads bounded.
        let suffix: u64 = end_part.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let length = suffix.min(total).min(MAX_RANGE_CHUNK);
        return Some(ByteRange {
            start: total - length,
            end: total - 1,
        });
    }

    let start: u64 = start_part.parse().ok()?;
    if start >= total {
        return None;
    }
    let max_end = start
        .saturating_add(MAX_RANGE_CHUNK - 1)
        .min(total - 1);
    let end = if end_part.is_empty() {
        max_end
    } else {
        let requested_end: u64 = end_part.parse().ok()?;
        if requested_end < start {
            return None;
        }
        requested_end.min(total - 1).min(max_end)
    };
    Some(ByteRange { start, end })
}

// ---------------------------------------------------------------------------
// Authorization & MIME
// ---------------------------------------------------------------------------

pub fn is_allowed_media_extension(extension: &str) -> bool {
    let lower = extension.trim_start_matches('.').to_ascii_lowercase();
    AUDIO_EXTENSIONS.contains(&lower.as_str())
        || VIDEO_EXTENSIONS.contains(&lower.as_str())
        || DOCUMENT_EXTENSIONS.contains(&lower.as_str())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaAccessError {
    Forbidden,
    NotFound,
}

impl MediaAccessError {
    fn status(self) -> StatusCode {
        match self {
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::NotFound => StatusCode::NOT_FOUND,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Forbidden => "Forbidden",
            Self::NotFound => "Not found",
        }
    }
}

/// Resolve and authorize a media path against the registered project roots.
pub fn authorize_media_path(
    state: &MediaRootsState,
    root: &str,
    path: &str,
) -> Result<PathBuf, MediaAccessError> {
    let root_path = canonical_root(root).map_err(|_| MediaAccessError::Forbidden)?;
    if !state.contains_root(&root_path) {
        return Err(MediaAccessError::Forbidden);
    }
    let target = resolve_existing(&root_path, path).map_err(|err| {
        if err.to_ascii_lowercase().contains("not found") {
            MediaAccessError::NotFound
        } else {
            MediaAccessError::Forbidden
        }
    })?;
    let metadata = std::fs::metadata(&target).map_err(|_| MediaAccessError::NotFound)?;
    if !metadata.is_file() {
        return Err(MediaAccessError::Forbidden);
    }
    let extension = target
        .extension()
        .map(|ext| ext.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !is_allowed_media_extension(&extension) {
        return Err(MediaAccessError::Forbidden);
    }
    Ok(target)
}

fn allowed_origin(origin: Option<&str>) -> Option<&str> {
    origin.filter(|value| APP_ORIGINS.contains(value))
}

// ---------------------------------------------------------------------------
// HTTP response
// ---------------------------------------------------------------------------

fn base_builder(status: StatusCode, origin: Option<&str>) -> Builder {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes");
    if let Some(origin) = allowed_origin(origin) {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::VARY, "Origin")
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSE_HEADERS);
    }
    builder
}

fn text_response(status: StatusCode, origin: Option<&str>, message: &str) -> Response<Vec<u8>> {
    base_builder(status, origin)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn read_range(path: &Path, start: u64, length: u64) -> std::io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut buffer = vec![0u8; length as usize];
    file.read_exact(&mut buffer)?;
    Ok(buffer)
}

fn build_media_response(
    state: &MediaRootsState,
    method: &Method,
    uri: &Uri,
    range_header: Option<&str>,
    origin: Option<&str>,
) -> Response<Vec<u8>> {
    if method == Method::OPTIONS {
        let mut builder = base_builder(StatusCode::NO_CONTENT, origin)
            .header(header::ALLOW, "GET, HEAD, OPTIONS");
        if allowed_origin(origin).is_some() {
            builder = builder
                .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
                .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
                .header(header::ACCESS_CONTROL_MAX_AGE, "600");
        }
        return builder.body(Vec::new()).unwrap_or_else(|_| Response::new(Vec::new()));
    }

    if method != Method::GET && method != Method::HEAD {
        return base_builder(StatusCode::METHOD_NOT_ALLOWED, origin)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::ALLOW, "GET, HEAD, OPTIONS")
            .body(b"Method Not Allowed".to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    if uri.path() != MEDIA_PATH {
        return text_response(StatusCode::NOT_FOUND, origin, "Not found");
    }

    let query = uri.query().unwrap_or("");
    let (Some(root), Some(path)) = (
        decode_query_param(query, "root"),
        decode_query_param(query, "path"),
    ) else {
        return text_response(StatusCode::BAD_REQUEST, origin, "Missing or invalid root/path");
    };

    let target = match authorize_media_path(state, &root, &path) {
        Ok(target) => target,
        Err(err) => return text_response(err.status(), origin, err.message()),
    };
    let metadata = match std::fs::metadata(&target) {
        Ok(metadata) => metadata,
        Err(_) => return text_response(StatusCode::NOT_FOUND, origin, "Not found"),
    };
    let total = metadata.len();
    let extension = target
        .extension()
        .map(|ext| ext.to_string_lossy().into_owned());
    let mime = mime_for_extension(extension.as_deref());
    let is_head = method == Method::HEAD;

    if let Some(range_value) = range_header {
        let Some(range) = parse_byte_range(range_value, total) else {
            return base_builder(StatusCode::RANGE_NOT_SATISFIABLE, origin)
                .header(header::CONTENT_TYPE, mime)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        };
        let length = range.len();
        let body = if is_head {
            Vec::new()
        } else {
            match read_range(&target, range.start, length) {
                Ok(bytes) => bytes,
                Err(_) => {
                    return text_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        origin,
                        "Could not read file",
                    )
                }
            }
        };
        return base_builder(StatusCode::PARTIAL_CONTENT, origin)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, length.to_string())
            .header(
                header::CONTENT_RANGE,
                format!("bytes {}-{}/{}", range.start, range.end, total),
            )
            .body(body)
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    if total > MAX_DIRECT_BYTES {
        return text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            origin,
            "File is too large for a direct response; use a Range request",
        );
    }

    let body = if is_head {
        Vec::new()
    } else {
        match std::fs::read(&target) {
            Ok(bytes) => bytes,
            Err(_) => {
                return text_response(StatusCode::INTERNAL_SERVER_ERROR, origin, "Could not read file")
            }
        }
    };
    base_builder(StatusCode::OK, origin)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, total.to_string())
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Asynchronous URI-scheme entry point: disk IO runs on Tauri's blocking pool.
pub fn handle_media_request<R: Runtime>(
    app: &AppHandle<R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = app.clone();
    let method = request.method().clone();
    let uri = request.uri().clone();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<MediaRootsState>();
        let response = build_media_response(
            &state,
            &method,
            &uri,
            range_header.as_deref(),
            origin.as_deref(),
        );
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write_file(dir: &Path, relative: &str, bytes: &[u8]) {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn decode_query_param_handles_spaces_unicode_plus_and_invalid_escapes() {
        let query = "root=%2Ftmp%2FMy%20Project&path=sub%2F%E4%B8%AD%E6%96%87%20file%2Bname.mp4&empty=";
        assert_eq!(
            decode_query_param(query, "root").as_deref(),
            Some("/tmp/My Project")
        );
        assert_eq!(
            decode_query_param(query, "path").as_deref(),
            Some("sub/中文 file+name.mp4")
        );
        assert_eq!(decode_query_param(query, "empty").as_deref(), Some(""));
        assert_eq!(decode_query_param(query, "missing"), None);
        // A literal `+` is not turned into a space.
        assert_eq!(decode_query_param("path=a+b", "path").as_deref(), Some("a+b"));
        // Malformed escapes and invalid UTF-8 are rejected.
        assert_eq!(decode_query_param("path=%ZZ", "path"), None);
        assert_eq!(decode_query_param("path=%2", "path"), None);
        assert_eq!(decode_query_param("path=%FF", "path"), None);
    }

    #[test]
    fn parse_byte_range_handles_closed_open_suffix_and_invalid_ranges() {
        assert_eq!(
            parse_byte_range("bytes=0-499", 1000),
            Some(ByteRange { start: 0, end: 499 })
        );
        assert_eq!(ByteRange { start: 0, end: 499 }.len(), 500);
        assert_eq!(
            parse_byte_range("bytes=500-999", 1000),
            Some(ByteRange { start: 500, end: 999 })
        );
        assert_eq!(
            parse_byte_range("bytes=0-9999", 1000),
            Some(ByteRange { start: 0, end: 999 })
        );

        // Open-ended and overlong ranges are capped to MAX_RANGE_CHUNK.
        assert_eq!(
            parse_byte_range("bytes=0-", 1000),
            Some(ByteRange { start: 0, end: 999 })
        );
        let big = 10 * 1024 * 1024;
        assert_eq!(
            parse_byte_range("bytes=0-", big),
            Some(ByteRange {
                start: 0,
                end: MAX_RANGE_CHUNK - 1
            })
        );
        assert_eq!(
            parse_byte_range("bytes=0-99999999", big),
            Some(ByteRange {
                start: 0,
                end: MAX_RANGE_CHUNK - 1
            })
        );
        assert_eq!(
            parse_byte_range(&format!("bytes={}-", big - 1), big),
            Some(ByteRange {
                start: big - 1,
                end: big - 1
            })
        );

        // Suffix ranges.
        assert_eq!(
            parse_byte_range("bytes=-500", 1000),
            Some(ByteRange { start: 500, end: 999 })
        );
        assert_eq!(
            parse_byte_range("bytes=-5000", 1000),
            Some(ByteRange { start: 0, end: 999 })
        );

        // Invalid, out-of-bounds and empty files.
        assert_eq!(parse_byte_range("items=0-10", 1000), None);
        assert_eq!(parse_byte_range("bytes=abc-def", 1000), None);
        assert_eq!(parse_byte_range("bytes=10-5", 1000), None);
        assert_eq!(parse_byte_range("bytes=1000-", 1000), None);
        assert_eq!(parse_byte_range("bytes=1000-1001", 1000), None);
        assert_eq!(parse_byte_range("bytes=-", 1000), None);
        assert_eq!(parse_byte_range("bytes=-0", 1000), None);
        assert_eq!(parse_byte_range("bytes=0-10,20-30", 1000), None);
        assert_eq!(parse_byte_range("bytes=0-", 0), None);
        assert_eq!(parse_byte_range("bytes=-10", 0), None);
    }

    #[test]
    fn media_extension_allowlist_and_mime_mapping() {
        for ext in [
            "mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "mp4", "m4v", "webm", "mov", "mkv",
            "avi", "pdf", "MP3", ".pdf",
        ] {
            assert!(is_allowed_media_extension(ext), "{ext} should be allowed");
        }
        for ext in ["", "ts", "env", "html", "svg", "png", "zip", "exe", "json"] {
            assert!(!is_allowed_media_extension(ext), "{ext} should be rejected");
        }
        assert_eq!(mime_for_extension(Some("mp3")), "audio/mpeg");
        assert_eq!(mime_for_extension(Some("MP4")), "video/mp4");
        assert_eq!(mime_for_extension(Some("pdf")), "application/pdf");
        assert_eq!(mime_for_extension(Some("png")), "image/png");
        assert_eq!(mime_for_extension(Some("svg")), "image/svg+xml");
        assert_eq!(mime_for_extension(None), "application/octet-stream");
        assert_eq!(mime_for_extension(Some("unknown")), "application/octet-stream");
    }

    #[test]
    fn only_known_app_origins_are_echoed() {
        assert_eq!(
            allowed_origin(Some("http://localhost:1420")),
            Some("http://localhost:1420")
        );
        assert_eq!(allowed_origin(Some("tauri://localhost")), Some("tauri://localhost"));
        assert_eq!(
            allowed_origin(Some("http://tauri.localhost")),
            Some("http://tauri.localhost")
        );
        assert_eq!(allowed_origin(Some("https://evil.example")), None);
        assert_eq!(allowed_origin(Some("*")), None);
        assert_eq!(allowed_origin(None), None);
    }

    #[test]
    fn authorization_requires_registered_root_and_allowed_extension() {
        let dir = tempfile::tempdir().unwrap();
        write_file(dir.path(), "clip.mp4", b"video bytes");
        write_file(dir.path(), "notes.ts", b"const secret = 1");
        write_file(dir.path(), ".env", b"SECRET=1");
        let root = dir.path().canonicalize().unwrap();
        let root_str = root.to_string_lossy().into_owned();
        let state = MediaRootsState::default();

        // Unregistered roots are rejected.
        assert_eq!(
            authorize_media_path(&state, &root_str, &format!("{root_str}/clip.mp4")),
            Err(MediaAccessError::Forbidden)
        );

        state.register("main", root.clone());
        assert_eq!(
            authorize_media_path(&state, &root_str, &format!("{root_str}/clip.mp4")),
            Ok(root.join("clip.mp4"))
        );
        assert_eq!(
            authorize_media_path(&state, &root_str, "clip.mp4"),
            Ok(root.join("clip.mp4"))
        );

        // Disallowed extensions are rejected even inside a registered root.
        assert_eq!(
            authorize_media_path(&state, &root_str, "notes.ts"),
            Err(MediaAccessError::Forbidden)
        );
        assert_eq!(
            authorize_media_path(&state, &root_str, ".env"),
            Err(MediaAccessError::Forbidden)
        );
        assert_eq!(
            authorize_media_path(&state, &root_str, "missing.mp4"),
            Err(MediaAccessError::NotFound)
        );
        assert!(authorize_media_path(&state, &root_str, "../outside.mp4").is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outer = tempfile::tempdir().unwrap();
            fs::write(outer.path().join("secret.mp4"), b"outside").unwrap();
            symlink(outer.path().join("secret.mp4"), root.join("escape.mp4")).unwrap();
            assert_eq!(
                authorize_media_path(&state, &root_str, "escape.mp4"),
                Err(MediaAccessError::Forbidden)
            );
        }
    }

    #[test]
    fn window_root_registration_is_scoped_and_cleaned_up() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let state = MediaRootsState::default();
        state.register("main", root.clone());
        assert!(state.contains_root(&root));

        state.register("win-1", root.clone());
        state.unregister("main", &root);
        // Still registered for win-1.
        assert!(state.contains_root(&root));

        state.unregister("main", &root);
        assert!(state.contains_root(&root));
        cleanup_window_media_roots(&state, "win-1");
        assert!(!state.contains_root(&root));
    }

    fn stream_uri(root: &str, path: &str) -> Uri {
        format!(
            "/stream?root={}&path={}",
            crate::commands::system::percent_encode(root),
            crate::commands::system::percent_encode(path)
        )
        .parse::<Uri>()
        .unwrap()
    }

    fn header_str<'a>(response: &'a Response<Vec<u8>>, name: header::HeaderName) -> Option<&'a str> {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    }

    struct MediaFixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        root_str: String,
        state: MediaRootsState,
    }

    fn media_fixture() -> MediaFixture {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("clip.mp4"), b"0123456789").unwrap();
        let root = dir.path().canonicalize().unwrap();
        let root_str = root.to_string_lossy().into_owned();
        let state = MediaRootsState::default();
        state.register("main", root.clone());
        MediaFixture {
            _dir: dir,
            root,
            root_str,
            state,
        }
    }

    #[test]
    fn get_without_range_returns_full_file() {
        let f = media_fixture();
        let response = build_media_response(
            &f.state,
            &Method::GET,
            &stream_uri(&f.root_str, "clip.mp4"),
            None,
            None,
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body().as_slice(), b"0123456789");
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("video/mp4")
        );
        assert_eq!(header_str(&response, header::CONTENT_LENGTH), Some("10"));
        assert_eq!(header_str(&response, header::ACCEPT_RANGES), Some("bytes"));
        assert_eq!(header_str(&response, header::CACHE_CONTROL), Some("no-store"));
    }

    #[test]
    fn get_with_range_returns_partial_content() {
        let f = media_fixture();
        let uri = stream_uri(&f.root_str, "clip.mp4");
        let cases: [(&str, &[u8], &str); 3] = [
            ("bytes=2-5", b"2345", "bytes 2-5/10"),
            ("bytes=4-", b"456789", "bytes 4-9/10"),
            ("bytes=-3", b"789", "bytes 7-9/10"),
        ];
        for (range, expected_body, expected_content_range) in cases {
            let response =
                build_media_response(&f.state, &Method::GET, &uri, Some(range), None);
            let expected_length = expected_body.len().to_string();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT, "{range}");
            assert_eq!(response.body().as_slice(), expected_body, "{range}");
            assert_eq!(
                header_str(&response, header::CONTENT_RANGE),
                Some(expected_content_range),
                "{range}"
            );
            assert_eq!(
                header_str(&response, header::CONTENT_LENGTH),
                Some(expected_length.as_str()),
                "{range}"
            );
            assert_eq!(
                header_str(&response, header::CONTENT_TYPE),
                Some("video/mp4"),
                "{range}"
            );
            assert_eq!(
                header_str(&response, header::ACCEPT_RANGES),
                Some("bytes"),
                "{range}"
            );
            assert_eq!(
                header_str(&response, header::CACHE_CONTROL),
                Some("no-store"),
                "{range}"
            );
        }
    }

    #[test]
    fn get_with_unsatisfiable_range_returns_416() {
        let f = media_fixture();
        let response = build_media_response(
            &f.state,
            &Method::GET,
            &stream_uri(&f.root_str, "clip.mp4"),
            Some("bytes=9999-"),
            None,
        );
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            header_str(&response, header::CONTENT_RANGE),
            Some("bytes */10")
        );
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("video/mp4")
        );
        assert_eq!(header_str(&response, header::ACCEPT_RANGES), Some("bytes"));
        assert_eq!(header_str(&response, header::CACHE_CONTROL), Some("no-store"));
        assert!(response.body().is_empty());
    }

    #[test]
    fn get_without_range_on_sparse_large_file_returns_413() {
        let f = media_fixture();
        let big = f.root.join("big.mp4");
        let file = File::create(&big).unwrap();
        file.set_len(MAX_DIRECT_BYTES + 1).unwrap();
        let response = build_media_response(
            &f.state,
            &Method::GET,
            &stream_uri(&f.root_str, "big.mp4"),
            None,
            None,
        );
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(header_str(&response, header::ACCEPT_RANGES), Some("bytes"));
        assert_eq!(header_str(&response, header::CACHE_CONTROL), Some("no-store"));
        assert!(response.body().len() < 1024);
        assert!(response
            .body()
            .windows(b"Range".len())
            .any(|window| window == b"Range"));
    }

    #[test]
    fn head_with_and_without_range_has_empty_body_and_content_headers() {
        let f = media_fixture();
        let uri = stream_uri(&f.root_str, "clip.mp4");

        let full = build_media_response(&f.state, &Method::HEAD, &uri, None, None);
        assert_eq!(full.status(), StatusCode::OK);
        assert!(full.body().is_empty());
        assert_eq!(header_str(&full, header::CONTENT_LENGTH), Some("10"));
        assert_eq!(header_str(&full, header::CONTENT_TYPE), Some("video/mp4"));
        assert_eq!(header_str(&full, header::ACCEPT_RANGES), Some("bytes"));

        let partial =
            build_media_response(&f.state, &Method::HEAD, &uri, Some("bytes=2-5"), None);
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert!(partial.body().is_empty());
        assert_eq!(header_str(&partial, header::CONTENT_LENGTH), Some("4"));
        assert_eq!(
            header_str(&partial, header::CONTENT_RANGE),
            Some("bytes 2-5/10")
        );
        assert_eq!(
            header_str(&partial, header::CONTENT_TYPE),
            Some("video/mp4")
        );
    }

    #[test]
    fn options_echoes_only_known_origins_and_never_wildcard() {
        let f = media_fixture();
        let uri = stream_uri(&f.root_str, "clip.mp4");

        for origin in ["http://localhost:1420", "tauri://localhost"] {
            let response =
                build_media_response(&f.state, &Method::OPTIONS, &uri, None, Some(origin));
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert_eq!(
                header_str(&response, header::ACCESS_CONTROL_ALLOW_ORIGIN),
                Some(origin)
            );
            assert_eq!(
                header_str(&response, header::ACCESS_CONTROL_ALLOW_METHODS),
                Some("GET, HEAD, OPTIONS")
            );
            assert_eq!(
                header_str(&response, header::ACCESS_CONTROL_ALLOW_HEADERS),
                Some("Range")
            );
            assert_eq!(
                header_str(&response, header::ALLOW),
                Some("GET, HEAD, OPTIONS")
            );
            assert_ne!(
                header_str(&response, header::ACCESS_CONTROL_ALLOW_ORIGIN),
                Some("*")
            );
            assert!(response.body().is_empty());
        }

        for origin in [Some("https://evil.example"), Some("*"), None] {
            let response =
                build_media_response(&f.state, &Method::OPTIONS, &uri, None, origin);
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert!(response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none());
            assert!(response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_METHODS)
                .is_none());
            assert_eq!(
                header_str(&response, header::ALLOW),
                Some("GET, HEAD, OPTIONS")
            );
        }
    }

    #[test]
    fn post_returns_method_not_allowed() {
        let f = media_fixture();
        let response = build_media_response(
            &f.state,
            &Method::POST,
            &stream_uri(&f.root_str, "clip.mp4"),
            None,
            None,
        );
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            header_str(&response, header::ALLOW),
            Some("GET, HEAD, OPTIONS")
        );
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(header_str(&response, header::CACHE_CONTROL), Some("no-store"));
    }

    #[test]
    fn wrong_path_returns_not_found() {
        let f = media_fixture();
        let uri = "/wrong".parse::<Uri>().unwrap();
        let response = build_media_response(&f.state, &Method::GET, &uri, None, None);
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("text/plain; charset=utf-8")
        );
    }

    #[test]
    fn missing_or_malformed_query_returns_bad_request() {
        let f = media_fixture();
        let missing_root = "/stream?path=clip.mp4".parse::<Uri>().unwrap();
        let missing_path = format!(
            "/stream?root={}",
            crate::commands::system::percent_encode(&f.root_str)
        )
        .parse::<Uri>()
        .unwrap();
        let bad_escape = format!(
            "/stream?root={}&path=%ZZ",
            crate::commands::system::percent_encode(&f.root_str)
        )
        .parse::<Uri>()
        .unwrap();

        for uri in [missing_root, missing_path, bad_escape] {
            let response = build_media_response(&f.state, &Method::GET, &uri, None, None);
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri}");
            assert_eq!(
                header_str(&response, header::CONTENT_TYPE),
                Some("text/plain; charset=utf-8")
            );
        }
    }

    #[test]
    fn forbidden_cases_return_403() {
        let f = media_fixture();
        write_file(&f.root, "notes.ts", b"const secret = 1");
        write_file(&f.root, ".env", b"SECRET=1");

        for path in ["notes.ts", ".env"] {
            let response = build_media_response(
                &f.state,
                &Method::GET,
                &stream_uri(&f.root_str, path),
                None,
                None,
            );
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
        }

        // Unregistered but otherwise valid root.
        let other = tempfile::tempdir().unwrap();
        write_file(other.path(), "clip.mp4", b"other");
        let other_root = other.path().canonicalize().unwrap();
        let other_root_str = other_root.to_string_lossy().into_owned();
        let response = build_media_response(
            &f.state,
            &Method::GET,
            &stream_uri(&other_root_str, "clip.mp4"),
            None,
            None,
        );
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        // Symlink escaping the registered root.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outer = tempfile::tempdir().unwrap();
            write_file(outer.path(), "secret.mp4", b"outside");
            symlink(outer.path().join("secret.mp4"), f.root.join("escape.mp4")).unwrap();
            let response = build_media_response(
                &f.state,
                &Method::GET,
                &stream_uri(&f.root_str, "escape.mp4"),
                None,
                None,
            );
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn missing_allowed_file_inside_registered_root_returns_not_found() {
        let f = media_fixture();
        let response = build_media_response(
            &f.state,
            &Method::GET,
            &stream_uri(&f.root_str, "missing.mp4"),
            None,
            None,
        );
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            header_str(&response, header::CONTENT_TYPE),
            Some("text/plain; charset=utf-8")
        );
    }
}
