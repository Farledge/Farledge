//! Filesystem commands for Farledge.
//!
//! Every command receives the project `root` and validates that the requested
//! path resolves inside it (including through symlinks) before touching disk.
//! The pure `*_impl` helpers are unit-tested without a Tauri runtime.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Serialize;

/// Text files larger than this are flagged `tooLarge` instead of being read into the webview.
pub const MAX_TEXT_BYTES: u64 = 5 * 1024 * 1024;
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
        });
    }
    let bytes = fs::read(&file_path).map_err(|err| format!("Cannot read file: {err}"))?;
    if bytes.contains(&0) {
        return Ok(FileReadResult {
            content: String::new(),
            size,
            modified_ms: modified,
            binary: true,
            too_large: false,
        });
    }
    match String::from_utf8(bytes) {
        Ok(content) => Ok(FileReadResult {
            content,
            size,
            modified_ms: modified,
            binary: false,
            too_large: false,
        }),
        Err(_) => Ok(FileReadResult {
            content: String::new(),
            size,
            modified_ms: modified,
            binary: true,
            too_large: false,
        }),
    }
}

fn mime_for_extension(ext: Option<&str>) -> &'static str {
    match ext {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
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

pub fn write_text_file_impl(root: &str, path: &str, content: &str) -> Result<(), String> {
    let root_path = canonical_root(root)?;
    let file_path = resolve_existing(&root_path, path)?;
    let meta = fs::metadata(&file_path).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if !meta.is_file() {
        return Err("Path is not a file".into());
    }
    let mut file = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&file_path)
        .map_err(|err| format!("Cannot write file: {err}"))?;
    file.write_all(content.as_bytes())
        .map_err(|err| format!("Cannot write file: {err}"))?;
    file.flush()
        .map_err(|err| format!("Cannot write file: {err}"))?;
    Ok(())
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
pub fn list_dir(root: String, dir: String, show_hidden: bool) -> Result<Vec<DirEntry>, String> {
    list_dir_impl(&root, &dir, show_hidden)
}

#[tauri::command]
pub fn read_text_file(root: String, path: String) -> Result<FileReadResult, String> {
    read_text_file_impl(&root, &path)
}

#[tauri::command]
pub fn read_binary_base64(root: String, path: String) -> Result<BinaryReadResult, String> {
    read_binary_base64_impl(&root, &path)
}

#[tauri::command]
pub fn write_text_file(root: String, path: String, content: String) -> Result<(), String> {
    write_text_file_impl(&root, &path, &content)
}

#[tauri::command]
pub fn create_entry(
    root: String,
    parent_dir: String,
    name: String,
    is_dir: bool,
) -> Result<DirEntry, String> {
    create_entry_impl(&root, &parent_dir, &name, is_dir)
}

#[tauri::command]
pub fn rename_entry(root: String, old_path: String, new_name: String) -> Result<DirEntry, String> {
    rename_entry_impl(&root, &old_path, &new_name)
}

#[tauri::command]
pub fn delete_entry(root: String, path: String) -> Result<(), String> {
    delete_entry_impl(&root, &path)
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
        assert!(write_text_file_impl(&root, &format!("{root}/../secret.txt"), "pwned").is_err());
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
        assert!(write_text_file_impl(&root, &format!("{root}/link.txt"), "pwned").is_err());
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

        write_text_file_impl(&root, &file.path, "# Hello").unwrap();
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
}
