//! Settings for all projects, and the folder that histories are kept in, which
//! the user can change.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::project::Project;
use super::store::{self, wait_for_lock, HistoryError, Result, MOVING_LOCK};
use crate::checkpoint::{platform, write_atomic, Control, Phase, Progress};

/// In the app's own folder, because it tells where the data folder is.
const SETTINGS_FILE: &str = "history-settings.json";
/// Marks a chosen folder. Without it, the empty folder that a disconnected
/// drive leaves behind would look like a new one.
const MARKER: &str = "farledge-data.json";
const MARKER_TEXT: &[u8] = b"{\"version\":1}\n";
/// Created in a chosen folder that has other files.
const SUBFOLDER: &str = "Farledge";
const HISTORY: &str = "history";
const COPYING: &str = "history.copying";
/// Not worth moving, by their place below a project's folder.
const SKIPPED: [&str; 4] = ["lock", "opened", "creating", "deleting"];
const MB: u64 = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistorySettings {
    /// Bytes.
    pub max_file: u64,
    /// Chosen by the user.
    data_folder: Option<PathBuf>,
    /// The folder used before, if its copy still has to be deleted.
    leftover: Option<PathBuf>,
}

impl Default for HistorySettings {
    fn default() -> Self {
        Self {
            max_file: 50 * MB,
            data_folder: None,
            leftover: None,
        }
    }
}

/// Why a folder may be a bad place.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Warning {
    Network,
    Synced,
}

/// A folder the data could be kept in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    /// May be a folder inside the chosen one. `None` is the default folder.
    chosen: Option<PathBuf>,
    pub path: PathBuf,
    /// It has histories already, from an earlier use.
    pub has_data: bool,
    pub warning: Option<Warning>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Switch {
    Move,
    /// Leave the current data where it is, and use what is there or start
    /// empty.
    Leave,
}

/// Finds and changes the data folder.
#[derive(Clone)]
pub struct DataFolder {
    app_data_dir: PathBuf,
}

impl DataFolder {
    pub fn new(app_data_dir: &Path) -> Self {
        Self {
            app_data_dir: app_data_dir.to_path_buf(),
        }
    }

