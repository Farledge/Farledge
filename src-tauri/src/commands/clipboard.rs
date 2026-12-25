//! System clipboard bridge for Finder file copy/paste.
//!
//! Writes validated project paths as file URLs to the macOS general pasteboard,
//! and reads file URLs pasted from Finder back into absolute paths. On other
//! platforms these are no-ops so the in-app clipboard still works.

use std::path::{Path, PathBuf};

use super::fs::{canonical_root, resolve_entry};

/// Validate that every path belongs to the project and none is the root itself.
pub fn validate_clipboard_sources(root: &str, paths: &[String]) -> Result<Vec<PathBuf>, String> {
    let root_path = canonical_root(root)?;
    let mut validated = Vec::with_capacity(paths.len());
    for path in paths {
        let resolved = match resolve_entry(&root_path, path) {
            Ok(resolved) => resolved,
            Err(err) => {
                let candidate = if Path::new(path).is_absolute() {
                    PathBuf::from(path)
                } else {
                    root_path.join(path)
                };
                if candidate.canonicalize().ok().as_deref() == Some(root_path.as_path()) {
                    return Err("Cannot copy the project root".into());
                }
                return Err(err);
            }
        };
        if resolved == root_path {
            return Err("Cannot copy the project root".into());
        }
        validated.push(resolved);
    }
    Ok(validated)
}

#[cfg(target_os = "macos")]
fn write_clipboard_paths_macos(paths: &[PathBuf]) -> Result<(), String> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSURL, NSString};

    autoreleasepool(|_pool| {
        let pasteboard = NSPasteboard::generalPasteboard();
        pasteboard.clearContents();
        let objects: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = paths
            .iter()
            .map(|path| {
                let path_string = NSString::from_str(&path.to_string_lossy());
                let url = NSURL::fileURLWithPath(&path_string);
                ProtocolObject::from_retained(url)
            })
            .collect();
        let array = NSArray::from_retained_slice(&objects);
        if pasteboard.writeObjects(&array) {
            Ok(())
        } else {
            Err("Could not write files to the system clipboard".into())
        }
    })
}

#[cfg(target_os = "macos")]
fn read_clipboard_paths_macos() -> Result<Vec<String>, String> {
    use std::collections::HashSet;

    use objc2::rc::autoreleasepool;
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL};
    use objc2_foundation::NSURL;

    autoreleasepool(|_pool| {
        let pasteboard = NSPasteboard::generalPasteboard();
        let Some(items) = pasteboard.pasteboardItems() else {
            return Ok(Vec::new());
        };
        let mut paths = Vec::new();
        let mut seen = HashSet::new();
        let file_url_type = unsafe { NSPasteboardTypeFileURL };
        for item in items.to_vec() {
            let Some(raw) = item.stringForType(file_url_type) else {
                continue;
            };
            let Some(url) = NSURL::URLWithString(&raw) else {
                continue;
            };
            let file_url = url.filePathURL().unwrap_or(url);
            let Some(path) = file_url.path() else {
                continue;
            };
            let path = path.to_string();
            if !seen.insert(path.clone()) {
                continue;
            }
            if Path::new(&path).symlink_metadata().is_ok() {
                paths.push(path);
            }
        }
        Ok(paths)
    })
}

#[cfg(target_os = "macos")]
fn write_clipboard_paths(paths: &[PathBuf]) -> Result<(), String> {
    write_clipboard_paths_macos(paths)
}

#[cfg(not(target_os = "macos"))]
fn write_clipboard_paths(_paths: &[PathBuf]) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "macos")]
fn read_clipboard_paths() -> Result<Vec<String>, String> {
    read_clipboard_paths_macos()
}

#[cfg(not(target_os = "macos"))]
fn read_clipboard_paths() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// Synchronous command: runs on the main thread, as AppKit pasteboard access expects.
#[tauri::command]
pub fn write_clipboard_files(root: String, paths: Vec<String>) -> Result<(), String> {
    let validated = validate_clipboard_sources(&root, &paths)?;
    write_clipboard_paths(&validated)
}

/// Synchronous command: runs on the main thread, as AppKit pasteboard access expects.
#[tauri::command]
pub fn read_clipboard_files() -> Result<Vec<String>, String> {
    read_clipboard_paths()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root_str(root: &tempfile::TempDir) -> String {
        root.path().canonicalize().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn validates_paths_inside_the_project_and_rejects_root() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ok.txt"), b"ok").unwrap();
        let root = root_str(&dir);

        let ok = validate_clipboard_sources(&root, &[format!("{root}/ok.txt")]).unwrap();
        assert_eq!(ok, vec![PathBuf::from(&root).join("ok.txt")]);
        assert!(validate_clipboard_sources(&root, &[]).unwrap().is_empty());

        let root_err = validate_clipboard_sources(&root, &[root.clone()]).unwrap_err();
        assert_eq!(root_err, "Cannot copy the project root");
    }

    #[test]
    fn rejects_outside_and_traversal_paths() {
        let outer = tempfile::tempdir().unwrap();
        let root_dir = outer.path().join("project");
        std::fs::create_dir(&root_dir).unwrap();
        std::fs::write(root_dir.join("ok.txt"), b"ok").unwrap();
        std::fs::write(outer.path().join("secret.txt"), b"secret").unwrap();
        let root = root_dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let secret = outer.path().join("secret.txt");

        assert!(validate_clipboard_sources(&root, &[secret.to_string_lossy().into_owned()]).is_err());
        assert!(validate_clipboard_sources(&root, &[format!("{root}/../secret.txt")]).is_err());
        assert!(validate_clipboard_sources(&root, &[format!("{root}/missing.txt")]).is_err());
    }
}
