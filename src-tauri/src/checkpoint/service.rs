//! Creates, lists and cleans up checkpoints. All safety rules live here, so
//! that no storage method can get them wrong.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::control::{Control, Phase, Progress};
use super::follow::{Changes, Follower};
use super::manifest::{
    path_bytes, Entry, EntryKind, Manifest, NotProtected, Origin, Protection, RelPath, SavedFile,
    Stamp, MANIFEST_VERSION,
};
use super::platform::{self, ProjectLock};
use super::scan::{self, Found, FoundKind, Scan, Scope};
use super::settings::ProjectSettings;
use super::store::{hash_file, CopyStore, SaveError, SnapshotStore};

const MB: u64 = 1024 * 1024;
const GB: u64 = 1024 * MB;
const PROJECT_ID_LEN: usize = 32;
const SAVE_ATTEMPTS: u32 = 3;
/// Copies made for other apps to open.
const OPENED_DIR: &str = "opened";
/// Long enough that nobody is still reading the copy.
const OPENED_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// Common filesystems allow 255 bytes; apps add lock files with longer names.
const MAX_STEM_LEN: usize = 150;
/// Longer than the timestamp step of common local filesystems. Two writes
/// closer together than one step can leave identical timestamps.
const SETTLE_TIME: Duration = Duration::from_millis(20);

#[derive(Clone, Debug)]
pub struct Limits {
    /// Largest file saved as a full copy.
    pub max_file: u64,
    /// Full copies kept per project, across all its checkpoints.
    pub max_project: u64,
    /// Free space never used: this much, or a tenth of the disk if smaller.
    pub reserve: u64,
    pub max_age: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_file: 50 * MB,
            max_project: 5 * GB,
            reserve: 10 * GB,
            max_age: Duration::from_secs(30 * 24 * 60 * 60),
        }
    }
}

#[derive(Debug)]
pub enum CheckpointError {
    /// Another window or app instance is changing this project's checkpoints.
    Busy,
    /// Stopped through `Control`.
    Cancelled,
    /// No such checkpoint.
    NotFound,
    /// An interrupted restore must be finished, undone or dismissed first.
    RestorePending,
    /// These changed after the restore was planned. Nothing was restored.
    ChangedSincePlan(Vec<RelPath>),
    /// The current versions of these could not be saved, so restoring over
    /// them could not be undone. Nothing was restored.
    CannotUndo(Vec<RelPath>),
    /// Nothing was restored.
    NoSpace,
    /// A manifest or saved version is unusable.
    Damaged(String),
    Io(io::Error),
}

impl fmt::Display for CheckpointError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => write!(
                f,
                "Checkpoints for this project are in use by another window"
            ),
            Self::NotFound => write!(f, "Checkpoint not found"),
            Self::Cancelled => write!(f, "Cancelled"),
            Self::RestorePending => write!(f, "An earlier restore was interrupted"),
            Self::ChangedSincePlan(paths) => {
                write!(f, "{} item(s) changed in the meantime", paths.len())
            }
            Self::CannotUndo(paths) => {
                write!(f, "{} item(s) could not be saved first", paths.len())
            }
            Self::NoSpace => write!(f, "Not enough free disk space"),
            Self::Damaged(what) => write!(f, "Checkpoint data is damaged: {what}"),
            Self::Io(err) => write!(f, "Checkpoint failed: {err}"),
        }
    }
}

impl std::error::Error for CheckpointError {}

impl From<io::Error> for CheckpointError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

pub(super) type Result<T> = std::result::Result<T, CheckpointError>;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CleanupReport {
    pub removed: Vec<String>,
    /// Manifests that cannot be read. While there are any, no saved version is
    /// deleted, because they may still refer to it.
    pub unreadable: Vec<String>,
}

/// Saved versions in use, with the space taken by full copies.
#[derive(Clone, Default)]
struct BlobSet {
    /// (method, blob)
    blobs: HashSet<(String, String)>,
    by_hash: HashMap<String, SavedFile>,
    full_copy_size: u64,
}

impl BlobSet {
    fn add(&mut self, saved: &SavedFile, size: u64, is_full_copy: bool) {
        let is_new = self
            .blobs
            .insert((saved.method.clone(), saved.blob.clone()));
        if is_new && is_full_copy {
            self.full_copy_size += size;
        }
        if let Some(hash) = &saved.hash {
            if is_new {
                self.by_hash.insert(hash.clone(), saved.clone());
            }
        }
    }
}

/// The checkpoints of one project.
pub struct CheckpointService {
    pub(super) root: PathBuf,
    /// Shared by all projects.
    pub(super) data_dir: PathBuf,
    pub(super) dir: PathBuf,
    /// In order of preference.
    stores: Vec<Box<dyn SnapshotStore>>,
    limits: Limits,
    pub(super) settings: ProjectSettings,
    pub(super) control: Control,
    pub(super) trash: Box<TrashFn>,
    /// Makes a restore stop as if the app had crashed after this many steps.
    #[cfg(test)]
    pub(super) crash_after: Option<usize>,
}

