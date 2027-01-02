//! Lists what belongs into the next version, without reading file contents.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use gix::worktree::stack::state::ignore::Source;
use serde::{Deserialize, Serialize};

use super::store::{HistoryError, Result};
use crate::checkpoint::{platform, Control, Phase, Progress, RelPath, Stamp};
use crate::commands::fs::is_temp_file_name;

/// Why something is not in the history.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Excluded {
    /// Over the size limit.
    TooLarge,
    /// Matches a `.gitignore` file.
    Ignored,
    Unreadable,
    /// Reading it would trigger a cloud download.
    OnlineOnly,
    /// It was modified during every attempt to save it.
    KeptChanging,
    /// A socket, pipe or device.
    SpecialFile,
    /// A folder that is a Git repository of its own.
    UsesGit,
    /// Farledge's own data folder.
    OwnData,
}

/// A file or folder that is not in a version.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotIncluded {
    pub path: RelPath,
    pub reason: Excluded,
    pub is_folder: bool,
    /// To notice later that it changed. Unknown for folders.
    pub size: Option<u64>,
    pub modified_ns: Option<i64>,
}

impl NotIncluded {
    pub(super) fn file(path: PathBuf, reason: Excluded, meta: Option<&fs::Metadata>) -> Self {
        let stamp = meta.and_then(|meta| Stamp::of(meta).ok());
        Self {
            path: RelPath(path),
            reason,
            is_folder: false,
            size: stamp.as_ref().map(|stamp| stamp.size),
            modified_ns: stamp.map(|stamp| stamp.modified_ns),
        }
    }

    fn folder(path: PathBuf, reason: Excluded) -> Self {
        Self {
            path: RelPath(path),
            reason,
            is_folder: true,
            size: None,
            modified_ns: None,
        }
    }
}

pub(super) struct Found {
    pub path: PathBuf,
    pub is_link: bool,
}

pub(super) struct Scan {
    /// Sorted by path.
    pub found: Vec<Found>,
    pub not_included: Vec<NotIncluded>,
}

/// `repo` must have the project as its working folder.
pub(super) fn scan(
    repo: &gix::Repository,
    root: &Path,
    own_data: &Path,
    max_file: u64,
    control: &Control,
) -> Result<Scan> {
    let index = gix::index::State::new(gix::hash::Kind::Sha1);
    let mut ignored = repo.excludes(&index, None, Source::WorktreeThenIdMappingIfNotSkipped)?;
    let mut result = Scan {
        found: Vec::new(),
        not_included: Vec::new(),
    };
    let mut pending = vec![PathBuf::new()];
    while let Some(folder) = pending.pop() {
        control
            .step(Progress {
                phase: Phase::Scanning,
                items: result.found.len() as u64,
                total_items: None,
                bytes: 0,
                total_bytes: 0,
            })
            .map_err(|_| HistoryError::Cancelled)?;
        let is_root = folder.as_os_str().is_empty();
        // Listed first, because a repository inside leaves out all of it.
        let listed: io::Result<Vec<_>> = fs::read_dir(root.join(&folder))
            .and_then(|items| items.map(|item| Ok(item?.file_name())).collect());
        let names = match listed {
            Ok(names) => names,
            Err(err) if is_root => return Err(err.into()),
            // Deleted since it was listed.
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                result
                    .not_included
                    .push(NotIncluded::folder(folder, Excluded::Unreadable));
                continue;
            }
        };
        let is_git = |name: &std::ffi::OsStr| name.eq_ignore_ascii_case(".git");
        if !is_root && names.iter().any(|name| is_git(name)) {
            result
                .not_included
                .push(NotIncluded::folder(folder, Excluded::UsesGit));
            continue;
        }
        for name in names {
            if is_git(&name) || is_temp_file_name(&name.to_string_lossy()) {
                continue;
            }
            let relative = folder.join(&name);
            let path = root.join(&relative);
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    let item = NotIncluded::file(relative, Excluded::Unreadable, None);
                    result.not_included.push(item);
                    continue;
                }
            };
            let kind = meta.file_type();
            if path == own_data || path == own_data.join("history") {
                let item = NotIncluded::folder(relative, Excluded::OwnData);
                result.not_included.push(item);
                continue;
            }
            let mode = if kind.is_dir() {
                gix::index::entry::Mode::DIR
            } else {
                gix::index::entry::Mode::FILE
            };
            let is_ignored = ignored
                .at_path(relative.as_path(), Some(mode))?
                .is_excluded();
            let excluded = if is_ignored {
                Some(Excluded::Ignored)
            } else if platform::is_online_only(&meta) {
                Some(Excluded::OnlineOnly)
            } else if kind.is_dir() || kind.is_symlink() {
                None
            } else if !kind.is_file() {
                Some(Excluded::SpecialFile)
            } else if meta.len() > max_file {
                Some(Excluded::TooLarge)
            } else {
                None
            };
            match excluded {
                Some(reason) if kind.is_dir() => result
                    .not_included
                    .push(NotIncluded::folder(relative, reason)),
                Some(reason) => {
                    result
                        .not_included
                        .push(NotIncluded::file(relative, reason, Some(&meta)))
                }
                None if kind.is_dir() => pending.push(relative),
                None => result.found.push(Found {
                    path: relative,
                    is_link: kind.is_symlink(),
                }),
            }
        }
    }
    result.found.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(result)
}
