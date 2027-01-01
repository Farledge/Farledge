//! Filesystem commands for Farledge.
//!
//! Every command receives the project `root` and validates that the requested
//! path resolves inside it (including through symlinks) before touching disk.
//! The pure `*_impl` helpers are unit-tested without a Tauri runtime.

use std::fs::{self, File, OpenOptions};
use std::hash::Hasher;
use std::io::{self, Cursor, ErrorKind, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Serialize;

use super::blocking;

/// Text files larger than this are flagged `tooLarge` instead of being read into the webview.
pub const MAX_TEXT_BYTES: u64 = 5 * 1024 * 1024;
/// Makes a save's version check and write one step for every window of this app,
/// and keeps reads from observing the in-place fallback half-written.
static FILE_IO: RwLock<()> = RwLock::new(());
/// Images / binary previews are capped at 20 MB.
pub const MAX_BINARY_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub extension: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    pub content: String,
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub binary: bool,
    pub too_large: bool,
    /// Fingerprint to pass back when saving.
    pub version: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    /// The file no longer matches the expected version; nothing was written.
    pub conflict: bool,
    /// Version now on disk (after the write, or the conflicting one).
    pub version: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryReadResult {
    pub data_base64: String,
    pub mime: String,
    pub size: u64,
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

pub fn canonical_root(root: &str) -> Result<PathBuf, String> {
    let canonical = PathBuf::from(root)
        .canonicalize()
        .map_err(|err| format!("Project root is not accessible: {err}"))?;
    if !canonical.is_dir() {
        return Err("Project root is not a directory".into());
    }
    Ok(canonical)
}

/// Resolve an existing path and verify it stays inside the canonical root.
pub fn resolve_existing(root: &Path, target: &str) -> Result<PathBuf, String> {
    let candidate = if Path::new(target).is_absolute() {
        PathBuf::from(target)
    } else {
        root.join(target)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|err| format!("Path not found: {err}"))?;
    if !canonical.starts_with(root) {
        return Err("Path is outside the project root".into());
    }
    Ok(canonical)
}

/// Resolve a directory entry without following a symlink in the final component.
/// Used by operations that act on the entry itself (delete, rename).
pub fn resolve_entry(root: &Path, target: &str) -> Result<PathBuf, String> {
    let candidate = if Path::new(target).is_absolute() {
        PathBuf::from(target)
    } else {
        root.join(target)
    };
    let name = candidate
        .file_name()
        .ok_or_else(|| "Invalid path".to_string())?;
    let parent = candidate
        .parent()
        .ok_or_else(|| "Invalid path".to_string())?;
    let parent = parent
        .canonicalize()
        .map_err(|err| format!("Parent directory not found: {err}"))?;
    if !parent.starts_with(root) {
        return Err("Path is outside the project root".into());
    }
    let resolved = parent.join(name);
    if fs::symlink_metadata(&resolved).is_err() {
        return Err("Path not found".into());
    }
    Ok(resolved)
}

pub fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Name cannot be empty".into());
    }
    if name == "." || name == ".." {
        return Err("Name is not allowed".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        return Err("Name cannot contain path separators".into());
    }
    if name.trim() != name {
        return Err("Name cannot start or end with spaces".into());
    }
    Ok(())
}

fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn modified_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as u64)
}

/// Metadata for an entry, following symlinks only when they resolve inside the
/// project root. External/broken symlinks are reported as links themselves so
/// their target metadata is never exposed.
fn metadata_within_root(root: &Path, path: &Path) -> Option<fs::Metadata> {
    let link_meta = fs::symlink_metadata(path).ok()?;
    if link_meta.file_type().is_symlink() {
        match path.canonicalize() {
            Ok(target) if target.starts_with(root) => fs::metadata(&target).ok(),
            _ => Some(link_meta),
        }
    } else {
        Some(link_meta)
    }
}

fn build_entry(root: &Path, path: &Path) -> Result<DirEntry, String> {
    let meta =
        metadata_within_root(root, path).ok_or_else(|| "Cannot read metadata".to_string())?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| "Invalid file name".to_string())?;
    Ok(DirEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        relative_path: relative_path(root, path),
        is_dir: meta.is_dir(),
        size: if meta.is_dir() { 0 } else { meta.len() },
        modified_ms: modified_ms(&meta),
        extension: path
            .extension()
            .map(|ext| ext.to_string_lossy().to_lowercase()),
    })
}

// ---------------------------------------------------------------------------
// Pure implementations (unit-testable)
// ---------------------------------------------------------------------------