/// Returns `None` when there is no trash.
pub(super) type TrashFn = dyn Fn(&Path) -> Option<std::result::Result<(), String>> + Send + Sync;

enum SaveOutcome {
    Done(Stamp, Protection),
    /// Deleted since the scan.
    Vanished,
}

/// What the next checkpoint needs to know when only changes are looked at.
/// Reading every manifest again would take longer than a full scan.
pub(super) struct Base {
    id: String,
    /// All checkpoints that `blobs` covers.
    ids: Vec<String>,
    blobs: BlobSet,
    unreadable: Vec<String>,
}

/// Where a checkpoint starts from.
struct Start<'a> {
    draft: Draft<'a>,
    /// Set when only changes were looked at.
    base: Option<Manifest>,
    /// Entries of `base` that did not change.
    kept: Vec<Entry>,
    scan: Scan,
}

/// Progress of a checkpoint that has no manifest yet.
struct Draft<'a> {
    /// Loaded only when needed.
    existing: Option<Vec<Manifest>>,
    keep: &'a [String],
    /// Used by this checkpoint so far.
    own: BlobSet,
    /// Used by this checkpoint and all existing ones.
    all: BlobSet,
    /// While there are any, they may refer to unknown blobs, so none is removed.
    unreadable: Vec<String>,
}

impl CheckpointService {
    /// `app_data_dir` is Farledge's own data folder.
    pub fn open(app_data_dir: &Path, root: &Path, limits: Limits) -> Result<Self> {
        let root = root.canonicalize()?;
        platform::create_private_dir(&app_data_dir.join("checkpoints"))?;
        let data_dir = app_data_dir.join("checkpoints").canonicalize()?;
        let dir = data_dir.join(project_id(&root));
        Self::open_dir(data_dir, dir, root, limits)
    }

