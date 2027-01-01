//! Storage methods: they save bytes and give them back, nothing else. Limits,
//! manifests and every write to the user's files belong to the service.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::platform;

#[derive(Debug)]
pub enum SaveError {
    /// This method does not work for this file; try the next one.
    Unsupported,
    /// The file's size differs from the expected one.
    Changed,
    /// The file could not be read.
    Source(io::Error),
    /// The saved version could not be written.
    Store(io::Error),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Saved {
    pub blob: String,
    /// BLAKE3 of the contents, for methods that read them.
    pub hash: Option<String>,
}

pub trait SnapshotStore: Send + Sync {
    /// Recorded in manifests. Never reuse an ID for a different format.
    fn id(&self) -> &'static str;

    /// Whether saving costs as much time and space as the file, so that the
    /// size limits apply.
    fn is_full_copy(&self) -> bool;

    /// Takes an open file, so a path swapped for a link cannot redirect it.
    fn save(&self, source: &File, size: u64) -> Result<Saved, SaveError>;

    /// Whether the blob exists with this size.
    fn contains(&self, blob: &str, size: u64) -> bool;

    /// Read a blob. The caller checks the contents.
    fn open(&self, blob: &str) -> io::Result<Box<dyn Read>>;

    /// Write a blob to `temp`, which must not exist yet.
    fn restore_to(&self, blob: &str, temp: &Path) -> io::Result<()>;

    /// Delete every blob not in `keep`, and leftovers of interrupted saves.
    fn sweep(&self, keep: &HashSet<String>) -> io::Result<()>;
}

/// Full copies named by content hash, so identical files are stored once.
pub struct CopyStore {
    dir: PathBuf,
}

const HASH_HEX_LEN: usize = 64;

fn is_hash(name: &str) -> bool {
    name.len() == HASH_HEX_LEN
        && name
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Size and content hash of everything left in `source`.
pub(super) fn hash_file(source: &mut impl Read) -> io::Result<(u64, String)> {
    let mut hasher = blake3::Hasher::new();
    let size = io::copy(source, &mut hasher)?;
    Ok((size, hasher.finalize().to_hex().to_string()))
}

impl CopyStore {
    pub const ID: &'static str = "copy-v1";

    pub fn new(dir: PathBuf) -> io::Result<Self> {
        platform::create_private_dir(&dir)?;
        Ok(Self { dir })
    }

    fn blob_path(&self, blob: &str) -> io::Result<PathBuf> {
        // Blob names come from manifests on disk, so never trust them as paths.
        if !is_hash(blob) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid saved version name",
            ));
        }
        Ok(self.dir.join(&blob[..2]).join(blob))
    }

    fn write_temp(&self, mut source: &File, size: u64, temp: &Path) -> Result<String, SaveError> {
        // Another method may have read from this file already.
        source.seek(SeekFrom::Start(0)).map_err(SaveError::Source)?;
        let mut target = platform::create_private_file(temp).map_err(SaveError::Store)?;
        let mut hasher = blake3::Hasher::new();
        let mut buffer = vec![0u8; 128 * 1024];
        let mut copied = 0u64;
        loop {
            let count = match source.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => count,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(SaveError::Source(err)),
            };
            copied += count as u64;
            // Stops a file that keeps growing from filling the disk.
            if copied > size {
                return Err(SaveError::Changed);
            }
            hasher.update(&buffer[..count]);
            target
                .write_all(&buffer[..count])
                .map_err(SaveError::Store)?;
        }
        if copied != size {
            return Err(SaveError::Changed);
        }
        platform::sync_blob(&target).map_err(SaveError::Store)?;
        Ok(hasher.finalize().to_hex().to_string())
    }
}

impl SnapshotStore for CopyStore {
    fn id(&self) -> &'static str {
        Self::ID
    }

    fn is_full_copy(&self) -> bool {
        true
    }

    fn save(&self, source: &File, size: u64) -> Result<Saved, SaveError> {
        static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
        let temp = self.dir.join(format!(
            "saving-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let result = self.write_temp(source, size, &temp).and_then(|hash| {
            let target = self.blob_path(&hash).map_err(SaveError::Store)?;
            if let Some(parent) = target.parent() {
                platform::create_private_dir(parent).map_err(SaveError::Store)?;
            }
            // Replaces an existing blob, which repairs it if it was damaged.
            fs::rename(&temp, &target).map_err(SaveError::Store)?;
            Ok(Saved {
                blob: hash.clone(),
                hash: Some(hash),
            })
        });
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }

    fn contains(&self, blob: &str, size: u64) -> bool {
        self.blob_path(blob)
            .and_then(fs::metadata)
            .is_ok_and(|meta| meta.is_file() && meta.len() == size)
    }

    fn open(&self, blob: &str) -> io::Result<Box<dyn Read>> {
        Ok(Box::new(File::open(self.blob_path(blob)?)?))
    }

    fn restore_to(&self, blob: &str, temp: &Path) -> io::Result<()> {
        let mut source = File::open(self.blob_path(blob)?)?;
        let mut target = platform::create_private_file(temp)?;
        io::copy(&mut source, &mut target)?;
        target.sync_all()
    }

    fn sweep(&self, keep: &HashSet<String>) -> io::Result<()> {
        for item in fs::read_dir(&self.dir)? {
            let item = item?;
            if !item.file_type()?.is_dir() {
                fs::remove_file(item.path())?;
                continue;
            }
            for blob in fs::read_dir(item.path())? {
                let blob = blob?;
                let name = blob.file_name();
                if !name.to_str().is_some_and(|name| keep.contains(name)) {
                    fs::remove_file(blob.path())?;
                }
            }
        }
        Ok(())
    }
}
