//! Saves, lists, reads and removes versions. Versions form one line of commits
//! in a bare repository. Nothing is ever written to the project.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fmt;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gix::bstr::{BStr, ByteSlice};
use gix::hash::ObjectId;
use gix::objs::tree::{Editor, EntryKind};
use gix::refs::transaction::PreviousValue;
use serde::{Deserialize, Serialize};

use super::scan::{self, Excluded, Found, NotIncluded};
use crate::checkpoint::put::TrashFn;
use crate::checkpoint::{
    platform, project_id, write_atomic, Control, Phase, Progress, RelPath, Stamp,
};

const BRANCH: &str = "refs/heads/main";
const AUTHOR: &str = "Farledge";
const AUTHOR_EMAIL: &str = "history@farledge.invalid";
/// Our own details, at the very end of each commit message.
const REASON: &str = "\n\nFarledge-Reason: ";
const NOT_INCLUDED: &str = "\nFarledge-Not-Included: ";
const MAX_NAME_LEN: usize = 200;
const INDEX_VERSION: u32 = 1;
/// A program that is being started has a copy of the lock for a moment, even
/// after it was released here.
const LOCK_PATIENCE: Duration = Duration::from_millis(500);
const SAVE_ATTEMPTS: u32 = 3;
/// Longer than the timestamp step of common local filesystems.
const SETTLE_TIME: Duration = Duration::from_millis(20);
/// Coarsest timestamp step of common filesystems (FAT).
const TIMESTAMP_SLACK_NS: i64 = 2_000_000_000;

#[derive(Debug)]
pub enum HistoryError {
    /// Another window or app instance is using this history.
    Busy,
    /// Stopped through `Control`.
    Cancelled,
    /// The project is in a Git repository, which belongs to the user.
    UsesGit,
    /// No such version or file.
    NotFound,
    NoSpace,
    /// An interrupted undo has to be settled first.
    RestorePending,
    /// The folder the user chose is not there, for example because its drive is
    /// not connected.
    DataFolderMissing(PathBuf),
    /// Not usable as a data folder, and why.
    UnsuitableFolder(String),
    /// These files changed since the list was made. Nothing was touched.
    Changed(Vec<RelPath>),
    /// The current versions of these could not be saved. Nothing was touched.
    CannotSave(Vec<RelPath>),
    /// The repository cannot be read.
    Damaged(String),
    Io(io::Error),
}

impl fmt::Display for HistoryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => write!(f, "This history is in use by another window"),
            Self::Cancelled => write!(f, "Cancelled"),
            Self::UsesGit => write!(f, "This project uses Git"),
            Self::NotFound => write!(f, "Version not found"),
            Self::NoSpace => write!(f, "Not enough free disk space"),
            Self::RestorePending => write!(f, "An interrupted undo must be settled first"),
            Self::DataFolderMissing(path) => {
                write!(f, "The data folder is not available: {}", path.display())
            }
            Self::UnsuitableFolder(why) => write!(f, "{why}"),
            Self::Changed(_) => write!(f, "Files changed since this list was made"),
            Self::CannotSave(paths) => write!(
                f,
                "Nothing was changed, because the current version of {} could not be saved first",
                match &paths[..] {
                    [path] => format!("“{}”", path.0.display()),
                    _ => format!("{} files", paths.len()),
                }
            ),
            Self::Damaged(what) => write!(f, "The history is damaged: {what}"),
            Self::Io(err) => write!(f, "The history could not be used: {err}"),
        }
    }
}

impl std::error::Error for HistoryError {}

impl From<io::Error> for HistoryError {
    fn from(err: io::Error) -> Self {
        if platform::is_out_of_space(&err) {
            Self::NoSpace
        } else {
            Self::Io(err)
        }
    }
}

impl From<gix::Error> for HistoryError {
    fn from(err: gix::Error) -> Self {
        let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&err);
        while let Some(err) = source {
            let io = err.downcast_ref::<io::Error>();
            if io.is_some_and(platform::is_out_of_space) {
                return Self::NoSpace;
            }
            source = err.source();
        }
        Self::Damaged(err.to_string())
    }
}