pub fn list_dir_impl(root: &str, dir: &str, show_hidden: bool) -> Result<Vec<DirEntry>, String> {
    let root_path = canonical_root(root)?;
    let dir_path = resolve_existing(&root_path, dir)?;
    if !dir_path.is_dir() {
        return Err("Path is not a directory".into());
    }

    let read = fs::read_dir(&dir_path).map_err(|err| format!("Cannot read directory: {err}"))?;
    let mut entries = Vec::new();
    for item in read {
        let item = match item {
            Ok(item) => item,
            Err(_) => continue,
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let path = item.path();
        // Follow symlinks only when their target stays inside the project root.
        let meta = match metadata_within_root(&root_path, &path) {
            Some(meta) => meta,
            None => continue,
        };
        let is_dir = meta.is_dir();
        entries.push(DirEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            relative_path: relative_path(&root_path, &path),
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            modified_ms: modified_ms(&meta),
            extension: path
                .extension()
                .map(|ext| ext.to_string_lossy().to_lowercase()),
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

pub fn read_text_file_impl(root: &str, path: &str) -> Result<FileReadResult, String> {
    let root_path = canonical_root(root)?;
    let file_path = resolve_existing(&root_path, path)?;
    let meta = fs::metadata(&file_path).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if !meta.is_file() {
        return Err("Path is not a file".into());
    }
    let size = meta.len();
    let modified = modified_ms(&meta);
    if size > MAX_TEXT_BYTES {
        return Ok(FileReadResult {
            content: String::new(),
            size,
            modified_ms: modified,
            binary: false,
            too_large: true,
            version: large_version(&meta),
        });
    }
    let bytes = fs::read(&file_path).map_err(|err| format!("Cannot read file: {err}"))?;
    let version = content_version(&bytes);
    if bytes.contains(&0) {
        return Ok(FileReadResult {
            content: String::new(),
            size,
            modified_ms: modified,
            binary: true,
            too_large: false,
            version,
        });
    }
    match String::from_utf8(bytes) {
        Ok(content) => Ok(FileReadResult {
            content,
            size,
            modified_ms: modified,
            binary: false,
            too_large: false,
            version,
        }),
        Err(_) => Ok(FileReadResult {
            content: String::new(),
            size,
            modified_ms: modified,
            binary: true,
            too_large: false,
            version,
        }),
    }
}

pub fn mime_for_extension(ext: Option<&str>) -> &'static str {
    let Some(ext) = ext else {
        return "application/octet-stream";
    };
    let lower = ext.to_ascii_lowercase();
    match lower.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

pub fn read_binary_base64_impl(root: &str, path: &str) -> Result<BinaryReadResult, String> {
    let root_path = canonical_root(root)?;
    let file_path = resolve_existing(&root_path, path)?;
    let meta = fs::metadata(&file_path).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if !meta.is_file() {
        return Err("Path is not a file".into());
    }
    if meta.len() > MAX_BINARY_BYTES {
        return Err(format!(
            "File is too large to preview ({} MB limit)",
            MAX_BINARY_BYTES / 1024 / 1024
        ));
    }
    let bytes = fs::read(&file_path).map_err(|err| format!("Cannot read file: {err}"))?;
    let extension = file_path
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase());
    Ok(BinaryReadResult {
        data_base64: STANDARD.encode(&bytes),
        mime: mime_for_extension(extension.as_deref()).to_string(),
        size: bytes.len() as u64,
    })
}

/// Fingerprint of file contents, compared only within one app run. Content is
/// used rather than mtime so `touch` or a no-op checkout is not a conflict.
fn content_version(bytes: &[u8]) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hasher.write(bytes);
    format!("{:016x}-{}", hasher.finish(), bytes.len())
}

/// Files past the editor limit are not read, so size and mtime have to do.
fn large_version(meta: &fs::Metadata) -> String {
    format!("large-{}-{:?}", meta.len(), modified_ms(meta))
}

const TEMP_PREFIX: &str = ".farledge-";
const TEMP_SUFFIX: &str = ".tmp";

/// Temporary files created by saves; the watcher does not report them.
pub fn is_temp_file_name(name: &str) -> bool {
    name.starts_with(TEMP_PREFIX) && name.ends_with(TEMP_SUFFIX)
}

pub(crate) fn temp_path_beside(path: &Path) -> PathBuf {
    static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);
    path.with_file_name(format!(
        "{TEMP_PREFIX}{}-{}{TEMP_SUFFIX}",
        std::process::id(),
        NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
    ))
}

/// True when replacing `path` by a rename would lose something a plain write keeps.
#[cfg(unix)]
fn must_write_in_place(path: &Path, meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() > 1 {
        return true;
    }
    // `fs::copy` carries permission bits but not POSIX ACLs on Linux.
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        if let Ok(raw_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) {
            let size = unsafe {
                libc::getxattr(
                    raw_path.as_ptr(),
                    c"system.posix_acl_access".as_ptr(),
                    std::ptr::null_mut(),
                    0,
                )
            };
            return size > 0;
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = path;
    false
}

#[cfg(not(unix))]
fn must_write_in_place(_path: &Path, _meta: &fs::Metadata) -> bool {
    false
}

/// Whether `temp` ended up with the owner and group of the original file.
#[cfg(unix)]
fn matches_owner(temp: &Path, original: &fs::Metadata) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(temp)?;
    Ok(meta.uid() == original.uid()
        && (meta.gid() == original.gid()
            || std::os::unix::fs::chown(temp, None, Some(original.gid())).is_ok()))
}

#[cfg(not(unix))]
fn matches_owner(_temp: &Path, _original: &fs::Metadata) -> io::Result<bool> {
    Ok(true)
}

fn write_in_place(mut file: File, source: &mut (impl Read + Seek)) -> io::Result<()> {
    // An abandoned attempt may have read some of it.
    source.rewind()?;
    // Overwrite first and trim afterwards, so a full disk is less likely to
    // leave an empty file behind.
    let written = io::copy(source, &mut file)?;
    file.set_len(written)?;
    file.sync_all()
}

/// Write a sibling temp file and rename it over `path`. Returns `false`, with
/// `path` untouched, when the file can only be written in place.
fn try_replace(
    path: &Path,
    meta: &fs::Metadata,
    source: &mut (impl Read + Seek),
) -> io::Result<bool> {
    let temp = temp_path_beside(path);
    let result = (|| {
        // Copying first carries over permissions and platform metadata.
        match fs::copy(path, &temp) {
            Ok(_) => {}
            // The directory is not writable, but the file itself is.
            Err(err) if err.kind() == ErrorKind::PermissionDenied => return Ok(false),
            Err(err) => return Err(err),
        }
        if !matches_owner(&temp, meta)? {
            return Ok(false);
        }
        write_in_place(OpenOptions::new().write(true).open(&temp)?, source)?;
        // Renaming fails on e.g. bind-mounted files or files locked on Windows.
        Ok(fs::rename(&temp, path).is_ok())
    })();
    if !matches!(result, Ok(true)) {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Replace what a file contains, keeping its permissions, owner and links.
pub(crate) fn replace_contents(
    path: &Path,
    meta: &fs::Metadata,
    source: &mut (impl Read + Seek),
) -> io::Result<()> {
    // Opening for write also rejects read-only files, which a rename would replace.
    let file = OpenOptions::new().write(true).open(path)?;
    if !must_write_in_place(path, meta) && try_replace(path, meta, source)? {
        return Ok(());
    }
    write_in_place(file, source)
}

/// Save text. With `expected_version`, a file that changed since that version is
/// left alone and reported as a conflict.
pub fn write_text_file_impl(
    root: &str,
    path: &str,
    content: &str,
    expected_version: Option<&str>,
) -> Result<WriteResult, String> {
    let root_path = canonical_root(root)?;
    let file_path = resolve_existing(&root_path, path)?;
    let meta = fs::metadata(&file_path).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if !meta.is_file() {
        return Err("Path is not a file".into());
    }
    let mut saved = WriteResult {
        conflict: false,
        version: content_version(content.as_bytes()),
        size: content.len() as u64,
    };

    if let Some(expected) = expected_version {
        let current = if meta.len() > MAX_TEXT_BYTES {
            large_version(&meta)
        } else {
            let bytes = fs::read(&file_path).map_err(|err| format!("Cannot read file: {err}"))?;
            content_version(&bytes)
        };
        if current == saved.version {
            return Ok(saved);
        }
        if current != expected {
            return Ok(WriteResult {
                conflict: true,
                version: current,
                size: meta.len(),
            });
        }
    }

    replace_contents(&file_path, &meta, &mut Cursor::new(content.as_bytes()))
        .map_err(|err| format!("Cannot write file: {err}"))?;
    if saved.size > MAX_TEXT_BYTES {
        // Report the version later reads and saves will compute for this file.
        let meta = fs::metadata(&file_path).map_err(|err| format!("Cannot read metadata: {err}"))?;
        saved.version = large_version(&meta);
    }
    Ok(saved)
}

/// Find a collision-free name for a copied item inside `dest_dir`.
/// Files keep their extension (`foo.txt` -> `foo copy.txt`), while folders and
/// dotfiles are never split on dots (`v1.0` -> `v1.0 copy`, `.gitignore` -> `.gitignore copy`).
pub fn unique_copy_name(dest_dir: &Path, name: &str, is_dir: bool) -> Result<String, String> {
    if fs::symlink_metadata(dest_dir.join(name)).is_err() {
        return Ok(name.to_string());
    }
    let (stem, ext) = if is_dir {
        (name, "")
    } else {
        match name.rfind('.') {
            Some(index) if index > 0 => (&name[..index], &name[index..]),
            _ => (name, ""),
        }
    };
    for attempt in 1..=10_000u32 {
        let candidate = if attempt == 1 {
            format!("{stem} copy{ext}")
        } else {
            format!("{stem} copy {attempt}{ext}")
        };
        if fs::symlink_metadata(dest_dir.join(&candidate)).is_err() {
            return Ok(candidate);
        }
    }
    Err("Could not find an available copy name".into())
}

fn copy_entry_recursive(from: &Path, to: &Path) -> Result<(), String> {
    let meta =
        fs::symlink_metadata(from).map_err(|err| format!("Cannot read metadata: {err}"))?;
    let file_type = meta.file_type();
    if file_type.is_symlink() {
        #[cfg(unix)]
        {
            let link = fs::read_link(from).map_err(|err| format!("Cannot read symlink: {err}"))?;
            std::os::unix::fs::symlink(&link, to)
                .map_err(|err| format!("Cannot create symlink: {err}"))?;
            return Ok(());
        }
        #[cfg(not(unix))]
        {
            return Err("Copying symlinks is not supported on this platform".into());
        }
    }
    if file_type.is_dir() {
        fs::create_dir(to).map_err(|err| format!("Cannot create folder: {err}"))?;
        let entries = fs::read_dir(from).map_err(|err| format!("Cannot read folder: {err}"))?;
        for entry in entries {
            let entry = entry.map_err(|err| format!("Cannot read folder entry: {err}"))?;
            copy_entry_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    fs::copy(from, to).map_err(|err| format!("Cannot copy file: {err}"))?;
    Ok(())
}

fn remove_failed_copy(target: &Path) {
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            let _ = fs::remove_file(target);
        } else {
            let _ = fs::remove_dir_all(target);
        }
    }
}

pub fn copy_entry_impl(
    source_root: &str,
    source_path: &str,
    dest_root: &str,
    dest_dir: &str,
) -> Result<DirEntry, String> {
    let src_root = canonical_root(source_root)?;
    let dst_root = canonical_root(dest_root)?;
    let src = match resolve_entry(&src_root, source_path) {
        Ok(path) => path,
        Err(err) => {
            let candidate = if Path::new(source_path).is_absolute() {
                PathBuf::from(source_path)
            } else {
                src_root.join(source_path)
            };
            if candidate.canonicalize().ok().as_deref() == Some(src_root.as_path()) {
                return Err("Cannot copy the project root".into());
            }
            return Err(err);
        }
    };
    if src == src_root {
        return Err("Cannot copy the project root".into());
    }
    let dst_dir_path = resolve_existing(&dst_root, dest_dir)?;
    if !dst_dir_path.is_dir() {
        return Err("Destination is not a directory".into());
    }
    let src_meta =
        fs::symlink_metadata(&src).map_err(|err| format!("Cannot read metadata: {err}"))?;
    let src_type = src_meta.file_type();
    if !src_type.is_symlink() && src_meta.is_dir() {
        let src_canonical = src
            .canonicalize()
            .map_err(|err| format!("Cannot resolve source folder: {err}"))?;
        if dst_dir_path.starts_with(&src_canonical) {
            return Err("Cannot copy a folder into itself".into());
        }
    }
    let source_is_dir = if src_type.is_symlink() {
        fs::metadata(&src).map(|meta| meta.is_dir()).unwrap_or(false)
    } else {
        src_meta.is_dir()
    };
    let name = src
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| "Invalid file name".to_string())?;
    let unique_name = unique_copy_name(&dst_dir_path, &name, source_is_dir)?;
    let target = dst_dir_path.join(&unique_name);
    if let Err(reason) = copy_entry_recursive(&src, &target) {
        remove_failed_copy(&target);
        return Err(reason);
    }
    build_entry(&dst_root, &target)
}

pub fn import_entries_impl(
    source_paths: &[String],
    dest_root: &str,
    dest_dir: &str,
) -> Result<Vec<DirEntry>, String> {
    let dst_root = canonical_root(dest_root)?;
    let dst_dir_path = resolve_existing(&dst_root, dest_dir)?;
    if !dst_dir_path.is_dir() {
        return Err("Destination is not a directory".into());
    }
    if source_paths.is_empty() {
        return Ok(Vec::new());
    }

    let mut imported = Vec::new();
    for source_path in source_paths {
        if source_path.is_empty() {
            continue;
        }
        let src = PathBuf::from(source_path);
        let src_meta = fs::symlink_metadata(&src)
            .map_err(|err| format!("Source path not found: {err}"))?;
        let src_type = src_meta.file_type();
        if !src_type.is_symlink() && src_meta.is_dir() {
            let src_canonical = src
                .canonicalize()
                .map_err(|err| format!("Cannot resolve source folder: {err}"))?;
            if dst_dir_path.starts_with(&src_canonical) {
                return Err("Cannot copy a folder into itself".into());
            }
        }
        let source_is_dir = if src_type.is_symlink() {
            fs::metadata(&src).map(|meta| meta.is_dir()).unwrap_or(false)
        } else {
            src_meta.is_dir()
        };
        let name = src
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .ok_or_else(|| "Invalid file name".to_string())?;
        let unique_name = unique_copy_name(&dst_dir_path, &name, source_is_dir)?;
        let target = dst_dir_path.join(&unique_name);
        if let Err(reason) = copy_entry_recursive(&src, &target) {
            remove_failed_copy(&target);
            return Err(reason);
        }
        imported.push(build_entry(&dst_root, &target)?);
    }
    Ok(imported)
}

pub fn create_entry_impl(
    root: &str,
    parent_dir: &str,
    name: &str,
    is_dir: bool,
) -> Result<DirEntry, String> {
    let root_path = canonical_root(root)?;
    validate_name(name)?;
    let parent = resolve_existing(&root_path, parent_dir)?;
    if !parent.is_dir() {
        return Err("Parent path is not a directory".into());
    }
    let target = parent.join(name);
    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("\"{name}\" already exists"));
    }
    if is_dir {
        fs::create_dir(&target).map_err(|err| format!("Cannot create folder: {err}"))?;
    } else {
        File::create_new(&target).map_err(|err| format!("Cannot create file: {err}"))?;
    }
    build_entry(&root_path, &target)
}

