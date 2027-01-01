//! Puts files back the way a checkpoint recorded them.
//!
//! This is the only part that writes into the user's project, so it checks
//! everything again right before each step: a file is replaced only if it is
//! still the version that was listed in the plan and saved beforehand.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::control::{Phase, Progress};
use super::manifest::{
    Entry, EntryKind, Manifest, NotProtected, Origin, Protection, RelPath, SavedFile, Stamp,
};
use super::platform;
use super::scan::{self, FoundKind};
use super::service::{write_atomic, CheckpointError, CheckpointService, Result};
use super::store::hash_file;
use crate::commands::fs::{replace_contents, temp_path_beside};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    CreateDirectory,
    WriteFile {
        stamp: Stamp,
        saved: SavedFile,
    },
    CreateSymlink {
        target: RelPath,
    },
    /// The contents are right, but the permissions are not.
    SetPermissions,
    /// It did not exist at the time of the checkpoint.
    MoveToTrash,
}

/// What is at a path right now.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Now {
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub path: RelPath,
    pub action: Action,
    expected: Now,
    mode: Option<u32>,
    readonly: bool,
}

/// Why something differs from the checkpoint but cannot be put back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Blocked {
    /// The checkpoint does not contain it.
    NotProtected(NotProtected),
    /// Something of a different kind has taken its place.
    Replaced,
    /// The current version cannot be read.
    Unreadable,
    /// This platform cannot recreate it.
    Unsupported,
}

#[derive(Clone, Debug)]
pub struct RestorePlan {
    pub checkpoint: String,
    pub steps: Vec<Step>,
    pub blocked: Vec<(RelPath, Blocked)>,
    continues_pending: bool,
}

/// How something differs from the checkpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Change {
    Added,
    Edited,
    Deleted,
    Permissions,
}

/// What to do about files whose current version could not be saved first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unprotected<'a> {
    Refuse,
    /// The user agreed to lose the current versions of these.
    Overwrite(&'a [RelPath]),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// Added since the checkpoint, but there is no trash to move it to.
    LeftInPlace,
    /// It changed after it was planned, so it was not touched.
    Changed,
    Failed(String),
}

#[derive(Clone, Debug)]
pub struct RestoreReport {
    /// Restoring this checkpoint undoes the restore.
    pub undo: String,
    pub outcomes: Vec<(RelPath, Outcome)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    Finish,
    Undo,
}

const JOURNAL_VERSION: u32 = 1;

/// Exists only while a restore is running, so finding one means it stopped.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    version: u32,
    target: String,
    undo: String,
    paths: Vec<RelPath>,
}

fn look(root: &Path, relative: &Path) -> Now {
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

fn is_inside(path: &Path, folders: &HashSet<&Path>) -> bool {
    path.ancestors().any(|ancestor| folders.contains(ancestor))
}

fn has_permissions(path: &Path, mode: Option<u32>, readonly: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| match mode {
        Some(mode) => scan::unix_mode(&meta) == Some(mode),
        None => meta.permissions().readonly() == readonly,
    })
}