pub(super) type Result<T> = std::result::Result<T, HistoryError>;

/// What made a version.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// Before or after an agent's task.
    Task,
    /// **Save version**.
    Manual,
    /// So that an undo can be undone.
    Undo,
}

impl Reason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Manual => "manual",
            Self::Undo => "undo",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub id: String,
    pub saved_ms: i64,
    pub reason: Reason,
    /// May be empty.
    pub name: String,
}

#[derive(Debug)]
pub struct Saved {
    /// The latest version, which has the current state of all included files.
    pub version: Version,
    /// False when nothing changed since that version.
    pub is_new: bool,
    /// As of now, also when no version was needed.
    pub not_included: Vec<NotIncluded>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Content {
    File {
        executable: bool,
    },
    /// Reading it gives the target.
    Link,
}

/// A file in a version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct File {
    pub path: RelPath,
    pub content: Content,
    /// Equal for equal contents.
    pub blob: String,
}

/// Which versions stay. The latest one always does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keep {
    Latest,
    /// Saved at or after this time.
    Since(i64),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Removed {
    pub versions: usize,
    pub bytes: u64,
}

/// What was read for the latest version, so that unchanged files need not be
/// read again. Without it, everything is read.
#[derive(Serialize, Deserialize)]
pub(super) struct Index {
    version: u32,
    commit: String,
    scanned_ns: i64,
    pub(super) files: Vec<Known>,
}