pub fn rename_entry_impl(root: &str, old_path: &str, new_name: &str) -> Result<DirEntry, String> {
    let root_path = canonical_root(root)?;
    validate_name(new_name)?;
    let old = resolve_entry(&root_path, old_path)?;
    if old == root_path {
        return Err("Cannot rename the project root".into());
    }
    let parent = old
        .parent()
        .ok_or_else(|| "Invalid path".to_string())?
        .to_path_buf();
    let target = parent.join(new_name);
    if target == old {
        return build_entry(&root_path, &old);
    }
    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("\"{new_name}\" already exists"));
    }
    fs::rename(&old, &target).map_err(|err| format!("Cannot rename: {err}"))?;
    build_entry(&root_path, &target)
}

pub fn validate_trash_target(root: &str, path: &str) -> Result<PathBuf, String> {
    let root_path = canonical_root(root)?;
    let resolved = match resolve_entry(&root_path, path) {
        Ok(resolved) => resolved,
        Err(err) => {
            let candidate = if Path::new(path).is_absolute() {
                PathBuf::from(path)
            } else {
                root_path.join(path)
            };
            if candidate.canonicalize().ok().as_deref() == Some(root_path.as_path()) {
                return Err("Cannot delete the project root".into());
            }
            return Err(err);
        }
    };
    if resolved == root_path {
        return Err("Cannot delete the project root".into());
    }
    Ok(resolved)
}

