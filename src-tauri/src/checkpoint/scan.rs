//! Lists a project without reading file contents.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use super::control::{Control, Phase, Progress};
use super::manifest::{
    Entry, EntryKind, Manifest, NotProtected, RelPath, SkipReason, Skipped, Stamp,
};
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

/// Files that decide whether the folder they are in is left out.
pub(super) const TAG_FILES: [&str; 2] = ["CACHEDIR.TAG", "pyvenv.cfg"];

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

pub(crate) fn unix_mode(meta: &fs::Metadata) -> Option<u32> {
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
pub(crate) fn file_id(path: &Path) -> Option<(u64, u64)> {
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

/// Where to look, and what to leave out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scope {
    pub root: PathBuf,
    /// Farledge's checkpoint folder, which sits inside the project when that is
    /// e.g. the home folder.
    pub own_data: PathBuf,
    /// Folders the user excluded.
    pub skip: Vec<RelPath>,
}

impl Scope {
    /// Whether to leave out the folder at this relative path.
    pub(super) fn skip_reason(&self, relative: &Path, meta: &fs::Metadata) -> Option<SkipReason> {
        let path = self.root.join(relative);
        if path == self.own_data {
            Some(SkipReason::Checkpoints)
        } else if self.skip.iter().any(|chosen| chosen.0 == relative) {
            Some(SkipReason::UserChoice)
        } else if platform::is_online_only(meta) {
            None
        } else {
            skip_directory(&path, relative.file_name()?)
        }
    }

    /// A real folder, not a link to one, that is not left out.
    fn is_open_folder(&self, relative: &Path) -> bool {
        fs::symlink_metadata(self.root.join(relative))
            .is_ok_and(|meta| meta.is_dir() && self.skip_reason(relative, &meta).is_none())
    }
}

struct Listing {
    /// With their index in `found`.
    subfolders: Vec<(PathBuf, usize)>,
    /// Set when some of the contents may be missing.
    problem: Option<io::Error>,
}

struct Scanner<'a> {
    scope: &'a Scope,
    control: &'a Control,
    result: Scan,
}

impl<'a> Scanner<'a> {
    fn new(scope: &'a Scope, control: &'a Control) -> Self {
        Self {
            scope,
            control,
            result: Scan {
                found: Vec::new(),
                skipped: Vec::new(),
            },
        }
    }