impl Index {
    /// A file touched around the last scan can change again without its
    /// timestamps moving.
    pub(super) fn is_certain(&self, stamp: &Stamp) -> bool {
        let latest = stamp.changed_ns.unwrap_or(i64::MIN).max(stamp.modified_ns);
        latest < self.scanned_ns - TIMESTAMP_SLACK_NS
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Known {
    pub(super) path: RelPath,
    pub(super) stamp: Stamp,
    pub(super) blob: String,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Plain,
    Executable,
    Link,
}

impl Kind {
    fn entry(self) -> EntryKind {
        match self {
            Self::Plain => EntryKind::Blob,
            Self::Executable => EntryKind::BlobExecutable,
            Self::Link => EntryKind::Link,
        }
    }
}

/// Whether a project is in a Git repository. It is the user's then, and
/// Farledge saves no versions.
pub fn uses_git(root: &Path) -> bool {
    gix::discover_opts(
        root,
        gix::discover::upwards::Options::default(),
        gix::open::Options::isolated(),
    )
    .is_ok()
        // Also if it cannot be opened, for example because it is damaged.
        || root.ancestors().any(|dir| dir.join(".git").join("HEAD").exists())
        || root.ancestors().any(|dir| dir.join(".git").is_file())
}

/// The history of one project.
pub struct History {
    pub(super) root: PathBuf,
    pub(super) data_folder: PathBuf,
    /// Created only when there is something to keep.
    pub(super) dir: PathBuf,
    pub(super) max_file: u64,
    pub(super) control: Control,
    pub(super) trash: Box<TrashFn>,
    /// False once the data folder was moved elsewhere.
    in_use: Box<dyn Fn() -> bool + Send + Sync>,
    /// Makes an operation stop as if the app had crashed at this step.
    #[cfg(test)]
    pub(super) crash_at: Option<&'static str>,
}

impl History {
    /// `data_folder` is where Farledge keeps its data. Files over `max_file`
    /// bytes are not included in new versions.
    pub fn open(data_folder: &Path, root: &Path, max_file: u64) -> Result<Self> {
        let root = root.canonicalize()?;
        // Never created here: if it is missing, its drive may not be connected.
        let data_folder = data_folder.canonicalize()?;
        let dir = data_folder.join("history").join(project_id(&root));
        Ok(Self {
            root,
            data_folder,
            dir,
            max_file,
            control: Control::default(),
            trash: Box::new(crate::commands::fs::move_to_trash),
            in_use: Box::new(|| true),
            #[cfg(test)]
            crash_at: None,
        })
    }

    /// `in_use` tells whether this is still the data folder. It can change while
    /// waiting for a lock.
    pub fn while_in_use(mut self, in_use: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        self.in_use = Box::new(in_use);
        self
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Follow and stop operations.
    pub fn with_control(mut self, control: Control) -> Self {
        self.control = control;
        self
    }

    /// Save the current state, unless nothing changed since the last version.
    pub fn save(&self, reason: Reason, name: &str) -> Result<Saved> {
        if uses_git(&self.root) {
            return Err(HistoryError::UsesGit);
        }
        let _lock = self.lock()?;
        self.save_locked(reason, name).map(|(saved, _)| saved)
    }

    /// Also returns what was saved of each file.
    pub(super) fn save_locked(&self, reason: Reason, name: &str) -> Result<(Saved, Vec<Known>)> {
        let repo = self.create_or_open()?;
        if self.unfinished_mark().exists() {
            // After a power cut, objects of the interrupted save may be
            // incomplete, and must not be taken for finished ones.
            self.sweep(&repo)?;
        }

        let latest = latest(&repo)?;
        let index = latest.and_then(|latest| self.load_index(latest));
        let scanned_ns = now_ns();
        let scan = scan::scan(
            &repo,
            &self.root,
            &self.data_folder,
            self.max_file,
            &self.control,
        )?;
        let mut not_included = scan.not_included;

        self.mark_unfinished()?;
        let (files, was_read) =
            self.save_files(&repo, scan.found, index.as_ref(), &mut not_included)?;
        not_included.sort_by(|a, b| a.path.cmp(&b.path));
        let tree = self.save_tree(&repo, latest, index.as_ref(), &files)?;
        self.crash("files")?;

        let previous = match latest {
            Some(latest) if repo.find_commit(latest)?.tree_id()? == tree => Some(latest),
            _ => None,
        };
        let commit = match previous {
            Some(previous) => previous,
            None => {
                let list = serde_json::to_vec(&not_included).map_err(io::Error::from)?;
                let list = repo.write_blob(list)?.detach();
                let message = format!(
                    "{}{REASON}{}{NOT_INCLUDED}{list}\n",
                    clean_name(name),
                    reason.as_str()
                );
                let time = format!("{} +0000", scanned_ns / 1_000_000_000);
                let author = gix::actor::SignatureRef {
                    name: AUTHOR.into(),
                    email: AUTHOR_EMAIL.into(),
                    time: &time,
                };
                let commit = repo
                    .new_commit_as(author, author, message, tree, latest)?
                    .id()
                    .detach();
                // Everything must be on the disk before the version exists.
                platform::sync_blobs(&self.repo_dir())?;
                self.crash("commit")?;
                repo.reference(BRANCH, commit, PreviousValue::Any, "")?;
                commit
            }
        };
        self.crash("branch")?;
        if previous.is_none() || was_read || index.is_none() {
            self.save_index(&Index {
                version: INDEX_VERSION,
                commit: commit.to_string(),
                scanned_ns,
                files: files.clone(),
            });
        }
        // A cancelled or failed save keeps the mark, and the next one cleans up.
        let _ = fs::remove_file(self.unfinished_mark());
        let saved = Saved {
            version: read_version(&repo, commit)?,
            is_new: previous.is_none(),
            not_included,
        };
        Ok((saved, files))
    }

    /// Newest first.
    pub fn versions(&self) -> Result<Vec<Version>> {
        let Some(repo) = self.open_existing()? else {
            return Ok(Vec::new());
        };
        self.commits(&repo)?
            .into_iter()
            .map(|commit| read_version(&repo, commit))
            .collect()
    }

    /// All files in a version, sorted by path.
    pub fn files(&self, version: &str) -> Result<Vec<File>> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let tree = self.find(&repo, version)?.tree_id()?.detach();
        let mut files = Vec::new();
        walk(&repo, tree, Path::new(""), &mut |path, id, kind| {
            let content = match kind {
                EntryKind::Blob => Content::File { executable: false },
                EntryKind::BlobExecutable => Content::File { executable: true },
                EntryKind::Link => Content::Link,
                EntryKind::Tree | EntryKind::Commit => return,
            };
            files.push(File {
                path: RelPath(path.to_path_buf()),
                content,
                blob: id.to_string(),
            });
        })?;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    /// The contents of one file in a version.
    pub fn read(&self, version: &str, path: &RelPath) -> Result<Vec<u8>> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let tree = self.find(&repo, version)?.tree()?;
        let entry = tree
            .lookup_entry_by_path(&path.0)?
            .filter(|entry| !entry.mode().is_tree())
            .ok_or(HistoryError::NotFound)?;
        let mut blob = repo.find_blob(entry.object_id())?;
        Ok(std::mem::take(&mut blob.data))
    }

    pub fn size(&self, file: &File) -> Result<u64> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let blob = ObjectId::from_hex(file.blob.as_bytes()).map_err(|_| HistoryError::NotFound)?;
        Ok(repo.find_header(blob)?.size())
    }

    /// What was left out of a version, and why.
    pub fn not_included(&self, version: &str) -> Result<Vec<NotIncluded>> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let commit = self.find(&repo, version)?;
        let list = parse_message(commit.message_raw()?)?.list;
        let list = repo.find_blob(list)?;
        serde_json::from_slice(&list.data).map_err(|err| HistoryError::Damaged(err.to_string()))
    }