    /// Fails if the settings cannot be read. Guessing could start a second
    /// history somewhere else.
    pub fn settings(&self) -> Result<HistorySettings> {
        let path = self.app_data_dir.join(SETTINGS_FILE);
        let settings: HistorySettings = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|err| io::Error::other(format!("{}: {err}", path.display())))?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => HistorySettings::default(),
            Err(err) => return Err(err.into()),
        };
        Ok(HistorySettings {
            max_file: in_range(settings.max_file),
            ..settings
        })
    }

    pub fn set_max_file(&self, max_file: u64) -> Result<HistorySettings> {
        self.update(|settings| settings.max_file = in_range(max_file))
    }

    fn update(&self, change: impl FnOnce(&mut HistorySettings)) -> Result<HistorySettings> {
        static WRITING: Mutex<()> = Mutex::new(());
        let _guard = WRITING.lock().unwrap_or_else(|err| err.into_inner());
        fs::create_dir_all(&self.app_data_dir)?;
        // Another copy of the app may be writing too.
        let _lock = wait_for_lock(&self.app_data_dir.join("history-settings.lock"))?;
        let mut settings = self.settings()?;
        change(&mut settings);
        let bytes = serde_json::to_vec_pretty(&settings).map_err(io::Error::from)?;
        write_atomic(&self.app_data_dir.join(SETTINGS_FILE), &bytes)?;
        Ok(settings)
    }

    /// Where the data is meant to be, and whether that is the default.
    pub fn location(&self) -> Result<(PathBuf, bool)> {
        Ok(match self.settings()?.data_folder {
            Some(path) => (path, false),
            None => (self.app_data_dir.clone(), true),
        })
    }

    /// The folder to use now. A missing one is an error, never a new start.
    pub fn current(&self) -> Result<PathBuf> {
        let (path, is_default) = self.location()?;
        if is_default {
            fs::create_dir_all(&path)?;
        } else if !path.join(MARKER).is_file() {
            return Err(HistoryError::DataFolderMissing(path));
        }
        Ok(path)
    }

    /// Look at a folder the user chose, or with `None` at the default one.
    /// `projects` are open ones. Nothing is kept there yet.
    pub fn check(&self, chosen: Option<&Path>, projects: &[PathBuf]) -> Result<Candidate> {
        let (current, _) = self.location()?;
        let unsuitable = |why: &str| Err(HistoryError::UnsuitableFolder(why.into()));
        let Some(chosen) = chosen else {
            fs::create_dir_all(&self.app_data_dir)?;
            if current == self.app_data_dir {
                return unsuitable("This is the data folder already");
            }
            return Ok(Candidate {
                chosen: None,
                path: self.app_data_dir.clone(),
                has_data: has_histories(&self.app_data_dir),
                warning: None,
            });
        };
        let chosen = chosen.canonicalize()?;
        let inside = chosen.join(SUBFOLDER);
        let path = if chosen.join(MARKER).is_file() {
            chosen.clone()
        } else if inside.join(MARKER).is_file() {
            inside
        } else if is_empty(&chosen)? {
            chosen.clone()
        } else if !inside.exists() || (inside.is_dir() && is_empty(&inside)?) {
            inside
        } else {
            return unsuitable("There is a folder named “Farledge” with other files in it");
        };
        let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
            (Ok(a), Ok(b)) => a == b,
            _ => a == b,
        };
        if same(&path, &current) {
            return unsuitable("This is the data folder already");
        }
        if same(&chosen, &self.app_data_dir) {
            return unsuitable("This is the default folder. Use Reset instead");
        }
        let own = [&current, &self.app_data_dir].map(|dir| dir.join(HISTORY));
        let is_own = own.iter().filter_map(|dir| dir.canonicalize().ok());
        if is_own.into_iter().any(|dir| path.starts_with(dir)) {
            return unsuitable("Farledge keeps its own files in this folder");
        }
        let mut projects = projects.to_vec();
        projects.extend(projects_with_history(&current));
        if projects.iter().any(|project| path.starts_with(project)) {
            return unsuitable("This folder is inside a project. Its history would include itself");
        }
        // Better to find out now than halfway.
        let probe = chosen.join(format!(".farledge-{}.tmp", std::process::id()));
        platform::create_private_file(&probe)?;
        fs::remove_file(&probe)?;
        Ok(Candidate {
            has_data: has_histories(&path),
            warning: warning(&path),
            chosen: Some(path.clone()),
            path,
        })
    }

    /// Start using a folder that was checked before. If anything fails, the
    /// current one stays in use. Returns where old files could not be deleted.
    pub fn switch(
        &self,
        to: &Candidate,
        how: Switch,
        control: &Control,
    ) -> Result<Option<PathBuf>> {
        if how == Switch::Leave {
            self.prepare(to)?;
            self.use_folder(to, None)?;
            return Ok(None);
        }
        // It could have got some since.
        if has_histories(&to.path) {
            return Err(HistoryError::UnsuitableFolder(
                "This folder has a history already".into(),
            ));
        }
        let from = self.current()?;
        let old = from.join(HISTORY);
        platform::create_private_dir(&old)?;
        let moving = wait_for_lock(&old.join(MOVING_LOCK))?;
        if self.current()? != from {
            return Err(HistoryError::Busy);
        }
        let mut locks = Vec::new();
        for project in folders(&old)? {
            locks.push(wait_for_lock(&project.join("lock"))?);
        }

        self.prepare(to)?;
        let copy = to.path.join(COPYING);
        store::remove_folder(&copy)?;
        let new = to.path.join(HISTORY);
        let copied = copy_checked(&old, &copy, control).and_then(|()| {
            // Empty, as checked above.
            store::remove_folder(&new)?;
            fs::rename(&copy, &new)?;
            platform::sync_dir(&to.path)?;
            Ok(())
        });
        if let Err(err) = copied.and_then(|()| self.use_folder(to, Some(&from))) {
            let _ = store::remove_folder(&copy);
            let _ = store::remove_folder(&new);
            self.undo_prepare(to);
            return Err(err);
        }
        // Whoever waits for these notices the new folder. Windows does not
        // delete files that are open.
        drop(locks);
        drop(moving);
        Ok(self.clean_up())
    }

    /// Delete what was left after a move, which is a copy of what is in use.
    /// Returns where it is if that is not possible.
    pub fn clean_up(&self) -> Option<PathBuf> {
        let settings = self.settings().ok()?;
        let old = settings.leftover?;
        // Only while the copy is there.
        let current = self.current().ok()?;
        if old == current || !current.join(HISTORY).is_dir() {
            return None;
        }
        if store::remove_folder(&old.join(HISTORY)).is_err() {
            return Some(old);
        }
        if old != self.app_data_dir {
            let _ = fs::remove_file(old.join(MARKER));
            // Only works if it is empty.
            let _ = fs::remove_dir(&old);
        }
        let _ = self.update(|settings| settings.leftover = None);
        None
    }

    fn prepare(&self, to: &Candidate) -> Result<()> {
        if to.chosen.is_some() {
            if !to.path.exists() {
                fs::create_dir(&to.path)?;
            }
            write_atomic(&to.path.join(MARKER), MARKER_TEXT)?;
        }
        Ok(())
    }

    fn undo_prepare(&self, to: &Candidate) {
        if to.chosen.is_some() {
            let _ = fs::remove_file(to.path.join(MARKER));
            if to.path.ends_with(SUBFOLDER) {
                let _ = fs::remove_dir(&to.path);
            }
        }
    }

    fn use_folder(&self, to: &Candidate, leftover: Option<&Path>) -> Result<()> {
        self.update(|settings| {
            settings.data_folder.clone_from(&to.chosen);
            // Without a move, an older leftover is no copy of what is used from
            // now on. It may even be that folder, so it is kept.
            settings.leftover = leftover.map(Path::to_path_buf);
        })?;
        Ok(())
    }
}