    /// Add what is directly inside a folder.
    fn list(&mut self, parent: &Path) -> Result<Listing> {
        let result = &mut self.result;
        self.control.step(Progress {
            phase: Phase::Scanning,
            items: result.found.len() as u64,
            total_items: None,
            bytes: 0,
            total_bytes: 0,
        })?;
        let mut listing = Listing {
            subfolders: Vec::new(),
            problem: None,
        };
        let items = match fs::read_dir(self.scope.root.join(parent)) {
            Ok(items) => items,
            Err(err) => {
                listing.problem = Some(err);
                return Ok(listing);
            }
        };
        for item in items {
            let item = match item {
                Ok(item) => item,
                Err(err) => {
                    listing.problem = Some(err);
                    continue;
                }
            };
            let name = item.file_name();
            let relative = parent.join(&name);
            let path = self.scope.root.join(&relative);
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                // Deleted since it was listed.
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => {
                    listing.problem = Some(err);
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
                if let Some(reason) = self.scope.skip_reason(&relative, &meta) {
                    result.skipped.push(Skipped {
                        path: RelPath(relative),
                        reason,
                    });
                    continue;
                }
                let unlisted = if platform::is_online_only(&meta) {
                    Some(NotProtected::OnlineOnly)
                } else {
                    listing
                        .subfolders
                        .push((relative.clone(), result.found.len()));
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
        Ok(listing)
    }

    /// Add everything below these folders.
    fn descend(&mut self, mut pending: Vec<(PathBuf, usize)>) -> Result<()> {
        while let Some((folder, index)) = pending.pop() {
            let listing = self.list(&folder)?;
            if listing.problem.is_some() {
                self.result.found[index].kind = FoundKind::Directory {
                    unlisted: Some(NotProtected::Unreadable),
                };
            }
            pending.extend(listing.subfolders);
        }
        Ok(())
    }

    fn finish(mut self) -> Scan {
        self.result.found.sort_by(|a, b| a.path.cmp(&b.path));
        self.result.skipped.sort_by(|a, b| a.path.cmp(&b.path));
        self.result
    }
}

/// Fails only when the root itself cannot be listed.
pub fn scan(scope: &Scope, control: &Control) -> Result<Scan> {
    let mut scanner = Scanner::new(scope, control);
    let listing = scanner.list(Path::new(""))?;
    if let Some(err) = listing.problem {
        return Err(err.into());
    }
    scanner.descend(listing.subfolders)?;
    Ok(scanner.finish())
}

/// A scan of only some folders.
pub struct Update {
    /// Entries of the earlier checkpoint that were not looked at again.
    pub kept: Vec<Entry>,
    /// `found` holds only what was looked at, `skipped` is complete.
    pub scan: Scan,
}

/// Like `scan`, but look only where something changed since `base`. The value
/// of each changed path says whether it may be a different folder than before,
/// so that nothing about its contents is known. Returns `None` when a full scan
/// is needed.
///
/// A changed path only says which folder to list again. Names are always taken
/// from the listing, because on filesystems that ignore case an outdated name
/// still leads to the file.
pub fn rescan(
    scope: &Scope,
    base: &Manifest,
    changed: &BTreeMap<PathBuf, bool>,
    control: &Control,
) -> Result<Option<Update>> {
    let root = Path::new("");
    let known: HashSet<&Path> = base
        .entries
        .iter()
        .filter(|entry| matches!(entry.kind, EntryKind::Directory { unlisted: None }))
        .map(|entry| entry.path.0.as_path())
        .collect();

    let mut to_list = BTreeSet::new();
    let mut replaced = HashSet::new();
    // Folders that lead to a change and are not as expected.
    let mut unexpected = BTreeSet::new();
    let mut confirmed = HashSet::new();
    // Try again to protect what could not be protected before.
    let unprotected = base
        .not_protected()
        .filter(|(_, reason)| *reason != NotProtected::SpecialFile)
        .map(|(path, _)| (path.0.as_path(), false));
    let changed = changed.iter().map(|(path, new)| (path.as_path(), *new));
    for (path, is_new) in changed.chain(unprotected) {
        let Some(parent) = path.parent() else {
            if is_new {
                return Ok(None);
            }
            to_list.insert(root);
            continue;
        };
        let mut leading: Vec<&Path> = parent.ancestors().filter(|dir| *dir != root).collect();
        leading.reverse();
        let mut is_expected = |dir: &Path| {
            confirmed.contains(dir)
                || (known.contains(dir)
                    && scope.is_open_folder(dir)
                    && confirmed.insert(dir.to_path_buf()))
        };
        if let Some(dir) = leading.into_iter().find(|dir| !is_expected(dir)) {
            to_list.insert(dir.parent().unwrap_or(root));
            replaced.insert(dir);
            unexpected.insert(dir);
            continue;
        }
        to_list.insert(parent);
        if is_new {
            replaced.insert(path);
        } else if is_expected(path) {
            to_list.insert(path);
        }
    }
    // These are listed from scratch with the folder above them.
    to_list.retain(|dir| !dir.ancestors().any(|above| replaced.contains(above)));

    let mut scanner = Scanner::new(scope, control);
    let mut unchanged_folders = HashSet::new();
    let mut pending = Vec::new();
    for dir in &to_list {
        let listing = scanner.list(dir)?;
        if listing.problem.is_some() {
            return Ok(None);
        }
        for (folder, index) in listing.subfolders {
            if known.contains(folder.as_path()) && !replaced.contains(folder.as_path()) {
                unchanged_folders.insert(folder);
            } else {
                pending.push((folder, index));
            }
        }
    }
    scanner.descend(pending)?;
    let mut scan = scanner.finish();

    let mut kept = Vec::new();
    let mut dropped: HashSet<&Path> = HashSet::new();
    let mut dropping: Option<&Path> = None;
    for entry in &base.entries {
        let path = entry.path.0.as_path();
        // Sorted, so the contents of a folder directly follow it.
        if dropping.is_some_and(|dir| path.starts_with(dir)) {
            continue;
        }
        dropping = None;
        if !path.parent().is_some_and(|parent| to_list.contains(parent)) {
            kept.push(entry.clone());
        } else if matches!(entry.kind, EntryKind::Directory { .. })
            && !unchanged_folders.contains(path)
        {
            dropped.insert(path);
            dropping = Some(path);
        }
    }

    // The project can change while it is looked at. Everything must still have
    // a folder to be in, and folders that led to a change must have been found.
    let folders: HashSet<&Path> = kept
        .iter()
        .filter(|entry| matches!(entry.kind, EntryKind::Directory { .. }))
        .map(|entry| entry.path.0.as_path())
        .chain(
            scan.found
                .iter()
                .filter(|found| matches!(found.kind, FoundKind::Directory { .. }))
                .map(|found| found.path.as_path()),
        )
        .collect();
    let has_folder = |path: &Path| {
        path.parent()
            .is_some_and(|parent| parent == root || folders.contains(parent))
    };
    let was_found = |dir: &Path| {
        folders.contains(dir)
            || scan.skipped.iter().any(|skipped| skipped.path.0 == dir)
            || !fs::symlink_metadata(scope.root.join(dir)).is_ok_and(|meta| meta.is_dir())
    };
    let is_consistent = scan.found.iter().all(|found| has_folder(&found.path))
        && kept.iter().all(|entry| has_folder(&entry.path.0))
        && unexpected.iter().all(|dir| {
            // Inside another one, which was listed from scratch.
            dir.ancestors()
                .skip(1)
                .any(|above| replaced.contains(above))
                || was_found(dir)
        });
    if !is_consistent {
        return Ok(None);
    }

    let still_skipped = base.skipped.iter().filter(|skipped| {
        let path = skipped.path.0.as_path();
        !path.parent().is_some_and(|parent| to_list.contains(parent))
            && !path.ancestors().any(|above| dropped.contains(above))
    });
    scan.skipped.extend(still_skipped.cloned());
    scan.skipped.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(Some(Update { kept, scan }))
}