    /// Remove old versions. Everything from the oldest version in `needed` on
    /// stays as well, such as those of the latest task.
    pub fn remove(&self, keep: Keep, needed: &[String]) -> Result<Removed> {
        let nothing = Removed {
            versions: 0,
            bytes: 0,
        };
        if !self.repo_dir().exists() {
            return Ok(nothing);
        }
        let _lock = self.lock()?;
        let Some(repo) = self.open_existing()? else {
            return Ok(nothing);
        };
        let mut needed = needed.to_vec();
        needed.extend(self.needed_by_pending()?);
        let commits = self.commits(&repo)?;
        let mut kept = commits.len().min(1);
        for (index, commit) in commits.iter().enumerate() {
            let version = read_version(&repo, *commit)?;
            let is_recent = matches!(keep, Keep::Since(since) if version.saved_ms >= since);
            if is_recent || needed.contains(&version.id) {
                kept = index + 1;
            }
        }
        let removed = commits.len() - kept;
        self.mark_unfinished()?;
        if removed > 0 {
            // The mark that `git clone --depth` uses: history starts here.
            let first = format!("{}\n", commits[kept - 1]);
            write_atomic(&self.repo_dir().join("shallow"), first.as_bytes())?;
        }
        self.crash("cut")?;
        let bytes = self.sweep(&repo)?;
        let _ = fs::remove_file(self.unfinished_mark());
        Ok(Removed {
            versions: removed,
            bytes,
        })
    }

    /// Delete the whole history of this project.
    pub fn delete(&self) -> Result<()> {
        if !self.dir.exists() {
            return Ok(());
        }
        let _lock = self.lock()?;
        let _ = fs::remove_file(self.index_file());
        let _ = fs::remove_file(self.journal_file());
        let _ = remove_folder(&self.opened_dir());
        let repo = self.repo_dir();
        if repo.exists() {
            // Renamed first, so that an interruption leaves no half history.
            let old = self.dir.join("deleting");
            remove_folder(&old)?;
            fs::rename(&repo, &old)?;
        }
        remove_folder(&self.dir.join("deleting"))?;
        let _ = fs::remove_file(self.unfinished_mark());
        Ok(())
    }

    /// Bytes on disk.
    pub fn used_space(&self) -> u64 {
        fn size_of(dir: &Path) -> u64 {
            let items = fs::read_dir(dir).into_iter().flatten().flatten();
            items
                .map(|item| match item.metadata() {
                    Ok(meta) if meta.is_dir() => size_of(&item.path()),
                    Ok(meta) => meta.len(),
                    Err(_) => 0,
                })
                .sum()
        }
        size_of(&self.dir)
    }

    fn repo_dir(&self) -> PathBuf {
        self.dir.join("repo")
    }

    fn index_file(&self) -> PathBuf {
        self.dir.join("index.json")
    }

    /// Exists while objects are being written or removed.
    fn unfinished_mark(&self) -> PathBuf {
        self.dir.join("unfinished")
    }