/// `path` must not be a symlink.
fn set_permissions(path: &Path, mode: Option<u32>, readonly: bool) -> io::Result<()> {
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

impl CheckpointService {
    /// List what has to happen to return to a checkpoint. `only` limits this to
    /// some files and folders. Nothing is changed.
    pub fn plan_restore(&self, id: &str, only: Option<&[RelPath]>) -> Result<RestorePlan> {
        let manifest = self.load(id)?;
        let current = scan::scan(
            &self.root,
            &self.data_dir,
            &self.settings.skip,
            &self.control,
        )?;
        let present: HashMap<&Path, Now> = current
            .found
            .iter()
            .map(|found| {
                let now = match &found.kind {
                    FoundKind::File { stamp, .. } => Now::File(stamp.clone()),
                    FoundKind::Directory { .. } => Now::Directory,
                    FoundKind::Symlink { target } => Now::Symlink(target.clone()),
                    FoundKind::Other(_) => Now::Other,
                };
                (found.path.as_path(), now)
            })
            .collect();
        let selected = |path: &Path| {
            only.map_or(true, |only| {
                only.iter().any(|wanted| path.starts_with(&wanted.0))
            })
        };
        let leads_to_selected = |path: &Path| {
            only.is_some_and(|only| only.iter().any(|wanted| wanted.0.starts_with(path)))
        };

        let mut plan = RestorePlan {
            checkpoint: manifest.id.clone(),
            steps: Vec::new(),
            blocked: Vec::new(),
            continues_pending: false,
        };
        // Names that exist without being listed. On filesystems that ignore
        // case, "a.txt" still exists after a rename to "A.txt", and trashing
        // the seemingly new "A.txt" would remove the original.
        let mut alias_ids = HashSet::new();
        let mut alias_names = HashSet::new();
        let total = manifest.entries.len() as u64;
        for (index, entry) in manifest.entries.iter().enumerate() {
            self.control.step(Progress {
                phase: Phase::Comparing,
                items: index as u64,
                total_items: Some(total),
                bytes: 0,
                total_bytes: 0,
            })?;
            let path = entry.path.0.as_path();
            let now = match present.get(path) {
                Some(now) => now.clone(),
                None => {
                    let now = look(&self.root, path);
                    if !matches!(now, Now::Missing | Now::ParentReplaced) {
                        alias_names.insert(path.to_string_lossy().to_lowercase());
                        alias_ids.extend(scan::file_id(&self.root.join(path)));
                    }
                    now
                }
            };
            if selected(path) {
                self.plan_entry(&manifest, entry, now, &mut plan);
            } else if leads_to_selected(path)
                && now == Now::Missing
                && matches!(entry.kind, EntryKind::Directory { .. })
            {
                // A parent needed by something selected.
                plan.steps
                    .push(Step::new(entry, Action::CreateDirectory, now));
            }
        }

        // Anything in places the checkpoint did not look at is not "added".
        let known: HashSet<&Path> = manifest
            .entries
            .iter()
            .map(|entry| entry.path.0.as_path())
            .collect();
        let unseen: HashSet<&Path> = manifest
            .skipped
            .iter()
            .map(|skipped| skipped.path.0.as_path())
            .chain(manifest.entries.iter().filter_map(|entry| {
                matches!(entry.kind, EntryKind::Directory { unlisted: Some(_) })
                    .then_some(entry.path.0.as_path())
            }))
            .collect();
        let mut trashed: HashSet<&Path> = HashSet::new();
        for found in &current.found {
            let path = found.path.as_path();
            let is_alias = alias_names.contains(&path.to_string_lossy().to_lowercase())
                || (!alias_ids.is_empty()
                    && scan::file_id(&self.root.join(path))
                        .is_some_and(|id| alias_ids.contains(&id)));
            if known.contains(path)
                || is_alias
                || !selected(path)
                || is_inside(path, &unseen)
                || is_inside(path, &trashed)
            {
                continue;
            }
            trashed.insert(path);
            plan.steps.push(Step {
                path: RelPath(found.path.clone()),
                action: Action::MoveToTrash,
                expected: present[path].clone(),
                mode: None,
                readonly: false,
            });
        }
        Ok(plan)
    }

    fn plan_entry(&self, manifest: &Manifest, entry: &Entry, now: Now, plan: &mut RestorePlan) {
        let path = self.root.join(&entry.path.0);
        let same_permissions = || has_permissions(&path, entry.mode, entry.readonly);
        let action = match (&entry.kind, &now) {
            (_, Now::ParentReplaced) => Err(Blocked::Replaced),
            (_, Now::Other) if !matches!(entry.kind, EntryKind::Other { .. }) => {
                Err(Blocked::Unreadable)
            }

            (EntryKind::File { stamp, protection }, _) => {
                let unchanged = match &now {
                    Now::File(now) => self.is_unchanged(manifest, &path, stamp, protection, now),
                    _ => Some(false),
                };
                match (unchanged, protection) {
                    (None, _) => Err(Blocked::Unreadable),
                    (Some(true), _) if same_permissions() => return,
                    (Some(true), _) => Ok(Action::SetPermissions),
                    (Some(false), _) if now == Now::Directory => Err(Blocked::Replaced),
                    (Some(false), Protection::NotProtected(reason)) => {
                        Err(Blocked::NotProtected(*reason))
                    }
                    (Some(false), Protection::Saved(saved)) => Ok(Action::WriteFile {
                        stamp: stamp.clone(),
                        saved: saved.clone(),
                    }),
                }
            }

            (EntryKind::Directory { .. }, Now::Directory) if same_permissions() => return,
            (EntryKind::Directory { .. }, Now::Directory) => Ok(Action::SetPermissions),
            (EntryKind::Directory { .. }, Now::Missing) => Ok(Action::CreateDirectory),
            (EntryKind::Directory { .. }, _) => Err(Blocked::Replaced),

            (EntryKind::Symlink { target }, Now::Symlink(now)) if *now == target.0 => return,
            (EntryKind::Symlink { .. }, Now::Directory) => Err(Blocked::Replaced),
            (EntryKind::Symlink { .. }, _) if !cfg!(unix) => Err(Blocked::Unsupported),
            (EntryKind::Symlink { target }, _) => Ok(Action::CreateSymlink {
                target: target.clone(),
            }),

            (EntryKind::Other { .. }, Now::Other) => return,
            (EntryKind::Other { reason }, _) => Err(Blocked::NotProtected(*reason)),
        };
        match action {
            Ok(action) => plan.steps.push(Step::new(entry, action, now)),
            Err(reason) => plan.blocked.push((entry.path.clone(), reason)),
        }
    }

    /// Returns `None` when the current contents cannot be read.
    fn is_unchanged(
        &self,
        manifest: &Manifest,
        path: &Path,
        then: &Stamp,
        protection: &Protection,
        now: &Stamp,
    ) -> Option<bool> {
        let hash = match protection {
            Protection::Saved(saved) => saved.hash.as_ref(),
            Protection::NotProtected(_) => None,
        };
        if then == now && (hash.is_none() || !manifest.may_be_stale(now)) {
            return Some(true);
        }
        let Some(hash) = hash.filter(|_| then.size == now.size) else {
            return Some(false);
        };
        let (_, current) = platform::open_source(path)
            .and_then(|mut file| hash_file(&mut file))
            .ok()?;
        Some(current == *hash)
    }

    /// Carry out a plan. The current state is saved first, so that this can be
    /// undone; if that is not possible, nothing is touched.
    ///
    /// Cancelling after the first file counts as an interruption: the restore
    /// stays pending until it is finished, undone or dismissed.
    pub fn restore(&self, plan: &RestorePlan, unprotected: Unprotected) -> Result<RestoreReport> {
        let _lock = self.lock()?;
        let pending = self.read_journal()?;
        if pending.is_some() && !plan.continues_pending {
            return Err(CheckpointError::RestorePending);
        }
        let before = self.create_locked(
            std::slice::from_ref(&plan.checkpoint),
            Origin::BeforeRestore,
        )?;
        let checked = self
            .check_can_undo(plan, &before, unprotected)
            .and_then(|()| self.check_space(plan))
            .and_then(|()| self.control.check());
        if let Err(err) = checked {
            // Nothing was restored, so there is nothing to undo.
            let _ = self.discard_checkpoint(&before.id);
            return Err(err);
        }

        // When continuing an interrupted restore, undoing still means going
        // back to before it first started.
        let undo = pending.map_or(before.id, |journal| journal.undo);
        let journal = Journal {
            version: JOURNAL_VERSION,
            target: plan.checkpoint.clone(),
            undo: undo.clone(),
            paths: plan.steps.iter().map(|step| step.path.clone()).collect(),
        };
        let bytes = serde_json::to_vec(&journal).map_err(io::Error::from)?;
        write_atomic(&self.journal_path(), &bytes)?;

        let outcomes = self.run_steps(plan)?;
        fs::remove_file(self.journal_path())?;
        platform::sync_dir(&self.dir)?;
        Ok(RestoreReport { undo, outcomes })
    }

    fn run_steps(&self, plan: &RestorePlan) -> Result<Vec<(RelPath, Outcome)>> {
        let staging = self.dir.join("staging");
        platform::create_private_dir(&staging)?;
        let mut outcomes = Vec::with_capacity(plan.steps.len());
        let size_of = |step: &Step| match &step.action {
            Action::WriteFile { stamp, .. } => stamp.size,
            _ => 0,
        };
        let mut progress = Progress {
            phase: Phase::Restoring,
            items: 0,
            total_items: Some(plan.steps.len() as u64),
            bytes: 0,
            total_bytes: plan.steps.iter().map(size_of).sum(),
        };
        for (_index, step) in plan.steps.iter().enumerate() {
            #[cfg(test)]
            if self.crash_after == Some(_index) {
                return Err(io::Error::new(io::ErrorKind::Other, "simulated crash").into());
            }
            let now = look(&self.root, &step.path.0);
            let outcome = if now != step.expected {
                if self.is_already_restored(step, &now) {
                    Outcome::Done
                } else {
                    Outcome::Changed
                }
            } else {
                self.run_step(step, &staging.join("file"))
                    .unwrap_or_else(|err| Outcome::Failed(err.to_string()))
            };
            outcomes.push((step.path.clone(), outcome));
            progress.items += 1;
            progress.bytes += size_of(step);
            let cancelled = self.control.step(progress);
            // Once every step is done there is nothing left to cancel.
            if outcomes.len() < plan.steps.len() {
                cancelled?;
            }
        }
        // Last, because a read-only folder would block the steps inside it.
        for (step, (_, outcome)) in plan.steps.iter().zip(&mut outcomes) {
            let is_directory = step.action == Action::CreateDirectory
                || (step.action == Action::SetPermissions && step.expected == Now::Directory);
            if is_directory && *outcome == Outcome::Done {
                if let Err(err) =
                    set_permissions(&self.root.join(&step.path.0), step.mode, step.readonly)
                {
                    *outcome = Outcome::Failed(err.to_string());
                }
            }
        }
        Ok(outcomes)
    }

    /// Restoring one of several hard links to a file restores them all.
    fn is_already_restored(&self, step: &Step, now: &Now) -> bool {
        match (&step.action, now) {
            (Action::WriteFile { stamp, saved }, Now::File(now)) => {
                let current = platform::open_source(&self.root.join(&step.path.0))
                    .and_then(|mut file| hash_file(&mut file));
                stamp.size == now.size
                    && current.is_ok_and(|(_, hash)| saved.hash.as_ref() == Some(&hash))
            }
            _ => false,
        }
    }

    fn run_step(&self, step: &Step, staged: &Path) -> Result<Outcome> {
        let path = self.root.join(&step.path.0);
        match &step.action {
            Action::CreateDirectory => fs::create_dir(&path)?,
            Action::SetPermissions if step.expected == Now::Directory => {}
            Action::SetPermissions => set_permissions(&path, step.mode, step.readonly)?,
            Action::WriteFile { stamp, saved } => {
                // Left over from a crash.
                let _ = fs::remove_file(staged);
                // Fully verified before anything in the project is touched.
                self.extract(stamp, saved, staged)?;
                let result = self.write_file(step, &path, staged);
                let _ = fs::remove_file(staged);
                return result;
            }
            Action::CreateSymlink { target } => return self.write_symlink(step, &path, &target.0),
            Action::MoveToTrash => return self.discard(&path),
        }
        Ok(Outcome::Done)
    }

    fn discard(&self, path: &Path) -> Result<Outcome> {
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
        Ok(match result {
            Some(Ok(())) => Outcome::Done,
            Some(Err(message)) => Outcome::Failed(message),
            None => Outcome::LeftInPlace,
        })
    }

    fn write_file(&self, step: &Step, path: &Path, staged: &Path) -> Result<Outcome> {
        let mut source = fs::File::open(staged)?;
        if let Now::File(_) = step.expected {
            let meta = fs::symlink_metadata(path)?;
            // Preparing a large file takes time, so look once more.
            if look(&self.root, &step.path.0) != step.expected {
                return Ok(Outcome::Changed);
            }
            let was_readonly = meta.permissions().readonly();
            if was_readonly {
                make_writable(path, &meta)?;
            }
            let current = fs::symlink_metadata(path)?;
            if let Err(err) = replace_contents(path, &current, &mut source) {
                if was_readonly {
                    let _ = fs::set_permissions(path, meta.permissions());
                }
                return Err(err.into());
            }
            set_permissions(path, step.mode, step.readonly)?;
            return Ok(Outcome::Done);
        }

        let temp = temp_path_beside(path);
        let result = (|| {
            let mut file = platform::create_private_file(&temp)?;
            io::copy(&mut source, &mut file)?;
            file.sync_all()?;
            drop(file);
            set_permissions(&temp, step.mode, step.readonly)?;
            self.put_in_place(step, &temp, path)
        })();
        self.finish_new_file(&temp, result)
    }

    fn write_symlink(&self, step: &Step, path: &Path, target: &Path) -> Result<Outcome> {
        #[cfg(unix)]
        {
            let temp = temp_path_beside(path);
            let result = std::os::unix::fs::symlink(target, &temp)
                .and_then(|()| self.put_in_place(step, &temp, path));
            self.finish_new_file(&temp, result)
        }
        #[cfg(not(unix))]
        {
            let _ = (step, path, target);
            Ok(Outcome::Failed("Links cannot be restored here".into()))
        }
    }

    /// Returns false when the target is not what was expected any more.
    fn put_in_place(&self, step: &Step, temp: &Path, path: &Path) -> io::Result<bool> {
        if look(&self.root, &step.path.0) != step.expected {
            return Ok(false);
        }
        if step.expected != Now::Missing {
            return fs::rename(temp, path).map(|()| true);
        }
        match move_to_free_name(temp, path) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(err) => Err(err),
        }
    }

    fn finish_new_file(&self, temp: &Path, result: io::Result<bool>) -> Result<Outcome> {
        if !matches!(result, Ok(true)) {
            let _ = fs::remove_file(temp);
        }
        Ok(if result? {
            Outcome::Done
        } else {
            Outcome::Changed
        })
    }

    /// `before` was saved after the plan was made. Everything about to be
    /// replaced must be in there, in exactly the version the plan saw.
    fn check_can_undo(
        &self,
        plan: &RestorePlan,
        before: &Manifest,
        unprotected: Unprotected,
    ) -> Result<()> {
        let saved: HashMap<&RelPath, &EntryKind> = before
            .entries
            .iter()
            .map(|entry| (&entry.path, &entry.kind))
            .collect();
        let mut changed = Vec::new();
        let mut unsaved = Vec::new();
        for step in &plan.steps {
            if look(&self.root, &step.path.0) != step.expected {
                changed.push(step.path.clone());
                continue;
            }
            // Only these replace contents. The trash keeps what it is given.
            let replaces = matches!(
                step.action,
                Action::WriteFile { .. } | Action::CreateSymlink { .. }
            );
            let can_undo = match (&step.expected, saved.get(&step.path)) {
                _ if !replaces => true,
                (Now::File(now), Some(EntryKind::File { stamp, protection })) => {
                    now == stamp && matches!(protection, Protection::Saved(_))
                }
                (Now::Symlink(now), Some(EntryKind::Symlink { target })) => *now == target.0,
                (Now::Missing, _) => true,
                _ => false,
            };
            if !can_undo {
                unsaved.push(step.path.clone());
            }
        }
        if !changed.is_empty() {
            return Err(CheckpointError::ChangedSincePlan(changed));
        }
        if let Unprotected::Overwrite(agreed) = unprotected {
            unsaved.retain(|path| !agreed.contains(path));
        }
        if !unsaved.is_empty() {
            return Err(CheckpointError::CannotUndo(unsaved));
        }
        Ok(())
    }

    /// Running out of space halfway is recoverable, but better avoided.
    fn check_space(&self, plan: &RestorePlan) -> Result<()> {
        let (mut total, mut largest) = (0u64, 0u64);
        for step in &plan.steps {
            if let Action::WriteFile { stamp, .. } = &step.action {
                let replaced = match &step.expected {
                    Now::File(now) => now.size,
                    _ => 0,
                };
                total = total.saturating_add(stamp.size.saturating_sub(replaced));
                largest = largest.max(stamp.size);
            }
        }
        let in_project = total.saturating_add(largest);
        if platform::disk_space(&self.root)?.available < in_project
            || platform::disk_space(&self.dir)?.available < largest
        {
            return Err(CheckpointError::NoSpace);
        }
        Ok(())
    }

    /// Whether a restore was interrupted, e.g. by a crash.
    pub fn has_pending_restore(&self) -> Result<bool> {
        // While the lock is taken, the restore is still running.
        let _lock = self.lock()?;
        Ok(self.journal_exists())
    }

    /// Plan how to finish or undo an interrupted restore.
    pub fn plan_recovery(&self, recovery: Recovery) -> Result<RestorePlan> {
        let journal = {
            let _lock = self.lock()?;
            self.read_journal()?.ok_or(CheckpointError::NotFound)?
        };
        let id = match recovery {
            Recovery::Finish => &journal.target,
            Recovery::Undo => &journal.undo,
        };
        let mut plan = self.plan_restore(id, Some(&journal.paths))?;
        plan.continues_pending = true;
        Ok(plan)
    }

    /// Leave the project as the interrupted restore left it. The checkpoint
    /// made before that restore stays in the list.
    pub fn dismiss_pending_restore(&self) -> Result<()> {
        let _lock = self.lock()?;
        match fs::remove_file(self.journal_path()) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
            _ => Ok(()),
        }
    }

    /// `keep` plus the checkpoints an interrupted restore depends on.
    pub(super) fn with_pending(&self, keep: &[String]) -> Result<Vec<String>> {
        let mut keep = keep.to_vec();
        match self.read_journal() {
            Ok(Some(journal)) => keep.extend([journal.target, journal.undo]),
            Ok(None) => {}
            // It is unknown which ones it needs.
            Err(CheckpointError::Damaged(_)) => keep = self.manifest_ids()?,
            Err(err) => return Err(err),
        }
        Ok(keep)
    }

    fn journal_path(&self) -> PathBuf {
        self.dir.join("restore.json")
    }

    pub(super) fn journal_exists(&self) -> bool {
        self.journal_path().exists()
    }

    fn read_journal(&self) -> Result<Option<Journal>> {
        let bytes = match fs::read(self.journal_path()) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        serde_json::from_slice::<Journal>(&bytes)
            .ok()
            .filter(|journal| {
                journal.version == JOURNAL_VERSION
                    && journal.paths.iter().all(RelPath::is_contained)
            })
            .map(Some)
            .ok_or_else(|| CheckpointError::Damaged("interrupted restore".into()))
    }
}