    /// Follow and stop operations of this service.
    pub fn with_control(mut self, control: Control) -> Self {
        self.control = control;
        self
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn settings(&self) -> &ProjectSettings {
        &self.settings
    }

    pub fn save_settings(&mut self, settings: ProjectSettings) -> Result<()> {
        settings.save(&self.dir)?;
        self.settings = settings;
        Ok(())
    }

    /// The path of a folder inside the project, as used in the settings.
    /// `None` for the project itself and anything outside it.
    pub fn folder_inside(&self, folder: &Path) -> Option<RelPath> {
        let folder = folder.canonicalize().ok().filter(|path| path.is_dir())?;
        let path = RelPath(folder.strip_prefix(&self.root).ok()?.to_path_buf());
        path.is_contained().then_some(path)
    }

    fn open_dir(data_dir: PathBuf, dir: PathBuf, root: PathBuf, limits: Limits) -> Result<Self> {
        platform::create_private_dir(&dir)?;
        platform::create_private_dir(&dir.join("manifests"))?;
        platform::create_private_dir(&dir.join("blobs"))?;
        let copies = CopyStore::new(dir.join("blobs").join(CopyStore::ID))?;
        let settings = ProjectSettings::load(&dir);
        Ok(Self {
            root,
            data_dir,
            dir,
            settings,
            stores: vec![Box::new(copies)],
            limits,
            control: Control::default(),
            trash: Box::new(crate::commands::fs::move_to_trash),
            #[cfg(test)]
            crash_after: None,
        })
    }

    /// Save the project's current state. Checkpoints named in `keep` are never
    /// removed to make room.
    pub fn create(&self, keep: &[String]) -> Result<Manifest> {
        self.create_following(keep, None)
    }

    /// Like `create`, but look only where the project changed since the last
    /// checkpoint made with the same `follower`, if there is one.
    pub fn create_following(
        &self,
        keep: &[String],
        follower: Option<&Follower>,
    ) -> Result<Manifest> {
        let _lock = self.lock()?;
        self.create_locked(keep, Origin::Manual, follower)
    }

    /// Start following changes. Returns `None` when that is not possible here.
    pub fn follow(&self) -> Option<Follower> {
        Follower::start(self.scope())
    }

    /// Whether this follower still fits the project and its settings.
    pub fn can_use(&self, follower: &Follower) -> bool {
        follower.is_current(&self.scope())
    }

    pub(super) fn scope(&self) -> Scope {
        Scope {
            root: self.root.clone(),
            own_data: self.data_dir.clone(),
            skip: self.settings.skip.clone(),
        }
    }

    pub(super) fn create_locked(
        &self,
        keep: &[String],
        origin: Origin,
        follower: Option<&Follower>,
    ) -> Result<Manifest> {
        let result = match follower {
            Some(follower) => {
                follower.settle();
                let (changes, base) = follower.take();
                match self.save_project(keep, origin, base.as_deref(), &changes) {
                    Ok((manifest, base)) => {
                        follower.set_base(base);
                        Ok(manifest)
                    }
                    Err(err) => {
                        follower.put_back(changes);
                        Err(err)
                    }
                }
            }
            None => self
                .save_project(keep, origin, None, &Changes::default())
                .map(|(manifest, _)| manifest),
        };
        if matches!(result, Err(CheckpointError::Cancelled)) {
            // Free the space now. If this fails, the next checkpoint does it.
            let _ = self.sweep_unused();
        }
        result
    }

    /// Look at the whole project.
    fn start_full<'a>(&self, keep: &'a [String]) -> Result<Start<'a>> {
        let (existing, unreadable) = self.load_all()?;
        let draft = Draft {
            all: self.blobs_of(&existing, BlobSet::default()),
            own: BlobSet::default(),
            existing: Some(existing),
            keep,
            unreadable,
        };
        // Clears what an interrupted checkpoint left behind.
        self.sweep(&draft)?;
        Ok(Start {
            draft,
            base: None,
            kept: Vec::new(),
            scan: scan::scan(&self.scope(), &self.control)?,
        })
    }

    /// Look only at what changed. Returns `None` when that is not enough.
    fn start_from<'a>(
        &self,
        keep: &'a [String],
        base: &Base,
        changes: &Changes,
    ) -> Result<Option<Start<'a>>> {
        if changes.everything {
            return Ok(None);
        }
        let manifest = match self.load(&base.id) {
            Ok(manifest) => manifest,
            Err(CheckpointError::NotFound | CheckpointError::Damaged(_)) => return Ok(None),
            Err(err) => return Err(err),
        };
        let update = scan::rescan(&self.scope(), &manifest, &changes.paths, &self.control)?;
        let Some(update) = update else {
            return Ok(None);
        };
        let mut draft = Draft {
            all: BlobSet::default(),
            own: BlobSet::default(),
            existing: None,
            keep,
            unreadable: base.unreadable.clone(),
        };
        if self.manifest_ids()? == base.ids {
            draft.all = base.blobs.clone();
        } else {
            self.load_existing(&mut draft)?;
            let existing = draft.existing.as_deref().unwrap_or_default();
            draft.all = self.blobs_of(existing, BlobSet::default());
        }
        Ok(Some(Start {
            draft,
            base: Some(manifest),
            kept: update.kept,
            scan: update.scan,
        }))
    }

    fn load_existing(&self, draft: &mut Draft) -> Result<()> {
        if draft.existing.is_none() {
            let (existing, unreadable) = self.load_all()?;
            draft.existing = Some(existing);
            draft.unreadable = unreadable;
        }
        Ok(())
    }

    /// Also returns what the next checkpoint can start from.
    fn save_project(
        &self,
        keep: &[String],
        origin: Origin,
        base: Option<&Base>,
        changes: &Changes,
    ) -> Result<(Manifest, Base)> {
        let keep = &self.with_pending(keep)?[..];
        let started_ns = now_ns();
        let id = self.next_id(started_ns)?;
        let start = match base {
            Some(base) => self.start_from(keep, base, changes)?,
            None => None,
        };
        let Start {
            mut draft,
            base,
            kept,
            scan,
        } = match start {
            Some(start) => start,
            None => self.start_full(keep)?,
        };
        let scanned_ns = base
            .as_ref()
            .map(|base| base.scanned_ns.unwrap_or(base.started_ns));

        for entry in &kept {
            if let EntryKind::File {
                stamp,
                protection: Protection::Saved(saved),
            } = &entry.kind
            {
                self.record(&mut draft.own, saved, stamp.size);
            }
        }
        let mut entries = kept;
        entries.reserve(scan.found.len());
        let mut to_save = Vec::new();
        {
            let previous = base
                .as_ref()
                .or_else(|| draft.existing.as_ref().and_then(|existing| existing.last()));
            let known: HashMap<&RelPath, (&Stamp, &SavedFile)> = previous
                .iter()
                .flat_map(|manifest| manifest.saved_files())
                .map(|(entry, stamp, saved)| (&entry.path, (stamp, saved)))
                .collect();
            for found in scan.found {
                let Found {
                    path,
                    kind,
                    mode,
                    readonly,
                } = found;
                let path = RelPath(path);
                let kind = match kind {
                    FoundKind::File {
                        stamp,
                        blocked: Some(reason),
                    } => EntryKind::File {
                        stamp,
                        protection: Protection::NotProtected(reason),
                    },
                    FoundKind::File { stamp, .. } => {
                        let reusable = known.get(&path).filter(|(old, saved)| {
                            **old == stamp
                                && previous.is_some_and(|manifest| !manifest.may_be_stale(&stamp))
                                && self
                                    .store(&saved.method)
                                    .is_some_and(|store| store.contains(&saved.blob, stamp.size))
                        });
                        match reusable {
                            Some((_, saved)) => {
                                let saved = (*saved).clone();
                                self.record(&mut draft.own, &saved, stamp.size);
                                EntryKind::File {
                                    stamp,
                                    protection: Protection::Saved(saved),
                                }
                            }
                            None => {
                                to_save.push((stamp, path, mode, readonly));
                                continue;
                            }
                        }
                    }
                    FoundKind::Directory { unlisted } => EntryKind::Directory { unlisted },
                    FoundKind::Symlink { target } => EntryKind::Symlink {
                        target: RelPath(target),
                    },
                    FoundKind::Other(reason) => EntryKind::Other { reason },
                };
                entries.push(Entry {
                    path,
                    kind,
                    mode,
                    readonly,
                });
            }
        }

        // Smallest first, so that limits leave as few files out as possible.
        to_save.sort_by(|a, b| (a.0.size, &a.1).cmp(&(b.0.size, &b.1)));
        let mut progress = Progress {
            phase: Phase::Saving,
            items: 0,
            total_items: Some(to_save.len() as u64),
            bytes: 0,
            total_bytes: to_save.iter().map(|(stamp, ..)| stamp.size).sum(),
        };
        self.control.step(progress)?;
        for (stamp, path, mode, readonly) in to_save {
            progress.items += 1;
            progress.bytes += stamp.size;
            match self.save_file(&self.root.join(&path.0), stamp, &mut draft)? {
                SaveOutcome::Done(stamp, protection) => entries.push(Entry {
                    path,
                    kind: EntryKind::File { stamp, protection },
                    mode,
                    readonly,
                }),
                SaveOutcome::Vanished => {}
            }
            self.control.step(progress)?;
        }
        entries.sort_by(|a, b| a.path.cmp(&b.path));

        let manifest = Manifest {
            version: MANIFEST_VERSION,
            id,
            root: RelPath(self.root.clone()),
            started_ns,
            scanned_ns,
            origin,
            entries,
            skipped: scan.skipped,
        };
        platform::sync_blobs(&self.dir.join("blobs"))?;
        self.write_manifest(&manifest)?;

        // The checkpoint exists now. Failing to remove old ones must not hide
        // that; the next cleanup tries again.
        let mut keep = keep.to_vec();
        keep.push(manifest.id.clone());
        // If some are removed below, this no longer matches, and the next
        // checkpoint counts again.
        let ids = self.manifest_ids().unwrap_or_default();
        let is_due = scanned_ns.is_none() || ids.iter().any(|id| is_expired(id, &self.limits));
        if is_due && self.load_existing(&mut draft).is_ok() {
            let mut existing = draft.existing.take().unwrap_or_default();
            if existing.last().map_or(true, |last| last.id != manifest.id) {
                existing.push(manifest.clone());
            }
            let _ = self.remove_expired(existing, draft.unreadable.clone(), &keep);
        }
        let base = Base {
            id: manifest.id.clone(),
            ids,
            blobs: draft.all,
            unreadable: draft.unreadable,
        };
        Ok((manifest, base))
    }

    /// Readable checkpoints, oldest first, and the IDs of unreadable ones.
    pub fn list(&self) -> Result<(Vec<Manifest>, Vec<String>)> {
        self.load_all()
    }

    pub fn load(&self, id: &str) -> Result<Manifest> {
        let bytes = match fs::read(self.manifest_path(id)?) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(CheckpointError::NotFound)
            }
            Err(err) => return Err(err.into()),
        };
        let manifest: Manifest = serde_json::from_slice(&bytes)
            .map_err(|err| CheckpointError::Damaged(err.to_string()))?;
        if manifest.version != MANIFEST_VERSION {
            return Err(CheckpointError::Damaged(format!(
                "unknown version {}",
                manifest.version
            )));
        }
        if manifest.id != id
            || !manifest
                .entries
                .iter()
                .all(|entry| entry.path.is_contained())
        {
            return Err(CheckpointError::Damaged("unexpected contents".into()));
        }
        Ok(manifest)
    }

    /// Write a saved version to the new file `temp` and verify it. `temp` is
    /// removed again when the saved version turns out to be damaged.
    pub fn extract(&self, stamp: &Stamp, saved: &SavedFile, temp: &Path) -> Result<()> {
        let store = self
            .store(&saved.method)
            .ok_or_else(|| CheckpointError::Damaged(format!("unknown method {}", saved.method)))?;
        store.restore_to(&saved.blob, temp)?;
        let verified = fs::File::open(temp).and_then(|mut file| hash_file(&mut file));
        let error = match verified {
            Ok((size, hash))
                if size == stamp.size && saved.hash.as_ref().map_or(true, |want| *want == hash) =>
            {
                return Ok(());
            }
            Ok(_) => CheckpointError::Damaged("saved version does not match".into()),
            Err(err) => err.into(),
        };
        let _ = fs::remove_file(temp);
        Err(error)
    }

    /// Make a read-only copy of a saved version for another app to open. `label`
    /// becomes part of its name, because some apps cannot open two files with
    /// the same name, and to tell it apart from the current file.
    pub fn copy_for_opening(&self, id: &str, entry: &Entry, label: &str) -> Result<PathBuf> {
        let EntryKind::File {
            stamp,
            protection: Protection::Saved(saved),
        } = &entry.kind
        else {
            return Err(CheckpointError::NotFound);
        };
        let key = blake3::hash(&path_bytes(&entry.path.0)).to_hex();
        let dir = self
            .dir
            .join(OPENED_DIR)
            .join(format!("{id}-{}", &key[..16]));
        platform::create_private_dir(&self.dir.join(OPENED_DIR))?;
        platform::create_private_dir(&dir)?;
        let path = dir.join(name_with_label(&entry.path.0, label));

        // It may still be open, and some systems do not let it be replaced then.
        let is_ready = fs::File::open(&path)
            .and_then(|mut file| hash_file(&mut file))
            .is_ok_and(|(size, hash)| size == stamp.size && saved.hash.as_ref() == Some(&hash));
        if is_ready {
            return Ok(path);
        }
        match remove_copy(&path) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err.into()),
            _ => {}
        }
        if let Err(err) = self.extract(stamp, saved, &path) {
            let _ = fs::remove_file(&path);
            return Err(err);
        }
        // Edits would be lost with the copy, so let apps point that out.
        let mut permissions = fs::metadata(&path)?.permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions)?;
        Ok(path)
    }

    /// Problems are ignored: a copy that is still open is removed next time.
    fn remove_opened(&self, min_age: Duration) {
        let items = fs::read_dir(self.dir.join(OPENED_DIR));
        for item in items.into_iter().flatten().flatten() {
            let is_old = item
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|time| time.elapsed().is_ok_and(|age| age >= min_age));
            if !is_old {
                continue;
            }
            let files = fs::read_dir(item.path());
            for file in files.into_iter().flatten().flatten() {
                let _ = remove_copy(&file.path());
            }
            let _ = fs::remove_dir(item.path());
        }
    }

    /// Load a saved version into memory and verify it. Meant for small files.
    pub fn read(&self, stamp: &Stamp, saved: &SavedFile) -> Result<Vec<u8>> {
        let store = self
            .store(&saved.method)
            .ok_or_else(|| CheckpointError::Damaged(format!("unknown method {}", saved.method)))?;
        let mut bytes = Vec::new();
        store
            .open(&saved.blob)?
            .take(stamp.size.saturating_add(1))
            .read_to_end(&mut bytes)?;
        let (size, hash) = hash_file(&mut &bytes[..])?;
        if size != stamp.size || saved.hash.as_ref().is_some_and(|want| *want != hash) {
            return Err(CheckpointError::Damaged(
                "saved version does not match".into(),
            ));
        }
        Ok(bytes)
    }

    /// Remove expired checkpoints and saved versions nothing refers to.
    pub fn cleanup(&self, keep: &[String]) -> Result<CleanupReport> {
        let _lock = self.lock()?;
        self.remove_opened(OPENED_MAX_AGE);
        let keep = self.with_pending(keep)?;
        let (manifests, unreadable) = self.load_all()?;
        self.remove_expired(manifests, unreadable, &keep)
    }

    /// Remove every checkpoint of this project, including unreadable ones.
    pub fn clear(&self) -> Result<()> {
        let _lock = self.lock()?;
        if self.journal_exists() {
            return Err(CheckpointError::RestorePending);
        }
        for id in self.manifest_ids()? {
            fs::remove_file(self.manifest_path(&id)?)?;
        }
        platform::sync_dir(&self.dir.join("manifests"))?;
        for store in &self.stores {
            store.sweep(&HashSet::new())?;
        }
        self.remove_opened(Duration::ZERO);
        Ok(())
    }

    pub(super) fn lock(&self) -> Result<ProjectLock> {
        platform::try_lock(&self.dir.join("lock"))?.ok_or(CheckpointError::Busy)
    }

    fn store(&self, id: &str) -> Option<&dyn SnapshotStore> {
        self.stores
            .iter()
            .map(|store| store.as_ref())
            .find(|store| store.id() == id)
    }

    /// Errors are returned only when the checkpoint as a whole cannot continue;
    /// a problem with this file is recorded as "not protected".
    fn save_file(&self, path: &Path, scanned: Stamp, draft: &mut Draft) -> Result<SaveOutcome> {
        let not_protected =
            |stamp, reason| Ok(SaveOutcome::Done(stamp, Protection::NotProtected(reason)));
        let mut stamp = scanned;
        for _ in 0..SAVE_ATTEMPTS {
            let on_disk = fs::symlink_metadata(path).and_then(|meta| {
                let stamp = Stamp::of(&meta)?;
                Ok((meta.is_file(), stamp))
            });
            match on_disk {
                Ok((true, now)) => stamp = now,
                Ok((false, _)) => continue,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    return Ok(SaveOutcome::Vanished)
                }
                Err(_) => return not_protected(stamp, NotProtected::Unreadable),
            }
            let source = match platform::open_source(path) {
                Ok(file) => file,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => return not_protected(stamp, NotProtected::Unreadable),
            };
            let is_unchanged = |meta: io::Result<fs::Metadata>| {
                meta.is_ok_and(|meta| {
                    meta.is_file() && Stamp::of(&meta).is_ok_and(|now| now == stamp)
                })
            };
            // Without this, a write during the save could go unnoticed.
            if changed_just_now(&stamp) {
                std::thread::sleep(SETTLE_TIME);
            }
            // The path may have been replaced before it was opened.
            if !is_unchanged(source.metadata()) {
                continue;
            }

            let mut saved = None;
            let mut reason = NotProtected::Unreadable;
            for store in &self.stores {
                // Over the limit, check first whether these contents are saved
                // already, so that they do not push out old checkpoints.
                let over_limit = store.is_full_copy()
                    && stamp.size <= self.limits.max_file
                    && draft.all.full_copy_size + stamp.size > self.limits.max_project;
                if over_limit {
                    if let Some(existing) = self.find_saved(&source, stamp.size, &draft.all) {
                        saved = Some(existing);
                        break;
                    }
                }
                if let Some(limit) = self.make_room(store.as_ref(), stamp.size, draft)? {
                    reason = limit;
                    continue;
                }
                match store.save(&source, stamp.size) {
                    Ok(done) => {
                        saved = Some(SavedFile {
                            method: store.id().to_string(),
                            blob: done.blob,
                            hash: done.hash,
                        });
                        break;
                    }
                    Err(SaveError::Unsupported) => {}
                    Err(SaveError::Changed) => {
                        reason = NotProtected::KeptChanging;
                        break;
                    }
                    Err(SaveError::Source(_)) => {
                        reason = NotProtected::Unreadable;
                        break;
                    }
                    Err(SaveError::Store(err)) if platform::is_out_of_space(&err) => {
                        reason = NotProtected::NoSpace;
                    }
                    Err(SaveError::Store(err)) => return Err(err.into()),
                }
            }
            let Some(saved) = saved else {
                if reason == NotProtected::KeptChanging {
                    continue;
                }
                return not_protected(stamp, reason);
            };

            // If it changed, the blob is left unused and the next sweep removes it.
            if is_unchanged(source.metadata()) && is_unchanged(fs::symlink_metadata(path)) {
                self.record(&mut draft.own, &saved, stamp.size);
                self.record(&mut draft.all, &saved, stamp.size);
                return Ok(SaveOutcome::Done(stamp, Protection::Saved(saved)));
            }
        }
        not_protected(stamp, NotProtected::KeptChanging)
    }

    fn find_saved(&self, source: &fs::File, size: u64, known: &BlobSet) -> Option<SavedFile> {
        let (read, hash) = hash_file(&mut source.take(size.saturating_add(1))).ok()?;
        let saved = known.by_hash.get(&hash).filter(|_| read == size)?;
        self.store(&saved.method)?
            .contains(&saved.blob, size)
            .then(|| saved.clone())
    }

    /// Check the limits for one more file, removing the oldest checkpoints if
    /// the project limit requires it. Returns why the file does not fit.
    fn make_room(
        &self,
        store: &dyn SnapshotStore,
        size: u64,
        draft: &mut Draft,
    ) -> Result<Option<NotProtected>> {
        let needed = if store.is_full_copy() { size } else { 0 };
        if store.is_full_copy() {
            if size > self.limits.max_file {
                return Ok(Some(NotProtected::TooLarge));
            }
            // Removing old checkpoints only helps if this one fits by itself.
            if draft.own.full_copy_size + size > self.limits.max_project {
                return Ok(Some(NotProtected::ProjectLimit));
            }
            while draft.all.full_copy_size + size > self.limits.max_project {
                self.load_existing(draft)?;
                let keep = draft.keep;
                let existing = draft.existing.get_or_insert_with(Vec::new);
                let oldest = existing
                    .iter()
                    .position(|manifest| !keep.contains(&manifest.id));
                let Some(oldest) = oldest.filter(|_| draft.unreadable.is_empty()) else {
                    return Ok(Some(NotProtected::ProjectLimit));
                };
                fs::remove_file(self.manifest_path(&existing[oldest].id)?)?;
                existing.remove(oldest);
                draft.all = self.blobs_of(existing, draft.own.clone());
                self.sweep(draft)?;
            }
        }
        let space = platform::disk_space(&self.dir)?;
        let reserve = self.limits.reserve.min(space.total / 10);
        if space.available < needed.saturating_add(reserve) {
            return Ok(Some(NotProtected::NoSpace));
        }
        Ok(None)
    }

    fn record(&self, blobs: &mut BlobSet, saved: &SavedFile, size: u64) {
        let is_full_copy = self
            .store(&saved.method)
            .is_some_and(|store| store.is_full_copy());
        blobs.add(saved, size, is_full_copy);
    }

    /// Space taken by all saved versions of this project.
    pub fn used_space(&self) -> u64 {
        fn size_of(dir: &Path) -> u64 {
            let items = fs::read_dir(dir).into_iter().flatten().flatten();
            items
                .map(|item| match item.metadata() {
                    Ok(meta) if meta.is_dir() => size_of(&item.path()),
                    Ok(meta) => meta.len(),
                    // Removed in the meantime.
                    Err(_) => 0,
                })
                .sum()
        }
        size_of(&self.dir.join("blobs"))
    }

    /// Remove a checkpoint that turned out not to be needed.
    pub(super) fn discard_checkpoint(&self, id: &str) -> Result<()> {
        fs::remove_file(self.manifest_path(id)?)?;
        self.sweep_unused()
    }

    /// `blobs` plus everything the manifests refer to.
    fn blobs_of(&self, manifests: &[Manifest], mut blobs: BlobSet) -> BlobSet {
        for manifest in manifests {
            for (_, stamp, saved) in manifest.saved_files() {
                self.record(&mut blobs, saved, stamp.size);
            }
        }
        blobs
    }

    fn sweep(&self, draft: &Draft) -> Result<()> {
        if !draft.unreadable.is_empty() {
            return Ok(());
        }
        self.sweep_except(&draft.all)
    }

    fn sweep_except(&self, used: &BlobSet) -> Result<()> {
        for store in &self.stores {
            let keep: HashSet<String> = used
                .blobs
                .iter()
                .filter(|(method, _)| method == store.id())
                .map(|(_, blob)| blob.clone())
                .collect();
            store.sweep(&keep)?;
        }
        Ok(())
    }

    /// Takes all manifests there are, because reading them again is slow.
    fn remove_expired(
        &self,
        mut manifests: Vec<Manifest>,
        mut unreadable: Vec<String>,
        keep: &[String],
    ) -> Result<CleanupReport> {
        let oldest_allowed = oldest_allowed_ns(&self.limits);
        let mut removed = Vec::new();
        for manifest in &manifests {
            if manifest.started_ns < oldest_allowed && !keep.contains(&manifest.id) {
                // Manifests go first: a blob without one is only wasted space.
                fs::remove_file(self.manifest_path(&manifest.id)?)?;
                removed.push(manifest.id.clone());
            }
        }
        // The ID contains the time too. Otherwise a damaged manifest would keep
        // private data forever.
        unreadable.retain(|id| {
            let expired = is_expired(id, &self.limits) && !keep.contains(id);
            let is_removed = expired
                && self
                    .manifest_path(id)
                    .is_ok_and(|path| fs::remove_file(path).is_ok());
            if is_removed {
                removed.push(id.clone());
            }
            !is_removed
        });
        if !removed.is_empty() {
            platform::sync_dir(&self.dir.join("manifests"))?;
        }
        if unreadable.is_empty() {
            manifests.retain(|manifest| !removed.contains(&manifest.id));
            self.sweep_except(&self.blobs_of(&manifests, BlobSet::default()))?;
        }
        Ok(CleanupReport {
            removed,
            unreadable,
        })
    }

    /// Delete saved versions that no manifest refers to, if that is certain.
    fn sweep_unused(&self) -> Result<()> {
        let (manifests, unreadable) = self.load_all()?;
        if unreadable.is_empty() {
            self.sweep_except(&self.blobs_of(&manifests, BlobSet::default()))?;
        }
        Ok(())
    }

    fn manifest_path(&self, id: &str) -> Result<PathBuf> {
        // IDs can come from the UI, so never trust them as paths.
        if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit() || byte == b'-') {
            return Err(CheckpointError::NotFound);
        }
        Ok(self.dir.join("manifests").join(format!("{id}.json")))
    }

    /// Oldest first.
    pub fn manifest_ids(&self) -> Result<Vec<String>> {
        let mut ids = Vec::new();
        for item in fs::read_dir(self.dir.join("manifests"))? {
            let name = item?.file_name();
            if let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json")) {
                if self.manifest_path(id).is_ok() {
                    ids.push(id.to_string());
                }
            }
        }
        ids.sort();
        Ok(ids)
    }

    /// The number keeps the order right even if the clock is set back, and the
    /// time keeps the ID of a removed checkpoint from being used again.
    fn next_id(&self, started_ns: i64) -> Result<String> {
        let last = self
            .manifest_ids()?
            .last()
            .and_then(|id| id.split('-').next()?.parse::<u64>().ok())
            .unwrap_or(0);
        Ok(format!("{:010}-{}", last + 1, started_ns / 1_000_000))
    }

    fn load_all(&self) -> Result<(Vec<Manifest>, Vec<String>)> {
        let mut manifests = Vec::new();
        let mut unreadable = Vec::new();
        for id in self.manifest_ids()? {
            match self.load(&id) {
                Ok(manifest) => manifests.push(manifest),
                // Removed by another window while listing.
                Err(CheckpointError::NotFound) => {}
                Err(_) => unreadable.push(id),
            }
        }
        Ok((manifests, unreadable))
    }

    fn write_manifest(&self, manifest: &Manifest) -> Result<()> {
        let bytes = serde_json::to_vec(manifest).map_err(io::Error::from)?;
        write_atomic(&self.manifest_path(&manifest.id)?, &bytes)?;
        Ok(())
    }
}