    fn mark_unfinished(&self) -> io::Result<()> {
        fs::write(self.unfinished_mark(), b"")?;
        platform::sync_dir(&self.dir)
    }

    pub(super) fn lock(&self) -> Result<platform::ProjectLock> {
        // Also before, so that nothing is created in a folder that was left.
        if !(self.in_use)() {
            return Err(HistoryError::Busy);
        }
        let histories = self.data_folder.join("history");
        platform::create_private_dir(&histories)?;
        platform::create_private_dir(&self.dir)?;
        let lock = wait_for_lock(&self.dir.join("lock"))?;
        // A move takes this one first, and then the ones of all projects. So
        // either it is noticed here, or it waits for the lock above.
        drop(wait_for_lock(&histories.join(MOVING_LOCK))?);
        if !(self.in_use)() {
            return Err(HistoryError::Busy);
        }
        Ok(lock)
    }

    pub(super) fn crash(&self, _step: &str) -> Result<()> {
        #[cfg(test)]
        if self.crash_at == Some(_step) {
            return Err(io::Error::other("crash").into());
        }
        Ok(())
    }

    pub(super) fn open_existing(&self) -> Result<Option<gix::Repository>> {
        if !self.repo_dir().exists() {
            return Ok(None);
        }
        let mut repo = gix::open_opts(self.repo_dir(), repo_options())?;
        // Only to find `.gitignore` files.
        repo.set_workdir(Some(self.root.clone()))?;
        Ok(Some(repo))
    }

    fn create_or_open(&self) -> Result<gix::Repository> {
        if !self.repo_dir().exists() {
            let new = self.dir.join("creating");
            remove_folder(&new)?;
            create_repo(&new)?;
            fs::rename(&new, self.repo_dir())?;
        }
        self.open_existing()?
            .ok_or_else(|| HistoryError::Damaged("it disappeared".into()))
    }

    /// Newest first, down to where old versions were removed.
    pub(super) fn commits(&self, repo: &gix::Repository) -> Result<Vec<ObjectId>> {
        let first = match fs::read_to_string(self.repo_dir().join("shallow")) {
            Ok(text) => Some(text.trim().to_string()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        let mut commits = Vec::new();
        let mut next = latest(repo)?;
        while let Some(id) = next {
            commits.push(id);
            if first.as_deref() == Some(&id.to_string()) {
                break;
            }
            next = repo
                .find_commit(id)?
                .parent_ids()
                .next()
                .map(|id| id.detach());
        }
        Ok(commits)
    }

    pub(super) fn find<'r>(
        &self,
        repo: &'r gix::Repository,
        version: &str,
    ) -> Result<gix::Commit<'r>> {
        let id = ObjectId::from_hex(version.as_bytes()).map_err(|_| HistoryError::NotFound)?;
        // Objects that are not versions must not be reachable by their ID.
        if !self.commits(repo)?.contains(&id) {
            return Err(HistoryError::NotFound);
        }
        Ok(repo.find_commit(id)?)
    }

    pub(super) fn load_index(&self, latest: ObjectId) -> Option<Index> {
        let bytes = fs::read(self.index_file()).ok()?;
        let index: Index = serde_json::from_slice(&bytes).ok()?;
        (index.version == INDEX_VERSION && index.commit == latest.to_string()).then_some(index)
    }

    /// Only saves time, so failing is not a problem.
    fn save_index(&self, index: &Index) {
        let result = serde_json::to_vec(index)
            .map_err(io::Error::from)
            .and_then(|bytes| write_atomic(&self.index_file(), &bytes));
        if result.is_err() {
            let _ = fs::remove_file(self.index_file());
        }
    }