impl RestorePlan {
    /// The same plan for some of its steps, plus the folders they need. An
    /// interrupted restore can only be settled as a whole.
    pub fn only(&self, chosen: &[usize]) -> Option<RestorePlan> {
        if self.continues_pending || chosen.is_empty() {
            return None;
        }
        let chosen: Vec<&Path> = chosen
            .iter()
            .map(|index| Some(self.steps.get(*index)?.path.0.as_path()))
            .collect::<Option<_>>()?;
        let is_needed = |step: &Step| {
            let path = step.path.0.as_path();
            chosen.iter().any(|chosen| {
                path.starts_with(chosen)
                    || (step.action == Action::CreateDirectory && chosen.starts_with(path))
            })
        };
        let steps = self.steps.iter().filter(|step| is_needed(step));
        Some(RestorePlan {
            steps: steps.cloned().collect(),
            ..self.clone()
        })
    }

    pub fn is_recovery(&self) -> bool {
        self.continues_pending
    }
}

impl Step {
    pub fn change(&self) -> Change {
        match (&self.action, &self.expected) {
            (Action::MoveToTrash, _) => Change::Added,
            (Action::SetPermissions, _) => Change::Permissions,
            (_, Now::Missing) => Change::Deleted,
            _ => Change::Edited,
        }
    }

    pub fn is_directory(&self) -> bool {
        self.action == Action::CreateDirectory || self.expected == Now::Directory
    }

    fn new(entry: &Entry, action: Action, expected: Now) -> Self {
        Self {
            path: entry.path.clone(),
            action,
            expected,
            mode: entry.mode,
            readonly: entry.readonly,
        }
    }
}

#[cfg(test)]
#[path = "restore_tests.rs"]
mod tests;