/// Names the folder with Farledge's data about a project. `root` must be
/// canonical.
pub(crate) fn project_id(root: &Path) -> String {
    blake3::hash(&path_bytes(root)).to_hex()[..PROJECT_ID_LEN].to_string()
}

/// Windows does not delete read-only files.
fn remove_copy(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions)?;
    }
    fs::remove_file(path)
}

/// "Report.docx" becomes "Report (label).docx".
fn name_with_label(path: &Path, label: &str) -> String {
    let text = |part: Option<&std::ffi::OsStr>| {
        part.map(|part| part.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    let mut stem = text(path.file_stem());
    while stem.len() > MAX_STEM_LEN {
        stem.pop();
    }
    // The label comes from the UI, so it must not add path separators.
    let label: String = label
        .chars()
        .filter(|ch| ch.is_alphanumeric() || " -.".contains(*ch))
        .take(40)
        .collect();
    let extension = text(path.extension());
    let dot = if extension.is_empty() { "" } else { "." };
    format!("{stem} ({label}){dot}{extension}")
}

/// Write a file so that it exists completely or not at all, even after a power
/// cut. Only one may be written per folder at a time.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temp = path.with_file_name("writing.tmp");
    write_atomic_via(&temp, path, bytes)
}

pub(super) fn write_atomic_via(temp: &Path, path: &Path, bytes: &[u8]) -> io::Result<()> {
    match fs::remove_file(temp) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    let mut file = platform::create_private_file(temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(temp, path)?;
    platform::sync_dir(path.parent().unwrap_or(path))
}

/// Remove expired checkpoints of every project, including ones whose folder is
/// gone. Meant to run in the background when the app starts. Problems with one
/// project do not stop the others; they are returned.
pub fn cleanup_all(app_data_dir: &Path, limits: &Limits) -> Vec<(PathBuf, CheckpointError)> {
    let mut problems = Vec::new();
    let data_dir = app_data_dir.join("checkpoints");
    let projects = match fs::read_dir(&data_dir) {
        Ok(projects) => projects,
        // No checkpoint was ever made.
        Err(err) if err.kind() == io::ErrorKind::NotFound => return problems,
        Err(err) => return vec![(data_dir, err.into())],
    };
    for project in projects.flatten() {
        let name = project.file_name();
        let is_project = project.file_type().is_ok_and(|kind| kind.is_dir())
            && name.len() == PROJECT_ID_LEN
            && name
                .to_str()
                .is_some_and(|name| name.bytes().all(|byte| byte.is_ascii_hexdigit()));
        if !is_project {
            continue;
        }
        let dir = project.path();
        // Cleaning up does not involve the project folder itself.
        let result = CheckpointService::open_dir(
            data_dir.clone(),
            dir.clone(),
            PathBuf::new(),
            limits.clone(),
        )
        .and_then(|service| service.cleanup(&[]));
        match result {
            // Whoever is using it cleans up as well.
            Ok(_) | Err(CheckpointError::Busy) => {}
            Err(err) => problems.push((dir, err)),
        }
    }
    problems
}

fn oldest_allowed_ns(limits: &Limits) -> i64 {
    let max_age = i64::try_from(limits.max_age.as_nanos()).unwrap_or(i64::MAX);
    now_ns().saturating_sub(max_age)
}

/// Judged by the time in the ID, without reading the manifest.
fn is_expired(id: &str, limits: &Limits) -> bool {
    id.split_once('-')
        .and_then(|(_, ms)| ms.parse::<i64>().ok())
        .is_some_and(|ms| ms.saturating_mul(1_000_000) < oldest_allowed_ns(limits))
}

fn changed_just_now(stamp: &Stamp) -> bool {
    let age = now_ns().saturating_sub(stamp.changed_ns.unwrap_or(stamp.modified_ns));
    (0..SETTLE_TIME.as_nanos() as i64).contains(&age)
}

fn now_ns() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|now| i64::try_from(now.as_nanos()).ok())
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