    /// Store the contents of all files, and say whether any had to be read.
    fn save_files(
        &self,
        repo: &gix::Repository,
        found: Vec<Found>,
        index: Option<&Index>,
        not_included: &mut Vec<NotIncluded>,
    ) -> Result<(Vec<Known>, bool)> {
        let known: HashMap<&Path, &Known> = index
            .iter()
            .flat_map(|index| &index.files)
            .map(|known| (known.path.0.as_path(), known))
            .collect();
        let is_certain = |stamp: &Stamp| index.is_some_and(|index| index.is_certain(stamp));
        let mut files = Vec::with_capacity(found.len());
        let mut was_read = false;
        let mut progress = Progress {
            phase: Phase::Saving,
            items: 0,
            total_items: Some(found.len() as u64),
            bytes: 0,
            total_bytes: 0,
        };
        for Found { path, is_link } in found {
            self.control
                .step(progress)
                .map_err(|_| HistoryError::Cancelled)?;
            progress.items += 1;
            let full = self.root.join(&path);
            let Ok(meta) = fs::symlink_metadata(&full) else {
                // Deleted since the scan, or reported the next time.
                continue;
            };
            let stamp = Stamp::of(&meta)?;
            let unchanged = known.get(path.as_path()).filter(|known| {
                known.stamp == stamp
                    && is_certain(&stamp)
                    && (known.kind == Kind::Link) == is_link
                    && (is_link || known.kind == kind_of(&meta))
            });
            if let Some(known) = unchanged {
                files.push((*known).clone());
                continue;
            }
            was_read = true;
            let read = if is_link {
                save_link(repo, &full, stamp)?
            } else {
                save_file(repo, &full, self.max_file)?
            };
            match read {
                ReadResult::Done { stamp, blob, kind } => {
                    progress.bytes += stamp.size;
                    files.push(Known {
                        path: RelPath(path),
                        stamp,
                        blob: blob.to_string(),
                        kind,
                    });
                }
                ReadResult::Vanished => {}
                ReadResult::Excluded(reason) => {
                    not_included.push(NotIncluded::file(path, reason, Some(&meta)));
                }
            }
        }
        self.control
            .step(progress)
            .map_err(|_| HistoryError::Cancelled)?;
        Ok((files, was_read))
    }

    /// Only folders with changes are written again.
    fn save_tree(
        &self,
        repo: &gix::Repository,
        latest: Option<ObjectId>,
        index: Option<&Index>,
        files: &[Known],
    ) -> Result<ObjectId> {
        let (before, base) = match (latest, index) {
            (Some(latest), Some(index)) => {
                let tree = repo.find_commit(latest)?.tree()?;
                (tree.decode()?.into(), &index.files[..])
            }
            _ => (gix::objs::Tree::empty(), &[][..]),
        };
        // Names are taken as they are: they come from the disk, and the editor
        // of the repository would refuse some that are valid here.
        let mut editor = Editor::new(before, &repo.objects, repo.object_hash());
        let now: HashMap<&RelPath, (&str, Kind)> = files
            .iter()
            .map(|file| (&file.path, (&file.blob[..], file.kind)))
            .collect();
        let then: HashMap<&RelPath, (&str, Kind)> = base
            .iter()
            .map(|file| (&file.path, (&file.blob[..], file.kind)))
            .collect();
        // First, because a file can take the place of a folder.
        for path in then.keys().filter(|path| !now.contains_key(*path)) {
            editor.remove(names(&path.0)?)?;
        }
        for file in files {
            if then.get(&file.path) != Some(&(&file.blob[..], file.kind)) {
                let blob = ObjectId::from_hex(file.blob.as_bytes())
                    .map_err(|err| HistoryError::Damaged(err.to_string()))?;
                editor.upsert(names(&file.path.0)?, file.kind.entry(), blob)?;
            }
        }
        Ok(editor.write(|tree| repo.write_object(tree).map(|id| id.detach()))?)
    }

    /// Delete objects that no version needs. Fails without deleting anything if
    /// a version cannot be read completely. Returns the bytes freed.
    fn sweep(&self, repo: &gix::Repository) -> Result<u64> {
        let mut needed = HashSet::new();
        for id in self.commits(repo)? {
            needed.insert(id);
            let commit = repo.find_commit(id)?;
            needed.insert(parse_message(commit.message_raw()?)?.list);
            collect(repo, commit.tree_id()?.detach(), &mut needed)?;
        }
        let mut freed = 0;
        let objects = self.repo_dir().join("objects");
        for folder in fs::read_dir(&objects)? {
            let folder = folder?;
            let name = folder.file_name().to_string_lossy().into_owned();
            let is_folder = folder.file_type()?.is_dir();
            if is_folder && name.len() != 2 {
                // `pack` and `info`, in case the user ran `git` on it.
                continue;
            }
            let objects = if is_folder {
                fs::read_dir(folder.path())?.collect::<io::Result<Vec<_>>>()?
            } else {
                // An unfinished temporary file.
                vec![folder]
            };
            for object in objects {
                let id = format!("{name}{}", object.file_name().to_string_lossy());
                let is_needed = is_folder
                    && ObjectId::from_hex(id.as_bytes()).is_ok_and(|id| needed.contains(&id));
                if !is_needed {
                    let size = object.metadata()?.len();
                    remove_file(&object.path())?;
                    freed += size;
                }
            }
        }
        Ok(freed)
    }
}

