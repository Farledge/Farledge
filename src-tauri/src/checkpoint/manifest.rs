//! What a checkpoint records about each entry of a project.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub const MANIFEST_VERSION: u32 = 1;

/// A path stored without loss, even when it is not valid Unicode.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RelPath(pub PathBuf);

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum PathRepr {
    Text(String),
    Raw { raw: String },
}

#[cfg(unix)]
fn os_to_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    value.as_bytes().to_vec()
}

#[cfg(unix)]
fn os_from_bytes(bytes: Vec<u8>) -> Option<OsString> {
    use std::os::unix::ffi::OsStringExt;
    Some(OsString::from_vec(bytes))
}

#[cfg(windows)]
fn os_to_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().flat_map(u16::to_le_bytes).collect()
}

#[cfg(windows)]
fn os_from_bytes(bytes: Vec<u8>) -> Option<OsString> {
    use std::os::windows::ffi::OsStringExt;
    if bytes.len() % 2 != 0 {
        return None;
    }
    let wide: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Some(OsString::from_wide(&wide))
}

/// Bytes identifying a path, used to derive the project ID.
pub fn path_bytes(path: &Path) -> Vec<u8> {
    os_to_bytes(path.as_os_str())
}

impl Serialize for RelPath {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.to_str() {
            Some(text) => PathRepr::Text(text.to_string()),
            None => PathRepr::Raw {
                raw: STANDARD.encode(path_bytes(&self.0)),
            },
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for RelPath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        match PathRepr::deserialize(deserializer)? {
            PathRepr::Text(text) => Ok(RelPath(text.into())),
            PathRepr::Raw { raw } => STANDARD
                .decode(raw)
                .ok()
                .and_then(os_from_bytes)
                .map(|path| RelPath(path.into()))
                .ok_or_else(|| D::Error::custom("invalid path encoding")),
        }
    }
}

impl RelPath {
    /// True when joining this to a root cannot leave that root.
    pub fn is_contained(&self) -> bool {
        let mut components = self.0.components().peekable();
        components.peek().is_some() && components.all(|part| matches!(part, Component::Normal(_)))
    }
}

/// Cheap evidence that a file did not change. Equality is not proof: see
/// `Manifest::may_be_stale`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    pub size: u64,
    pub modified_ns: i64,
    /// Unix only. Unlike the modified time, programs cannot set it back.
    pub changed_ns: Option<i64>,
    /// Unix only: the inode number.
    pub file_id: Option<u64>,
}

impl Stamp {
    pub fn of(meta: &fs::Metadata) -> io::Result<Self> {
        let modified_ns = match meta.modified()?.duration_since(UNIX_EPOCH) {
            Ok(after) => i64::try_from(after.as_nanos()).unwrap_or(i64::MAX),
            Err(before) => i64::try_from(before.duration().as_nanos()).map_or(i64::MIN, |ns| -ns),
        };
        #[cfg(unix)]
        let (changed_ns, file_id) = {
            use std::os::unix::fs::MetadataExt;
            let changed = meta
                .ctime()
                .saturating_mul(1_000_000_000)
                .saturating_add(meta.ctime_nsec());
            (Some(changed), Some(meta.ino()))
        };
        #[cfg(not(unix))]
        let (changed_ns, file_id) = (None, None);
        Ok(Self {
            size: meta.len(),
            modified_ns,
            changed_ns,
            file_id,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NotProtected {
    /// Over the size limit for a single file.
    TooLarge,
    /// The project's saved copies reached their total limit.
    ProjectLimit,
    /// Saving it would leave too little free disk space.
    NoSpace,
    Unreadable,
    /// Reading it would trigger a cloud download.
    OnlineOnly,
    /// It was modified during every attempt to save it.
    KeptChanging,
    /// A socket, pipe or device.
    SpecialFile,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFile {
    /// ID of the storage method that holds the blob.
    pub method: String,
    pub blob: String,
    /// BLAKE3 of the contents; missing until a method that does not read the
    /// file has computed it.
    pub hash: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protection {
    Saved(SavedFile),
    NotProtected(NotProtected),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum EntryKind {
    File {
        stamp: Stamp,
        protection: Protection,
    },
    Directory {
        /// Set when the contents could not be listed, so nothing below it is known.
        unlisted: Option<NotProtected>,
    },
    Symlink {
        target: RelPath,
    },
    Other {
        reason: NotProtected,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: RelPath,
    pub kind: EntryKind,
    /// Unix permission bits.
    pub mode: Option<u32>,
    pub readonly: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    VersionControl,
    Dependencies,
    Cache,
    /// Farledge's own saved versions.
    Checkpoints,
    /// Chosen in the settings.
    UserChoice,
}

/// Why a checkpoint was made.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Origin {
    #[default]
    Manual,
    /// So that a restore can be undone.
    BeforeRestore,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub path: RelPath,
    pub reason: SkipReason,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u32,
    pub id: String,
    pub root: RelPath,
    /// When the scan started.
    pub started_ns: i64,
    /// Set when only changes were looked at: the start of the last full scan.
    /// Entries carried over from then are no more certain than they were.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanned_ns: Option<i64>,
    #[serde(default)]
    pub origin: Origin,
    /// Sorted by path, so parents come before their contents.
    pub entries: Vec<Entry>,
    pub skipped: Vec<Skipped>,
}

/// Coarsest timestamp step of common filesystems (FAT).
const TIMESTAMP_SLACK_NS: i64 = 2_000_000_000;

impl Manifest {
    /// A file touched around or after the start of this checkpoint can change
    /// again without its timestamps moving, so its stamp proves nothing.
    pub fn may_be_stale(&self, stamp: &Stamp) -> bool {
        let latest = stamp.changed_ns.unwrap_or(i64::MIN).max(stamp.modified_ns);
        let scanned_ns = self.scanned_ns.unwrap_or(self.started_ns);
        latest >= scanned_ns.saturating_sub(TIMESTAMP_SLACK_NS)
    }

    pub fn saved_files(&self) -> impl Iterator<Item = (&Entry, &Stamp, &SavedFile)> {
        self.entries.iter().filter_map(|entry| match &entry.kind {
            EntryKind::File {
                stamp,
                protection: Protection::Saved(saved),
            } => Some((entry, stamp, saved)),
            _ => None,
        })
    }

    /// Everything the user must be told is not protected.
    pub fn not_protected(&self) -> impl Iterator<Item = (&RelPath, NotProtected)> {
        self.entries.iter().filter_map(|entry| {
            let reason = match &entry.kind {
                EntryKind::File {
                    protection: Protection::NotProtected(reason),
                    ..
                }
                | EntryKind::Other { reason }
                | EntryKind::Directory {
                    unlisted: Some(reason),
                } => *reason,
                _ => return None,
            };
            Some((&entry.path, reason))
        })
    }
}
