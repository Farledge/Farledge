//! Writes single files into a project, for checkpoints and for the history.
//! Each one is looked at again right before, and only touched if it is still
//! what the caller expects.

use std::fs;
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};

use super::manifest::Stamp;
use super::{platform, scan};
use crate::commands::fs::{replace_contents, temp_path_beside};

/// Returns `None` when there is no trash.
pub(crate) type TrashFn = dyn Fn(&Path) -> Option<Result<(), String>> + Send + Sync;

/// What is at a path right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Now {
    Missing,
    File(Stamp),
    Symlink(PathBuf),
    Directory,
    /// Something else, or unknown because it cannot be read.
    Other,
    /// A parent folder was replaced by something that is not a folder. If that
    /// is a link, writing here could end up outside the project.
    ParentReplaced,
}

pub(crate) fn look(root: &Path, relative: &Path) -> Now {
    let mut parent = root.to_path_buf();
    for part in relative.parent().into_iter().flat_map(Path::components) {
        parent.push(part);
        match fs::symlink_metadata(&parent) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Now::ParentReplaced,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Now::Missing,
            Err(_) => return Now::Other,
        }
    }
    let path = root.join(relative);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Now::Missing,
        Err(_) => return Now::Other,
    };
    if meta.is_dir() {
        Now::Directory
    } else if meta.is_file() {
        Stamp::of(&meta).map_or(Now::Other, Now::File)
    } else if meta.file_type().is_symlink() {
        fs::read_link(&path).map_or(Now::Other, Now::Symlink)
    } else {
        Now::Other
    }
}

pub(crate) fn has_permissions(path: &Path, mode: Option<u32>, readonly: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| match mode {
        Some(mode) => scan::unix_mode(&meta) == Some(mode),
        None => meta.permissions().readonly() == readonly,
    })
}

/// `path` must not be a symlink.
pub(crate) fn set_permissions(path: &Path, mode: Option<u32>, readonly: bool) -> io::Result<()> {
    if has_permissions(path, mode, readonly) {
        return Ok(());
    }
    let mut permissions = fs::symlink_metadata(path)?.permissions();
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(mode);
        return fs::set_permissions(path, permissions);
    }
    permissions.set_readonly(readonly);
    fs::set_permissions(path, permissions)
}

/// Let the owner write, so that a read-only file can be replaced.
fn make_writable(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    let mut permissions = meta.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(permissions.mode() | 0o200);
    }
    #[cfg(not(unix))]
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions)
}

/// Give a finished temporary file its real name, unless that name is taken.
fn move_to_free_name(temp: &Path, target: &Path) -> io::Result<()> {
    // Unlike a rename, creating a link never replaces an existing file.
    match fs::hard_link(temp, target) {
        Ok(()) => fs::remove_file(temp),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Err(err),
        // Not every filesystem has hard links.
        Err(_) if fs::symlink_metadata(target).is_err() => fs::rename(temp, target),
        Err(err) => Err(err),
    }
}

/// What a path should have afterwards.
#[derive(Clone, Copy)]
pub(crate) struct Permissions {
    /// Unix permission bits.
    pub mode: Option<u32>,
    pub readonly: bool,
}

/// Methods return false when the target is not what was expected any more.
pub(crate) struct Writer<'a> {
    pub root: &'a Path,
    pub trash: &'a TrashFn,
}

impl Writer<'_> {
    pub fn write_file(
        &self,
        relative: &Path,
        expected: &Now,
        permissions: Permissions,
        source: &mut (impl Read + Seek),
    ) -> io::Result<bool> {
        let path = &self.root.join(relative);
        let Permissions { mode, readonly } = permissions;
        if let Now::File(_) = expected {
            let meta = fs::symlink_metadata(path)?;
            // Preparing a large file takes time, so look once more.
            if look(self.root, relative) != *expected {
                return Ok(false);
            }
            let was_readonly = meta.permissions().readonly();
            if was_readonly {
                make_writable(path, &meta)?;
            }
            let current = fs::symlink_metadata(path)?;
            if let Err(err) = replace_contents(path, &current, source) {
                if was_readonly {
                    let _ = fs::set_permissions(path, meta.permissions());
                }
                return Err(err);
            }
            set_permissions(path, mode, readonly)?;
            return Ok(true);
        }

        let temp = temp_path_beside(path);
        let result = (|| {
            let mut file = platform::create_private_file(&temp)?;
            io::copy(source, &mut file)?;
            file.sync_all()?;
            drop(file);
            set_permissions(&temp, mode, readonly)?;
            self.put_in_place(relative, expected, &temp)
        })();
        remove_unused(&temp, result)
    }

    #[cfg(unix)]
    pub fn write_symlink(
        &self,
        relative: &Path,
        expected: &Now,
        target: &Path,
    ) -> io::Result<bool> {
        let temp = temp_path_beside(&self.root.join(relative));
        let result = std::os::unix::fs::symlink(target, &temp)
            .and_then(|()| self.put_in_place(relative, expected, &temp));
        remove_unused(&temp, result)
    }

    #[cfg(not(unix))]
    pub fn write_symlink(&self, _: &Path, _: &Now, _: &Path) -> io::Result<bool> {
        Err(io::Error::other("Links cannot be restored here"))
    }

    fn put_in_place(&self, relative: &Path, expected: &Now, temp: &Path) -> io::Result<bool> {
        let path = self.root.join(relative);
        if look(self.root, relative) != *expected {
            return Ok(false);
        }
        if *expected != Now::Missing {
            return fs::rename(temp, path).map(|()| true);
        }
        match move_to_free_name(temp, &path) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(err) => Err(err),
        }
    }

    /// `None` when there is no trash, so it was left in place.
    pub fn move_to_trash(&self, relative: &Path) -> io::Result<Option<Result<(), String>>> {
        let path = &self.root.join(relative);
        let meta = fs::symlink_metadata(path)?;
        // A read-only folder cannot be moved to another parent.
        let unlock = meta.is_dir() && meta.permissions().readonly();
        if unlock {
            make_writable(path, &meta)?;
        }
        let result = (self.trash)(path);
        if unlock && !matches!(result, Some(Ok(()))) {
            fs::set_permissions(path, meta.permissions())?;
        }
        Ok(result)
    }
}

fn remove_unused(temp: &Path, result: io::Result<bool>) -> io::Result<bool> {
    if !matches!(result, Ok(true)) {
        let _ = fs::remove_file(temp);
    }
    result
}