/// Held while the data folder is moved.
pub(super) const MOVING_LOCK: &str = "moving.lock";

pub(super) fn wait_for_lock(path: &Path) -> Result<platform::ProjectLock> {
    let started = Instant::now();
    loop {
        if let Some(lock) = platform::try_lock(path)? {
            return Ok(lock);
        }
        if started.elapsed() >= LOCK_PATIENCE {
            return Err(HistoryError::Busy);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub(super) fn create_repo(dir: &Path) -> Result<gix::Repository> {
    let repo = gix::ThreadSafeRepository::init_opts(
        dir,
        gix::create::Kind::Bare,
        gix::create::Options::default(),
        repo_options(),
    )?;
    Ok(repo.to_thread_local())
}

fn repo_options() -> gix::open::Options {
    // Not the user's Git settings, so that the result is the same everywhere.
    let options = gix::open::Options::isolated();
    if cfg!(target_os = "linux") {
        // Objects are flushed all at once instead, which is much faster.
        options.config_overrides(["core.fsync=none,reference"])
    } else {
        options.config_overrides(["core.fsync=loose-object,reference"])
    }
}

enum ReadResult {
    Done {
        stamp: Stamp,
        blob: ObjectId,
        kind: Kind,
    },
    /// Deleted since the scan.
    Vanished,
    Excluded(Excluded),
}

fn save_link(repo: &gix::Repository, path: &Path, stamp: Stamp) -> Result<ReadResult> {
    match fs::read_link(path) {
        Ok(target) => Ok(ReadResult::Done {
            stamp,
            blob: repo.write_blob(bytes(target.as_os_str())?)?.detach(),
            kind: Kind::Link,
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(ReadResult::Vanished),
        Err(_) => Ok(ReadResult::Excluded(Excluded::Unreadable)),
    }
}

/// Errors are returned only when saving as a whole cannot continue.
fn save_file(repo: &gix::Repository, path: &Path, max_file: u64) -> Result<ReadResult> {
    for _ in 0..SAVE_ATTEMPTS {
        let source = match platform::open_source(path) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(ReadResult::Vanished),
            Err(_) => return Ok(ReadResult::Excluded(Excluded::Unreadable)),
        };
        let Ok(meta) = source.metadata() else {
            return Ok(ReadResult::Excluded(Excluded::Unreadable));
        };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > max_file {
            return Ok(ReadResult::Excluded(Excluded::TooLarge));
        }
        let stamp = Stamp::of(&meta)?;
        // Without this, a write while reading could go unnoticed.
        let age = now_ns().saturating_sub(stamp.changed_ns.unwrap_or(stamp.modified_ns));
        if (0..SETTLE_TIME.as_nanos() as i64).contains(&age) {
            std::thread::sleep(SETTLE_TIME);
        }
        let mut contents = Vec::with_capacity(stamp.size as usize);
        // Stops at a file that keeps growing.
        let mut limited = (&source).take(stamp.size.saturating_add(1));
        if limited.read_to_end(&mut contents).is_err() {
            return Ok(ReadResult::Excluded(Excluded::Unreadable));
        }
        let is_unchanged = |meta: io::Result<fs::Metadata>| {
            meta.is_ok_and(|meta| Stamp::of(&meta).is_ok_and(|now| now == stamp))
        };
        if contents.len() as u64 == stamp.size
            && is_unchanged(source.metadata())
            && is_unchanged(fs::symlink_metadata(path))
        {
            return Ok(ReadResult::Done {
                blob: repo.write_blob(&contents)?.detach(),
                kind: kind_of(&meta),
                stamp,
            });
        }
    }
    Ok(ReadResult::Excluded(Excluded::KeptChanging))
}

fn kind_of(meta: &fs::Metadata) -> Kind {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o100 != 0 {
            return Kind::Executable;
        }
    }
    let _ = meta;
    Kind::Plain
}

pub(super) fn latest(repo: &gix::Repository) -> Result<Option<ObjectId>> {
    Ok(repo
        .try_find_reference(BRANCH)?
        .and_then(|branch| branch.try_id().map(|id| id.detach())))
}

struct Message {
    name: String,
    reason: Reason,
    list: ObjectId,
}

fn parse_message(message: &BStr) -> Result<Message> {
    let text = message.to_str_lossy();
    // From the end, because the name can contain anything.
    let parsed = text
        .trim_end()
        .rsplit_once(REASON)
        .and_then(|(name, rest)| {
            let (reason, list) = rest.split_once(NOT_INCLUDED)?;
            let reason = [Reason::Task, Reason::Manual, Reason::Undo]
                .into_iter()
                .find(|known| known.as_str() == reason)?;
            Some(Message {
                name: name.to_string(),
                reason,
                list: ObjectId::from_hex(list.as_bytes()).ok()?,
            })
        });
    parsed.ok_or_else(|| HistoryError::Damaged("unexpected version details".into()))
}

fn read_version(repo: &gix::Repository, id: ObjectId) -> Result<Version> {
    let commit = repo.find_commit(id)?;
    let message = parse_message(commit.message_raw()?)?;
    Ok(Version {
        id: id.to_string(),
        saved_ms: commit.time()?.seconds.saturating_mul(1000),
        reason: message.reason,
        name: message.name,
    })
}

/// The start of a request, on one line.
fn clean_name(name: &str) -> String {
    let words: Vec<&str> = name
        .split(|ch: char| ch.is_whitespace() || ch.is_control())
        .filter(|word| !word.is_empty())
        .collect();
    let line = words.join(" ");
    match line.char_indices().nth(MAX_NAME_LEN) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line,
    }
}

fn bytes(name: &OsStr) -> Result<&BStr> {
    Ok(gix::path::os_str_into_bstr(name)?)
}

fn names(path: &Path) -> Result<Vec<&BStr>> {
    path.iter().map(bytes).collect()
}

/// Visit everything below a folder of a version.
pub(super) fn walk(
    repo: &gix::Repository,
    tree: ObjectId,
    at: &Path,
    visit: &mut dyn FnMut(&Path, ObjectId, EntryKind),
) -> Result<()> {
    for entry in repo.find_tree(tree)?.iter() {
        let entry = entry?;
        let path = at.join(gix::path::from_bstr(entry.filename())?);
        let kind = entry.mode().kind();
        visit(&path, entry.object_id(), kind);
        if kind == EntryKind::Tree {
            walk(repo, entry.object_id(), &path, visit)?;
        }
    }
    Ok(())
}

/// Like `walk`, but looks at each folder once, however many versions share it.
fn collect(repo: &gix::Repository, tree: ObjectId, needed: &mut HashSet<ObjectId>) -> Result<()> {
    if !needed.insert(tree) {
        return Ok(());
    }
    for entry in repo.find_tree(tree)?.iter() {
        let entry = entry?;
        if entry.mode().is_tree() {
            collect(repo, entry.object_id(), needed)?;
        } else {
            needed.insert(entry.object_id());
        }
    }
    Ok(())
}

/// Git objects are read-only, and Windows does not delete such files.
fn remove_file(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions)?;
    }
    fs::remove_file(path)
}

pub(super) fn remove_folder(path: &Path) -> io::Result<()> {
    let items = match fs::read_dir(path) {
        Ok(items) => items,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for item in items {
        let item = item?;
        if item.file_type()?.is_dir() {
            remove_folder(&item.path())?;
        } else {
            remove_file(&item.path())?;
        }
    }
    fs::remove_dir(path)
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
