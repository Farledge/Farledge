//! What the user can change about checkpoints. Kept next to the checkpoints
//! instead of in the webview, because the cleanup at startup needs it too.

use std::fs;
use std::io;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::manifest::RelPath;
use super::platform;
use super::service::{write_atomic_via, Limits};

const FILE_NAME: &str = "settings.json";
const MB: u64 = 1024 * 1024;
const MAX_KEEP_DAYS: u32 = 365;

/// For all projects.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Off means no new checkpoints. Existing ones stay usable.
    pub enabled: bool,
    pub keep_days: u32,
    /// Bytes.
    pub max_project: u64,
    /// Bytes.
    pub max_file: u64,
}

impl Default for Settings {
    fn default() -> Self {
        let limits = Limits::default();
        Self {
            enabled: true,
            keep_days: (limits.max_age.as_secs() / (24 * 60 * 60)) as u32,
            max_project: limits.max_project,
            max_file: limits.max_file,
        }
    }
}

/// For one project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSettings {
    pub enabled: bool,
    /// Folders the user does not want saved.
    pub skip: Vec<RelPath>,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            skip: Vec::new(),
        }
    }
}

impl Settings {
    pub fn load(app_data_dir: &Path) -> Self {
        match read(&app_data_dir.join("checkpoints")) {
            Ok(settings) => settings.unwrap_or_default(),
            Err(err) => {
                eprintln!("[farledge] checkpoint settings are unreadable: {err}");
                // Guessing too short would delete checkpoints.
                Self {
                    keep_days: MAX_KEEP_DAYS,
                    ..Self::default()
                }
            }
        }
    }

    pub fn save(&self, app_data_dir: &Path) -> io::Result<()> {
        let dir = app_data_dir.join("checkpoints");
        platform::create_private_dir(&dir)?;
        write(&dir, self)
    }

    /// Values far outside what the UI offers are brought back in range.
    pub fn limits(&self) -> Limits {
        let days = self.keep_days.clamp(1, MAX_KEEP_DAYS);
        Limits {
            max_file: self.max_file.max(MB),
            max_project: self.max_project.max(100 * MB),
            max_age: Duration::from_secs(u64::from(days) * 24 * 60 * 60),
            ..Limits::default()
        }
    }
}

impl ProjectSettings {
    pub(super) fn load(project_dir: &Path) -> Self {
        let mut settings: Self = read(project_dir)
            .unwrap_or_else(|err| {
                eprintln!("[farledge] checkpoint settings of a project are unreadable: {err}");
                None
            })
            .unwrap_or_default();
        settings.skip.retain(RelPath::is_contained);
        settings
    }

    pub(super) fn save(&self, project_dir: &Path) -> io::Result<()> {
        write(project_dir, self)
    }
}

fn read<T: DeserializeOwned>(dir: &Path) -> io::Result<Option<T>> {
    match fs::read(dir.join(FILE_NAME)) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write<T: Serialize>(dir: &Path, settings: &T) -> io::Result<()> {
    static WRITING: Mutex<()> = Mutex::new(());
    let _guard = WRITING.lock().unwrap_or_else(|err| err.into_inner());
    let bytes = serde_json::to_vec_pretty(settings)?;
    // Not the temporary name used under the project lock: settings can change
    // while a checkpoint is being made.
    write_atomic_via(&dir.join("settings.tmp"), &dir.join(FILE_NAME), &bytes)
}
