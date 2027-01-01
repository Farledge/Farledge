//! Lists a project without reading file contents.

use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use super::control::{Control, Phase, Progress};
use super::manifest::{NotProtected, RelPath, SkipReason, Skipped, Stamp};
use super::platform;
use super::service::Result;
use crate::commands::fs::is_temp_file_name;

pub enum FoundKind {
    File {
        stamp: Stamp,
        /// Set when the file must not be read.
        blocked: Option<NotProtected>,
    },
    Directory {
        unlisted: Option<NotProtected>,
    },
    Symlink {
        target: PathBuf,
    },
    Other(NotProtected),
}

pub struct Found {
    pub path: PathBuf,
    pub kind: FoundKind,
    pub mode: Option<u32>,
    pub readonly: bool,
}

pub struct Scan {
    pub found: Vec<Found>,
    pub skipped: Vec<Skipped>,
}

/// Marks a directory as a regenerable cache: https://bford.info/cachedir/
/// Cargo, pytest, mypy and ruff all write it.
const CACHE_TAG: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

fn has_cache_tag(dir: &Path) -> bool {
    let path = dir.join("CACHEDIR.TAG");
    if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    let mut start = Vec::new();
    platform::open_source(&path)
        .and_then(|file| file.take(CACHE_TAG.len() as u64).read_to_end(&mut start))
        .is_ok()
        && start == CACHE_TAG
}

/// Folders that tools recreate. Names such as `target` or `dist` are not enough
/// on their own, because they may hold someone's work.
fn skip_directory(dir: &Path, name: &OsStr) -> Option<SkipReason> {
    if name == ".git" {
        Some(SkipReason::VersionControl)
    } else if name == "node_modules" {
        Some(SkipReason::Dependencies)
    } else if name == "__pycache__" || has_cache_tag(dir) {
        Some(SkipReason::Cache)
    } else if fs::symlink_metadata(dir.join("pyvenv.cfg")).is_ok_and(|meta| meta.is_file()) {
        Some(SkipReason::Dependencies)
    } else {
        None
    }
}

pub(super) fn unix_mode(meta: &fs::Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(meta.permissions().mode() & 0o7777)
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// Identifies a file or folder whatever name it is reached by. Unix only.
pub(super) fn file_id(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path).ok()?;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// Fails only when the root itself cannot be listed. `own_data` is Farledge's
/// checkpoint folder, which sits inside the project when that is e.g. the home
/// folder. `skip` holds the folders the user excluded.
pub fn scan(root: &Path, own_data: &Path, skip: &[RelPath], control: &Control) -> Result<Scan> {
    let mut result = Scan {
        found: Vec::new(),
        skipped: Vec::new(),
    };
    // Each folder with its index in `found`; the root has none.
    let mut pending: Vec<(PathBuf, Option<usize>)> = vec![(PathBuf::new(), None)];

    while let Some((parent, index)) = pending.pop() {
        control.step(Progress {
            phase: Phase::Scanning,
            items: result.found.len() as u64,
            total_items: None,
            bytes: 0,
            total_bytes: 0,
        })?;
        let listing = match (fs::read_dir(root.join(&parent)), index) {
            (Ok(listing), _) => listing,
            (Err(err), None) => return Err(err.into()),
            (Err(_), Some(index)) => {
                result.found[index].kind = FoundKind::Directory {
                    unlisted: Some(NotProtected::Unreadable),
                };
                continue;
            }
        };
        let mut incomplete = false;
        for item in listing {
            let Ok(item) = item else {
                incomplete = true;
                continue;
            };
            let name = item.file_name();
            let relative = parent.join(&name);
            let path = root.join(&relative);
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                // Deleted since it was listed.
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    incomplete = true;
                    continue;
                }
            };
            let file_type = meta.file_type();

            let kind = if file_type.is_symlink() {
                match fs::read_link(&path) {
                    Ok(target) => FoundKind::Symlink { target },
                    Err(_) => FoundKind::Other(NotProtected::Unreadable),
                }
            } else if file_type.is_dir() {
                let skip = if path == own_data {
                    Some(SkipReason::Checkpoints)
                } else if skip.iter().any(|chosen| chosen.0 == relative) {
                    Some(SkipReason::UserChoice)
                } else if platform::is_online_only(&meta) {
                    None
                } else {
                    skip_directory(&path, &name)
                };
                if let Some(reason) = skip {
                    result.skipped.push(Skipped {
                        path: RelPath(relative),
                        reason,
                    });
                    continue;
                }
                let unlisted = if platform::is_online_only(&meta) {
                    Some(NotProtected::OnlineOnly)
                } else {
                    pending.push((relative.clone(), Some(result.found.len())));
                    None
                };
                FoundKind::Directory { unlisted }
            } else if file_type.is_file() {
                // In worktrees and submodules `.git` is a file.
                if name == ".git" {
                    result.skipped.push(Skipped {
                        path: RelPath(relative),
                        reason: SkipReason::VersionControl,
                    });
                    continue;
                }
                if is_temp_file_name(&name.to_string_lossy()) {
                    continue;
                }
                match Stamp::of(&meta) {
                    Ok(stamp) => FoundKind::File {
                        stamp,
                        blocked: platform::is_online_only(&meta)
                            .then_some(NotProtected::OnlineOnly),
                    },
                    Err(_) => FoundKind::Other(NotProtected::Unreadable),
                }
            } else {
                FoundKind::Other(NotProtected::SpecialFile)
            };
            result.found.push(Found {
                path: relative,
                kind,
                mode: unix_mode(&meta),
                readonly: meta.permissions().readonly(),
            });
        }
        if incomplete {
            let Some(index) = index else {
                return Err(io::Error::new(
                    io::ErrorKind::Other,
                    "The project folder could not be listed completely",
                )
                .into());
            };
            result.found[index].kind = FoundKind::Directory {
                unlisted: Some(NotProtected::Unreadable),
            };
        }
    }
    result.found.sort_by(|a, b| a.path.cmp(&b.path));
    result.skipped.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(result)
}