/// A file is read into memory as a whole, so there must be a limit.
fn in_range(max_file: u64) -> u64 {
    max_file.clamp(MB, 200 * MB)
}

fn is_empty(dir: &Path) -> io::Result<bool> {
    Ok(fs::read_dir(dir)?.next().is_none())
}

fn folders(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut folders = Vec::new();
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_type()?.is_dir() {
            folders.push(item.path());
        }
    }
    Ok(folders)
}

fn has_histories(data_folder: &Path) -> bool {
    folders(&data_folder.join(HISTORY)).is_ok_and(|folders| !folders.is_empty())
}

fn projects_with_history(data_folder: &Path) -> Vec<PathBuf> {
    folders(&data_folder.join(HISTORY))
        .unwrap_or_default()
        .iter()
        .filter_map(|dir| fs::read(dir.join("project.json")).ok())
        .filter_map(|bytes| serde_json::from_slice::<Project>(&bytes).ok())
        .filter(|project| project.on)
        .map(|project| project.root.0)
        .collect()
}

/// By name, because there is no common way to ask.
fn warning(path: &Path) -> Option<Warning> {
    const SYNCED: [&str; 9] = [
        "dropbox",
        "onedrive",
        "google drive",
        "googledrive",
        "my drive",
        "nextcloud",
        "mobile documents",
        "cloudstorage",
        "icloud",
    ];
    let is_synced = path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy().to_lowercase();
        SYNCED.iter().any(|synced| name.starts_with(synced))
    });
    if is_synced {
        return Some(Warning::Synced);
    }
    #[cfg(windows)]
    let is_network = path.to_string_lossy().starts_with(r"\\?\UNC\");
    #[cfg(not(windows))]
    let is_network = !platform::reports_changes(path.parent().unwrap_or(path));
    is_network.then_some(Warning::Network)
}

/// Copy everything, and read the copy again to compare it.
fn copy_checked(from: &Path, to: &Path, control: &Control) -> Result<()> {
    let mut pending = vec![PathBuf::new()];
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut total_bytes = 0;
    while let Some(dir) = pending.pop() {
        for item in fs::read_dir(from.join(&dir))? {
            let item = item?;
            let relative = dir.join(item.file_name());
            let depth = relative.components().count();
            let is_skipped = match depth {
                1 => item.file_name() == MOVING_LOCK,
                2 => SKIPPED.iter().any(|name| item.file_name() == *name),
                _ => false,
            };
            if is_skipped {
                continue;
            }
            let meta = item.metadata()?;
            if meta.is_dir() {
                pending.push(relative.clone());
                dirs.push(relative);
            } else if meta.is_file() {
                total_bytes += meta.len();
                files.push(relative);
            } else {
                // Farledge creates nothing else there.
                return Err(io::Error::other(format!("Unexpected: {}", relative.display())).into());
            }
        }
    }
    platform::create_private_dir(to)?;
    // Small files take more space than their size.
    if platform::disk_space(to)?.available < total_bytes + total_bytes / 10 + 10 * MB {
        return Err(HistoryError::NoSpace);
    }
    // Parents were found before their contents.
    for dir in &dirs {
        platform::create_private_dir(&to.join(dir))?;
    }
    let mut progress = Progress {
        phase: Phase::Copying,
        items: 0,
        total_items: Some(files.len() as u64),
        bytes: 0,
        total_bytes,
    };
    let mut hashes = Vec::with_capacity(files.len());
    for file in &files {
        control
            .step(progress)
            .map_err(|_| HistoryError::Cancelled)?;
        let (hash, size) = copy_file(&from.join(file), &to.join(file))?;
        hashes.push(hash);
        progress.items += 1;
        progress.bytes += size;
    }
    platform::sync_blobs(to)?;
    for (file, hash) in files.iter().zip(&hashes) {
        control
            .step(progress)
            .map_err(|_| HistoryError::Cancelled)?;
        let mut copy = fs::File::open(to.join(file))?;
        let (found, _) = pass_through(&mut copy, &mut io::sink())?;
        if found != *hash {
            let what = format!("The copy of {} is not intact", file.display());
            return Err(io::Error::other(what).into());
        }
    }
    Ok(())
}

fn copy_file(from: &Path, to: &Path) -> io::Result<(blake3::Hash, u64)> {
    let mut source = fs::File::open(from)?;
    let mut target = platform::create_private_file(to)?;
    let result = pass_through(&mut source, &mut target)?;
    platform::sync_blob(&target)?;
    Ok(result)
}

fn pass_through(from: &mut impl Read, to: &mut impl Write) -> io::Result<(blake3::Hash, u64)> {
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0; 256 * 1024];
    let mut size = 0;
    loop {
        let count = from.read(&mut buffer)?;
        if count == 0 {
            return Ok((hasher.finalize(), size));
        }
        hasher.update(&buffer[..count]);
        to.write_all(&buffer[..count])?;
        size += count as u64;
    }
}

#[cfg(test)]
#[path = "data_folder_tests.rs"]
mod tests;
