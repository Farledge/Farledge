//! Whether a project keeps a history, and what the user is told before choosing.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use super::scan::{self, NotIncluded};
use super::store::{self, History, HistoryError, Result};
use crate::checkpoint::{write_atomic, RelPath};

const DEFAULT_IGNORE: &str = "\
# Created by Farledge. Files listed here are not kept in the history.
.DS_Store
Thumbs.db
desktop.ini
~$*
.~lock.*#
node_modules/
__pycache__/
.venv/
";

#[derive(Serialize, Deserialize)]
pub(super) struct Project {
    /// To tell whose history this is. Its folder name cannot be turned back.
    pub(super) root: RelPath,
    pub(super) on: bool,
}

/// Deletes the folder again, also after an error.
struct TempFolder(PathBuf);

impl Drop for TempFolder {
    fn drop(&mut self) {
        let _ = store::remove_folder(&self.0);
    }
}

impl History {
    /// Whether the user wants a history of this project.
    pub fn is_on(&self) -> bool {
        match fs::read(self.project_file()) {
            Ok(bytes) => match serde_json::from_slice::<Project>(&bytes) {
                Ok(project) => project.on,
                Err(err) => {
                    eprintln!("[farledge] history settings of a project are unreadable: {err}");
                    false
                }
            },
            Err(_) => false,
        }
    }

    /// The only thing that ever adds something to the project: a `.gitignore`,
    /// if it has none.
    pub fn turn_on(&self) -> Result<()> {
        if store::uses_git(&self.root) {
            return Err(HistoryError::UsesGit);
        }
        let _lock = self.lock()?;
        create_default_ignore(&self.root)?;
        self.save_project(true)
    }

    /// Saved versions stay.
    pub fn turn_off(&self) -> Result<()> {
        let _lock = self.lock()?;
        self.save_project(false)
    }

    /// What would not be included if the history was turned on now.
    pub fn preview(&self) -> Result<Vec<NotIncluded>> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("farledge-preview-{}-{number}", std::process::id());
        let temp = TempFolder(std::env::temp_dir().join(name));
        let mut repo = store::create_repo(&temp.0)?;
        repo.set_workdir(Some(self.root.clone()))?;
        if !has_ignore_file(&self.root) {
            let info = temp.0.join("info");
            fs::create_dir_all(&info)?;
            fs::write(info.join("exclude"), DEFAULT_IGNORE)?;
        }
        let scan = scan::scan(
            &repo,
            &self.root,
            &self.data_folder,
            self.max_file,
            &self.control,
        )?;
        let mut list = scan.not_included;
        list.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(list)
    }

    fn project_file(&self) -> PathBuf {
        self.dir.join("project.json")
    }

    fn save_project(&self, on: bool) -> Result<()> {
        let project = Project {
            root: RelPath(self.root.clone()),
            on,
        };
        let bytes = serde_json::to_vec_pretty(&project).map_err(io::Error::from)?;
        Ok(write_atomic(&self.project_file(), &bytes)?)
    }
}

pub fn has_ignore_file(root: &Path) -> bool {
    fs::symlink_metadata(root.join(".gitignore")).is_ok()
}

/// Never changes an existing one.
fn create_default_ignore(root: &Path) -> io::Result<()> {
    let path = root.join(".gitignore");
    let mut options = fs::OpenOptions::new();
    let mut file = match options.write(true).create_new(true).open(&path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(err) => return Err(err),
    };
    let written = file.write_all(DEFAULT_IGNORE.as_bytes());
    if written.is_err() {
        // Otherwise the next attempt would keep half a file.
        drop(file);
        let _ = fs::remove_file(&path);
    }
    written
}

#[cfg(test)]
#[path = "project_tests.rs"]
mod tests;