/// Move to the system trash. `None` means this platform has no trash support
/// yet, and nothing happened.
pub(crate) fn move_to_trash(target: &Path) -> Option<Result<(), String>> {
    #[cfg(target_os = "macos")]
    {
        use objc2::rc::autoreleasepool;
        use objc2_foundation::{NSFileManager, NSString, NSURL};

        Some(autoreleasepool(|_pool| {
            let path_string = NSString::from_str(&target.to_string_lossy());
            let url = NSURL::fileURLWithPath(&path_string);
            let manager = NSFileManager::defaultManager();
            manager
                .trashItemAtURL_resultingItemURL_error(&url, None)
                .map_err(|error| {
                    format!(
                        "Cannot move to Trash: {}",
                        error.localizedDescription().to_string()
                    )
                })
        }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = target;
        None
    }
}

pub fn trash_entry_impl(root: &str, path: &str) -> Result<(), String> {
    let target = validate_trash_target(root, path)?;
    move_to_trash(&target).unwrap_or_else(|| delete_entry_impl(root, path))
}

pub fn delete_entry_impl(root: &str, path: &str) -> Result<(), String> {
    let root_path = canonical_root(root)?;
    let target = resolve_entry(&root_path, path)?;
    if target == root_path {
        return Err("Cannot delete the project root".into());
    }
    let meta =
        fs::symlink_metadata(&target).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        fs::remove_file(&target).map_err(|err| format!("Cannot delete file: {err}"))
    } else {
        fs::remove_dir_all(&target).map_err(|err| format!("Cannot delete folder: {err}"))
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_dir(root: String, dir: String, show_hidden: bool) -> Result<Vec<DirEntry>, String> {
    blocking(move || list_dir_impl(&root, &dir, show_hidden)).await
}

#[tauri::command]
pub async fn read_text_file(root: String, path: String) -> Result<FileReadResult, String> {
    blocking(move || {
        let _guard = FILE_IO.read().unwrap_or_else(|err| err.into_inner());
        read_text_file_impl(&root, &path)
    })
    .await
}

#[tauri::command]
pub async fn read_binary_base64(root: String, path: String) -> Result<BinaryReadResult, String> {
    blocking(move || read_binary_base64_impl(&root, &path)).await
}

#[tauri::command]
pub async fn write_text_file(
    root: String,
    path: String,
    content: String,
    expected_version: Option<String>,
) -> Result<WriteResult, String> {
    blocking(move || {
        let _guard = FILE_IO.write().unwrap_or_else(|err| err.into_inner());
        write_text_file_impl(&root, &path, &content, expected_version.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn create_entry(
    root: String,
    parent_dir: String,
    name: String,
    is_dir: bool,
) -> Result<DirEntry, String> {
    blocking(move || create_entry_impl(&root, &parent_dir, &name, is_dir)).await
}

#[tauri::command]
pub async fn rename_entry(root: String, old_path: String, new_name: String) -> Result<DirEntry, String> {
    blocking(move || rename_entry_impl(&root, &old_path, &new_name)).await
}

#[tauri::command]
pub async fn delete_entry(root: String, path: String) -> Result<(), String> {
    blocking(move || delete_entry_impl(&root, &path)).await
}

#[tauri::command]
pub async fn trash_entry(root: String, path: String) -> Result<(), String> {
    blocking(move || trash_entry_impl(&root, &path)).await
}

#[tauri::command]
pub async fn copy_entry(
    source_root: String,
    source_path: String,
    dest_root: String,
    dest_dir: String,
) -> Result<DirEntry, String> {
    blocking(move || copy_entry_impl(&source_root, &source_path, &dest_root, &dest_dir)).await
}

#[tauri::command]
pub async fn import_entries(
    source_paths: Vec<String>,
    dest_root: String,
    dest_dir: String,
) -> Result<Vec<DirEntry>, String> {
    blocking(move || import_entries_impl(&source_paths, &dest_root, &dest_dir)).await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, bytes: &[u8]) {
        let path = root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).unwrap();
    }

    fn root_str(root: &tempfile::TempDir) -> String {
        root.path().canonicalize().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn lists_directories_first_case_insensitive_and_hides_dotfiles() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("beta")).unwrap();
        fs::create_dir(dir.path().join("Alpha")).unwrap();
        write(dir.path(), "zeta.txt", b"z");
        write(dir.path(), "apple.txt", b"a");
        write(dir.path(), ".hidden", b"h");
        let root = root_str(&dir);

        let entries = list_dir_impl(&root, &root, false).unwrap();
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "beta", "apple.txt", "zeta.txt"]);
        assert!(entries[0].is_dir);
        assert_eq!(entries[2].extension.as_deref(), Some("txt"));
        assert_eq!(entries[2].relative_path, "apple.txt");

        let with_hidden = list_dir_impl(&root, &root, true).unwrap();
        assert!(with_hidden.iter().any(|e| e.name == ".hidden"));
    }

    #[test]
    fn blocks_path_traversal_and_outside_absolute_paths() {
        let outer = tempfile::tempdir().unwrap();
        let root_dir = outer.path().join("project");
        fs::create_dir(&root_dir).unwrap();
        write(&root_dir, "ok.txt", b"ok");
        write(outer.path(), "secret.txt", b"secret");
        let root = root_dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let secret = outer.path().join("secret.txt");

        assert!(list_dir_impl(&root, &format!("{root}/../"), false).is_err());
        assert!(read_text_file_impl(&root, &format!("{root}/../secret.txt")).is_err());
        assert!(read_text_file_impl(&root, &secret.to_string_lossy()).is_err());
        assert!(write_text_file_impl(&root, &format!("{root}/../secret.txt"), "pwned", None).is_err());
        assert!(delete_entry_impl(&root, &secret.to_string_lossy()).is_err());
        assert!(create_entry_impl(&root, &root, "../escaped.txt", false).is_err());
        assert!(rename_entry_impl(&root, &format!("{root}/ok.txt"), "../moved.txt").is_err());
        // The outside file is untouched.
        assert_eq!(fs::read(&secret).unwrap(), b"secret");
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_escape() {
        use std::os::unix::fs::symlink;
        let outer = tempfile::tempdir().unwrap();
        let root_dir = outer.path().join("project");
        fs::create_dir(&root_dir).unwrap();
        write(outer.path(), "secret.txt", b"secret");
        symlink(outer.path().join("secret.txt"), root_dir.join("link.txt")).unwrap();
        symlink(outer.path(), root_dir.join("escape")).unwrap();
        let root = root_dir.canonicalize().unwrap().to_string_lossy().into_owned();

        assert!(read_text_file_impl(&root, &format!("{root}/link.txt")).is_err());
        assert!(list_dir_impl(&root, &format!("{root}/escape"), false).is_err());
        assert!(write_text_file_impl(&root, &format!("{root}/link.txt"), "pwned", None).is_err());
        assert_eq!(fs::read(outer.path().join("secret.txt")).unwrap(), b"secret");

        // Listing never presents an external symlink as a directory.
        let entries = list_dir_impl(&root, &root, false).unwrap();
        assert!(entries.iter().all(|entry| !entry.is_dir));
    }

    #[test]
    fn detects_binary_null_bytes_invalid_utf8_and_oversized_files() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "utf8.txt", "héllo 🌍".as_bytes());
        write(dir.path(), "null.bin", b"abc\0def");
        write(dir.path(), "invalid.txt", &[0xff, 0xfe, 0x41]);
        let big = dir.path().join("big.txt");
        let file = File::create(&big).unwrap();
        file.set_len(MAX_TEXT_BYTES + 1).unwrap();
        let root = root_str(&dir);

        let text = read_text_file_impl(&root, &format!("{root}/utf8.txt")).unwrap();
        assert_eq!(text.content, "héllo 🌍");
        assert!(!text.binary && !text.too_large);

        let binary = read_text_file_impl(&root, &format!("{root}/null.bin")).unwrap();
        assert!(binary.binary && !binary.too_large && binary.content.is_empty());

        let invalid = read_text_file_impl(&root, &format!("{root}/invalid.txt")).unwrap();
        assert!(invalid.binary);

        let large = read_text_file_impl(&root, &format!("{root}/big.txt")).unwrap();
        assert!(large.too_large);
        assert_eq!(large.size, MAX_TEXT_BYTES + 1);
    }

    #[test]
    fn create_rename_write_delete_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_str(&dir);

        let folder = create_entry_impl(&root, &root, "notes", true).unwrap();
        assert!(folder.is_dir);
        assert_eq!(folder.relative_path, "notes");

        let file = create_entry_impl(&root, &folder.path, "draft.md", false).unwrap();
        assert_eq!(file.relative_path, "notes/draft.md");
        assert_eq!(file.extension.as_deref(), Some("md"));
        assert!(create_entry_impl(&root, &folder.path, "draft.md", false).is_err());

        write_text_file_impl(&root, &file.path, "# Hello", None).unwrap();
        let read = read_text_file_impl(&root, &file.path).unwrap();
        assert_eq!(read.content, "# Hello");

        let renamed = rename_entry_impl(&root, &file.path, "final.md").unwrap();
        assert_eq!(renamed.name, "final.md");
        assert!(!Path::new(&file.path).exists());

        let binary = read_binary_base64_impl(&root, &renamed.path).unwrap();
        assert_eq!(binary.size, 7);
        assert_eq!(STANDARD.decode(binary.data_base64).unwrap(), b"# Hello");

        delete_entry_impl(&root, &folder.path).unwrap();
        assert!(!Path::new(&folder.path).exists());
        assert!(delete_entry_impl(&root, &root).is_err());
    }

    fn assert_no_temp_files(dir: &Path) {
        let leftovers = fs::read_dir(dir)
            .unwrap()
            .filter(|item| is_temp_file_name(&item.as_ref().unwrap().file_name().to_string_lossy()))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn saving_detects_changes_made_since_the_file_was_read() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.txt", b"base");
        let root = root_str(&dir);
        let on_disk = || fs::read_to_string(dir.path().join("a.txt")).unwrap();
        let save = |text: &str, expected: Option<&str>| {
            write_text_file_impl(&root, "a.txt", text, expected).unwrap()
        };
        let base = read_text_file_impl(&root, "a.txt").unwrap().version;

        // A save returns the version the next save should expect.
        let first = save("mine", Some(&base));
        assert!(!first.conflict);
        assert_eq!(first.size, 4);
        assert_eq!(read_text_file_impl(&root, "a.txt").unwrap().version, first.version);

        // Rewriting identical bytes changes the mtime but is not a conflict.
        write(dir.path(), "a.txt", b"mine");
        let second = save("mine 2", Some(&first.version));
        assert!(!second.conflict);

        write(dir.path(), "a.txt", b"theirs");
        let conflict = save("mine 3", Some(&second.version));
        assert!(conflict.conflict);
        assert_eq!(on_disk(), "theirs");

        // Confirming only covers the version the user was told about.
        write(dir.path(), "a.txt", b"theirs again");
        assert!(save("mine 3", Some(&conflict.version)).conflict);
        assert_eq!(on_disk(), "theirs again");

        // Both sides made the same edit.
        assert!(!save("theirs again", Some(&base)).conflict);
        // No expectation means an unconditional write.
        assert!(!save("forced", None).conflict);
        assert_eq!(on_disk(), "forced");

        // A file that outgrew the editor limit is a conflict too.
        let file = OpenOptions::new().write(true).open(dir.path().join("a.txt")).unwrap();
        file.set_len(MAX_TEXT_BYTES + 1).unwrap();
        let large = save("mine 4", Some(&base));
        assert!(large.conflict);
        assert!(!save("mine 4", Some(&large.version)).conflict);
        assert_eq!(on_disk(), "mine 4");

        // Growing past the limit by editing must not conflict with itself.
        let huge = "x".repeat(MAX_TEXT_BYTES as usize + 1);
        let grown = save(&huge, None);
        assert_eq!(read_text_file_impl(&root, "a.txt").unwrap().version, grown.version);
        assert!(!save(&format!("{huge}y"), Some(&grown.version)).conflict);
        assert_no_temp_files(dir.path());
    }

    #[cfg(unix)]
    #[test]
    fn saves_replace_the_file_and_keep_its_attributes() {
        use std::io::Read;
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let root = root_str(&dir);
        let path = |name: &str| dir.path().join(name);
        let mode = |name: &str| fs::metadata(path(name)).unwrap().permissions().mode() & 0o777;
        let chmod = |name: &str, bits: u32| {
            fs::set_permissions(path(name), fs::Permissions::from_mode(bits)).unwrap()
        };
        let save = |name: &str, text: &str| write_text_file_impl(&root, name, text, None);

        // The old inode is never modified, so a crash cannot leave half a file.
        write(dir.path(), "run.sh", b"old contents");
        chmod("run.sh", 0o750);
        let mut old = File::open(path("run.sh")).unwrap();
        save("run.sh", "new").unwrap();
        let mut seen = String::new();
        old.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "old contents");
        assert_eq!(fs::read_to_string(path("run.sh")).unwrap(), "new");
        assert_eq!(mode("run.sh"), 0o750);

        // Symlinks stay links; hard links keep sharing their contents.
        symlink(path("run.sh"), path("link.sh")).unwrap();
        save("link.sh", "via link").unwrap();
        assert!(fs::symlink_metadata(path("link.sh")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(path("run.sh")).unwrap(), "via link");
        fs::hard_link(path("run.sh"), path("hard.sh")).unwrap();
        save("hard.sh", "both").unwrap();
        assert_eq!(fs::read_to_string(path("run.sh")).unwrap(), "both");
        assert_eq!(fs::metadata(path("run.sh")).unwrap().nlink(), 2);

        // Permission checks do not apply to root.
        if fs::metadata(dir.path()).unwrap().uid() != 0 {
            write(dir.path(), "locked.txt", b"keep");
            chmod("locked.txt", 0o444);
            assert!(save("locked.txt", "x").is_err());
            assert_eq!(fs::read_to_string(path("locked.txt")).unwrap(), "keep");

            // A writable file in a read-only folder can still be saved, in place.
            write(dir.path(), "ro/file.txt", b"a longer original");
            chmod("ro", 0o555);
            let saved = save("ro/file.txt", "short");
            chmod("ro", 0o755);
            saved.unwrap();
            assert_eq!(fs::read_to_string(path("ro/file.txt")).unwrap(), "short");
            assert_no_temp_files(&path("ro"));
        }
        assert_no_temp_files(dir.path());
    }

    #[test]
    fn image_mime_is_mapped() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "pixel.png", &[137, 80, 78, 71]);
        write(dir.path(), "vector.svg", b"<svg xmlns='http://www.w3.org/2000/svg'/>");
        let root = root_str(&dir);
        let png = read_binary_base64_impl(&root, &format!("{root}/pixel.png")).unwrap();
        assert_eq!(png.mime, "image/png");
        let svg = read_binary_base64_impl(&root, &format!("{root}/vector.svg")).unwrap();
        assert_eq!(svg.mime, "image/svg+xml");
    }

    #[test]
    fn copies_file_into_same_folder_with_numbered_collision_names() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "foo.txt", b"one");
        let root = root_str(&dir);
        let source = format!("{root}/foo.txt");

        let first = copy_entry_impl(&root, &source, &root, &root).unwrap();
        assert_eq!(first.name, "foo copy.txt");
        assert_eq!(first.relative_path, "foo copy.txt");
        assert!(!first.is_dir);
        assert_eq!(fs::read_to_string(&first.path).unwrap(), "one");

        let second = copy_entry_impl(&root, &source, &root, &root).unwrap();
        assert_eq!(second.name, "foo copy 2.txt");
        assert_eq!(second.relative_path, "foo copy 2.txt");
        assert_eq!(fs::read_to_string(&second.path).unwrap(), "one");
    }

    #[test]
    fn copies_dotfiles_and_extensionless_files_without_splitting_names() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".gitignore", b"dist\n");
        write(dir.path(), "Makefile", b"all:\n");
        let root = root_str(&dir);

        let dotfile = copy_entry_impl(&root, &format!("{root}/.gitignore"), &root, &root).unwrap();
        assert_eq!(dotfile.name, ".gitignore copy");
        assert_eq!(fs::read_to_string(&dotfile.path).unwrap(), "dist\n");

        let makefile = copy_entry_impl(&root, &format!("{root}/Makefile"), &root, &root).unwrap();
        assert_eq!(makefile.name, "Makefile copy");
        assert_eq!(fs::read_to_string(&makefile.path).unwrap(), "all:\n");
    }

    #[test]
    fn copies_folders_recursively_and_preserves_dotted_folder_names() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "src/a.txt", b"a");
        write(dir.path(), "src/nested/b.txt", b"b");
        write(dir.path(), "src/.hidden", b"hidden");
        fs::create_dir(dir.path().join("other")).unwrap();
        write(dir.path(), "v1.0/inner.txt", b"inner");
        let root = root_str(&dir);

        let into_other = copy_entry_impl(
            &root,
            &format!("{root}/src"),
            &root,
            &format!("{root}/other"),
        )
        .unwrap();
        assert_eq!(into_other.name, "src");
        assert_eq!(into_other.relative_path, "other/src");
        assert!(into_other.is_dir);
        assert_eq!(fs::read_to_string(dir.path().join("other/src/a.txt")).unwrap(), "a");
        assert_eq!(
            fs::read_to_string(dir.path().join("other/src/nested/b.txt")).unwrap(),
            "b"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("other/src/.hidden")).unwrap(),
            "hidden"
        );

        let same_folder =
            copy_entry_impl(&root, &format!("{root}/src"), &root, &root).unwrap();
        assert_eq!(same_folder.name, "src copy");
        assert_eq!(same_folder.relative_path, "src copy");
        assert_eq!(
            fs::read_to_string(dir.path().join("src copy/nested/b.txt")).unwrap(),
            "b"
        );

        let dotted =
            copy_entry_impl(&root, &format!("{root}/v1.0"), &root, &root).unwrap();
        assert_eq!(dotted.name, "v1.0 copy");
        assert_eq!(
            fs::read_to_string(dir.path().join("v1.0 copy/inner.txt")).unwrap(),
            "inner"
        );
    }

    #[test]
    fn copies_across_two_projects() {
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        write(source.path(), "doc.txt", b"cross");
        fs::create_dir(dest.path().join("inbox")).unwrap();
        let source_root = root_str(&source);
        let dest_root = root_str(&dest);

        let copied = copy_entry_impl(
            &source_root,
            &format!("{source_root}/doc.txt"),
            &dest_root,
            &format!("{dest_root}/inbox"),
        )
        .unwrap();
        assert_eq!(copied.name, "doc.txt");
        assert_eq!(copied.relative_path, "inbox/doc.txt");
        assert_eq!(fs::read_to_string(dest.path().join("inbox/doc.txt")).unwrap(), "cross");
    }

    #[test]
    fn rejects_copying_project_root_into_itself_or_descendants() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/nested")).unwrap();
        let root = root_str(&dir);

        let root_err = copy_entry_impl(&root, &root, &root, &root).unwrap_err();
        assert_eq!(root_err, "Cannot copy the project root");

        let self_err =
            copy_entry_impl(&root, &format!("{root}/src"), &root, &format!("{root}/src"))
                .unwrap_err();
        assert_eq!(self_err, "Cannot copy a folder into itself");

        let descendant_err = copy_entry_impl(
            &root,
            &format!("{root}/src"),
            &root,
            &format!("{root}/src/nested"),
        )
        .unwrap_err();
        assert_eq!(descendant_err, "Cannot copy a folder into itself");
    }

    #[test]
    fn rejects_traversal_and_outside_copy_paths() {
        let outer = tempfile::tempdir().unwrap();
        let root_dir = outer.path().join("project");
        fs::create_dir(&root_dir).unwrap();
        write(&root_dir, "ok.txt", b"ok");
        write(outer.path(), "secret.txt", b"secret");
        let root = root_dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let secret = outer.path().join("secret.txt");

        assert!(copy_entry_impl(&root, &secret.to_string_lossy(), &root, &root).is_err());
        assert!(copy_entry_impl(&root, &format!("{root}/../secret.txt"), &root, &root).is_err());
        assert!(copy_entry_impl(
            &root,
            &format!("{root}/ok.txt"),
            &root,
            &outer.path().to_string_lossy()
        )
        .is_err());
        assert!(copy_entry_impl(&root, &format!("{root}/ok.txt"), &root, "../").is_err());

        let not_dir = copy_entry_impl(
            &root,
            &format!("{root}/ok.txt"),
            &root,
            &format!("{root}/ok.txt"),
        )
        .unwrap_err();
        assert_eq!(not_dir, "Destination is not a directory");
        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
        assert!(!root_dir.join("ok copy.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn copy_recreates_symlinks_instead_of_following_them() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outer = tempfile::tempdir().unwrap();
        write(dir.path(), "src/target.txt", b"inside");
        write(outer.path(), "secret.txt", b"secret");
        fs::create_dir(dir.path().join("src/nested")).unwrap();
        symlink("target.txt", dir.path().join("src/link.txt")).unwrap();
        symlink(
            outer.path().join("secret.txt"),
            dir.path().join("src/nested/outside-link.txt"),
        )
        .unwrap();
        let root = root_str(&dir);

        let copied =
            copy_entry_impl(&root, &format!("{root}/src"), &root, &root).unwrap();
        assert_eq!(copied.name, "src copy");
        let copied_dir = Path::new(&copied.path);

        let internal_link = copied_dir.join("link.txt");
        assert!(fs::symlink_metadata(&internal_link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&internal_link).unwrap(), PathBuf::from("target.txt"));
        assert_eq!(fs::read_to_string(&internal_link).unwrap(), "inside");

        let outside_link = copied_dir.join("nested/outside-link.txt");
        assert!(fs::symlink_metadata(&outside_link).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_link(&outside_link).unwrap(),
            outer.path().join("secret.txt")
        );
    }

    #[test]
    fn imports_multiple_external_files_and_a_folder() {
        let project = tempfile::tempdir().unwrap();
        fs::create_dir(project.path().join("inbox")).unwrap();
        let external = tempfile::tempdir().unwrap();
        write(external.path(), "a.txt", b"a");
        write(external.path(), "b.txt", b"b");
        write(external.path(), "folder/nested/c.txt", b"c");
        write(external.path(), "folder/.hidden", b"h");
        let root = root_str(&project);
        let ext = external.path().canonicalize().unwrap().to_string_lossy().into_owned();

        let sources = vec![
            format!("{ext}/a.txt"),
            String::new(),
            format!("{ext}/b.txt"),
            format!("{ext}/folder"),
        ];
        let imported = import_entries_impl(&sources, &root, &format!("{root}/inbox")).unwrap();
        let names: Vec<_> = imported.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["a.txt", "b.txt", "folder"]);
        assert_eq!(imported[0].relative_path, "inbox/a.txt");
        assert_eq!(imported[1].relative_path, "inbox/b.txt");
        assert_eq!(imported[2].relative_path, "inbox/folder");
        assert!(imported[2].is_dir);
        assert_eq!(fs::read_to_string(project.path().join("inbox/a.txt")).unwrap(), "a");
        assert_eq!(
            fs::read_to_string(project.path().join("inbox/folder/nested/c.txt")).unwrap(),
            "c"
        );
        assert_eq!(
            fs::read_to_string(project.path().join("inbox/folder/.hidden")).unwrap(),
            "h"
        );
    }

    #[test]
    fn import_auto_renames_matching_destination_names() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "note.txt", b"local");
        write(project.path(), "src/old.txt", b"old");
        let external = tempfile::tempdir().unwrap();
        write(external.path(), "note.txt", b"external");
        write(external.path(), "src/new.txt", b"new");
        let root = root_str(&project);
        let ext = external.path().canonicalize().unwrap().to_string_lossy().into_owned();

        let imported = import_entries_impl(
            &[format!("{ext}/note.txt"), format!("{ext}/src")],
            &root,
            &root,
        )
        .unwrap();
        let names: Vec<_> = imported.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["note copy.txt", "src copy"]);
        assert_eq!(fs::read_to_string(project.path().join("note copy.txt")).unwrap(), "external");
        assert_eq!(
            fs::read_to_string(project.path().join("src copy/new.txt")).unwrap(),
            "new"
        );
    }

    #[test]
    fn import_rejects_folder_into_itself_or_descendant() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src/nested")).unwrap();
        let root = root_str(&dir);
        let sources = vec![format!("{root}/src")];

        let self_err =
            import_entries_impl(&sources, &root, &format!("{root}/src")).unwrap_err();
        assert_eq!(self_err, "Cannot copy a folder into itself");

        let descendant_err =
            import_entries_impl(&sources, &root, &format!("{root}/src/nested")).unwrap_err();
        assert_eq!(descendant_err, "Cannot copy a folder into itself");
    }

    #[test]
    fn import_rejects_invalid_destination_directory() {
        let outer = tempfile::tempdir().unwrap();
        let project = outer.path().join("project");
        fs::create_dir_all(project.join("ok")).unwrap();
        write(&project, "file.txt", b"file");
        let external = tempfile::tempdir().unwrap();
        write(external.path(), "item.txt", b"item");
        let root = project.canonicalize().unwrap().to_string_lossy().into_owned();
        let source = vec![external
            .path()
            .canonicalize()
            .unwrap()
            .join("item.txt")
            .to_string_lossy()
            .into_owned()];

        let not_dir =
            import_entries_impl(&source, &root, &format!("{root}/file.txt")).unwrap_err();
        assert_eq!(not_dir, "Destination is not a directory");

        assert!(import_entries_impl(&source, &root, "../").is_err());
        assert!(import_entries_impl(&source, &root, &outer.path().to_string_lossy()).is_err());
        assert!(import_entries_impl(
            &source,
            &outer.path().join("missing").to_string_lossy(),
            "anywhere"
        )
        .is_err());
        assert!(import_entries_impl(&source, &root, &format!("{root}/missing")).is_err());
    }

    #[test]
    fn import_rejects_missing_source_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = root_str(&dir);
        let missing = format!("{root}/does-not-exist.txt");
        let err = import_entries_impl(&[missing], &root, &root).unwrap_err();
        assert!(err.contains("Source path not found"));
        assert!(import_entries_impl(&[], &root, &root).unwrap().is_empty());
    }

    #[test]
    fn validate_trash_target_accepts_items_and_rejects_root_and_traversal() {
        let outer = tempfile::tempdir().unwrap();
        let root_dir = outer.path().join("project");
        fs::create_dir_all(root_dir.join("folder/nested")).unwrap();
        write(&root_dir, "ok.txt", b"ok");
        write(outer.path(), "secret.txt", b"secret");
        let root = root_dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let canonical_root_path = PathBuf::from(&root);
        let secret = outer.path().join("secret.txt");

        assert_eq!(
            validate_trash_target(&root, &format!("{root}/ok.txt")).unwrap(),
            canonical_root_path.join("ok.txt")
        );
        assert_eq!(
            validate_trash_target(&root, &format!("{root}/folder")).unwrap(),
            canonical_root_path.join("folder")
        );

        let root_err = validate_trash_target(&root, &root).unwrap_err();
        assert_eq!(root_err, "Cannot delete the project root");
        assert_eq!(
            validate_trash_target(&root, "").unwrap_err(),
            "Cannot delete the project root"
        );

        assert!(validate_trash_target(&root, secret.to_string_lossy().as_ref()).is_err());
        assert!(validate_trash_target(&root, &format!("{root}/../secret.txt")).is_err());
        assert!(validate_trash_target(&root, &format!("{root}/missing.txt")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn import_preserves_symlinks_without_following_targets() {
        use std::os::unix::fs::symlink;
        let project = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let outer = tempfile::tempdir().unwrap();
        write(external.path(), "src/target.txt", b"inside");
        fs::create_dir(external.path().join("src/nested")).unwrap();
        write(outer.path(), "secret.txt", b"secret");
        symlink("target.txt", external.path().join("src/link.txt")).unwrap();
        symlink("nested", external.path().join("src/dir-link")).unwrap();
        symlink(
            outer.path().join("secret.txt"),
            external.path().join("src/outside-link.txt"),
        )
        .unwrap();
        let root = root_str(&project);
        let ext = external.path().canonicalize().unwrap().to_string_lossy().into_owned();

        let imported =
            import_entries_impl(&[format!("{ext}/src")], &root, &root).unwrap();
        assert_eq!(imported.len(), 1);
        let copied_dir = Path::new(&imported[0].path);

        let link = copied_dir.join("link.txt");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("target.txt"));
        assert_eq!(fs::read_to_string(&link).unwrap(), "inside");

        let dir_link = copied_dir.join("dir-link");
        assert!(fs::symlink_metadata(&dir_link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&dir_link).unwrap(), PathBuf::from("nested"));

        let outside_link = copied_dir.join("outside-link.txt");
        assert!(fs::symlink_metadata(&outside_link).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_link(&outside_link).unwrap(),
            outer.path().join("secret.txt")
        );
    }
}
