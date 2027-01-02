//! Shows what changed in a version, and puts files back.
//!
//! Files that are not in the history are never touched, because their current
//! contents could not be saved first.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Cursor};
use std::path::{Path, PathBuf};
use std::time::Duration;

use gix::hash::ObjectId;
use gix::objs::tree::EntryKind;
use serde::{Deserialize, Serialize};

use super::scan::{self, Excluded, NotIncluded};
use super::store::{self, uses_git, History, HistoryError, Index, Known, Reason, Result};
use crate::checkpoint::put::{look, set_permissions, Now, Permissions, Writer};
use crate::checkpoint::scan::{file_id, unix_mode};
use crate::checkpoint::{
    name_with_label, platform, write_atomic, Change, Phase, Progress, RelPath, Stamp,
};

/// Opened copies stay at least this long.
const KEEP_OPENED: Duration = Duration::from_secs(24 * 60 * 60);
const JOURNAL_VERSION: u32 = 1;

/// The files of a version.
type Files = BTreeMap<PathBuf, (ObjectId, EntryKind)>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Difference {
    pub path: RelPath,
    pub change: Change,
}

/// What a version changed, compared with the one before.
#[derive(Debug)]
pub struct VersionChanges {
    /// `None` for the oldest version. Then there is nothing to compare with.
    pub previous: Option<String>,
    pub changes: Vec<Difference>,
    /// These changed, but at least one of the two versions does not have them.
    pub not_included: Vec<(RelPath, Excluded)>,
    pub file_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Action {
    WriteFile {
        blob: ObjectId,
        size: u64,
        executable: bool,
    },
    WriteLink {
        target: PathBuf,
    },
    /// The contents are right already.
    SetExecutable(bool),
    /// It did not exist in the version.
    MoveToTrash,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub path: RelPath,
    /// It is not as the undone version left it, so later work is lost too.
    pub changed_later: bool,
    action: Action,
    expected: Now,
}

impl Step {
    /// How the file differs from what it will be.
    pub fn change(&self) -> Change {
        match (&self.action, &self.expected) {
            (Action::MoveToTrash, _) => Change::Added,
            (Action::SetExecutable(_), _) => Change::Permissions,
            (_, Now::Missing) => Change::Deleted,
            _ => Change::Edited,
        }
    }
}

/// Why something cannot be put back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocked {
    /// The version or the next one would not include it.
    NotIncluded(Excluded),
    /// A folder is in its place, or the other way round.
    Replaced,
    /// The current file cannot be read.
    Unreadable,
    /// This platform cannot recreate it.
    Unsupported,
}

#[derive(Clone, Debug)]
pub struct Plan {
    /// The version that files are taken from.
    pub version: String,
    pub steps: Vec<Step>,
    pub blocked: Vec<(RelPath, Blocked)>,
    pub is_recovery: bool,
}

impl Plan {
    /// The same plan for some of its steps. An interrupted one can only be
    /// settled as a whole.
    pub fn only(&self, chosen: &[usize]) -> Option<Plan> {
        if self.is_recovery || chosen.is_empty() {
            return None;
        }
        let steps = chosen.iter().map(|index| self.steps.get(*index).cloned());
        Some(Plan {
            steps: steps.collect::<Option<_>>()?,
            ..self.clone()
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// There is no trash to move it to.
    LeftInPlace,
    /// It changed after it was planned, so it was not touched.
    Changed,
    Failed(String),
}

#[derive(Debug)]
pub struct RestoreReport {
    /// The version from right before.
    pub undo: String,
    pub outcomes: Vec<(RelPath, Outcome)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    Finish,
    Undo,
}

/// Exists only while files are put back, so finding one means it stopped.
#[derive(Serialize, Deserialize)]
struct Journal {
    version: u32,
    target: String,
    undo: String,
    paths: Vec<RelPath>,
}

/// Looks up whether a path was left out, by itself or with a folder.
struct LeftOut<'a>(HashMap<&'a Path, &'a NotIncluded>);

impl<'a> LeftOut<'a> {
    fn new(list: &'a [NotIncluded]) -> Self {
        Self(
            list.iter()
                .map(|item| (item.path.0.as_path(), item))
                .collect(),
        )
    }

    fn reason(&self, path: &Path) -> Option<Excluded> {
        path.ancestors()
            .find_map(|path| self.0.get(path))
            .map(|item| item.reason)
    }

    fn file(&self, path: &Path) -> Option<&'a NotIncluded> {
        self.0.get(path).copied().filter(|item| !item.is_folder)
    }
}

/// Ignored files were left out on purpose, and some change all the time.
fn is_worth_reporting(item: &NotIncluded) -> bool {
    !item.is_folder && !matches!(item.reason, Excluded::Ignored | Excluded::SpecialFile)
}

/// Files that changed between two lists, as far as sizes and times tell.
/// `had` and `has` tell whether the version itself has a file.
fn changed_outside(
    before: &[NotIncluded],
    after: &[NotIncluded],
    had: impl Fn(&Path) -> bool,
    has: impl Fn(&Path) -> bool,
) -> Vec<(RelPath, Excluded)> {
    let (then, now) = (LeftOut::new(before), LeftOut::new(after));
    let mut changed = Vec::new();
    for item in after.iter().filter(|item| is_worth_reporting(item)) {
        let path = item.path.0.as_path();
        let is_same = match then.file(path) {
            Some(old) => (old.size, old.modified_ns) == (item.size, item.modified_ns),
            // Ignored with its folder, for example.
            None => !had(path) && then.reason(path).is_some(),
        };
        if !is_same {
            changed.push((item.path.clone(), item.reason));
        }
    }
    for item in before.iter().filter(|item| is_worth_reporting(item)) {
        let path = item.path.0.as_path();
        // Deleted, or included from now on.
        if now.reason(path).is_none() || has(path) {
            changed.push((item.path.clone(), item.reason));
        }
    }
    changed
}

/// Compares files on disk with saved ones, reading as few as possible.
struct Current<'a> {
    root: &'a Path,
    repo: &'a gix::Repository,
    index: Option<&'a Index>,
    known: HashMap<&'a Path, &'a Known>,
}

impl<'a> Current<'a> {
    fn new(root: &'a Path, repo: &'a gix::Repository, index: Option<&'a Index>) -> Self {
        let files = index.into_iter().flat_map(|index| &index.files);
        Self {
            root,
            repo,
            index,
            known: files.map(|known| (known.path.0.as_path(), known)).collect(),
        }
    }

    /// Ignores permissions. `None` if the file cannot be read.
    fn has_contents(
        &self,
        path: &Path,
        now: &Now,
        (blob, kind): (ObjectId, EntryKind),
    ) -> Result<Option<bool>> {
        Ok(match now {
            Now::File(stamp) if kind != EntryKind::Link => self.is_blob(path, stamp, blob)?,
            Now::Symlink(target) if kind == EntryKind::Link => {
                Some(*target == link_target(self.repo, blob)?)
            }
            _ => Some(false),
        })
    }

    fn is_blob(&self, path: &Path, stamp: &Stamp, blob: ObjectId) -> Result<Option<bool>> {
        let known = self.known.get(path).filter(|known| {
            known.stamp == *stamp && self.index.is_some_and(|index| index.is_certain(stamp))
        });
        if let Some(known) = known {
            return Ok(Some(known.blob == blob.to_string()));
        }
        if self.repo.find_header(blob)?.size() != stamp.size {
            return Ok(Some(false));
        }
        let contents = platform::open_source(&self.root.join(path)).and_then(|mut file| {
            let mut contents = Vec::new();
            io::Read::read_to_end(&mut file, &mut contents)?;
            Ok(contents)
        });
        Ok(match contents {
            Ok(contents) => Some(blob_id(&contents)? == blob),
            Err(_) => None,
        })
    }
}

fn blob_id(contents: &[u8]) -> Result<ObjectId> {
    gix::objs::compute_hash(gix::hash::Kind::Sha1, gix::objs::Kind::Blob, contents)
        .map_err(|err| HistoryError::Damaged(err.to_string()))
}

/// Saved contents, checked against their ID.
fn read_blob(repo: &gix::Repository, blob: ObjectId) -> Result<Vec<u8>> {
    let contents = std::mem::take(&mut repo.find_blob(blob)?.data);
    if blob_id(&contents)? != blob {
        return Err(HistoryError::Damaged("a saved file is not intact".into()));
    }
    Ok(contents)
}

fn link_target(repo: &gix::Repository, blob: ObjectId) -> Result<PathBuf> {
    let target = read_blob(repo, blob)?;
    Ok(gix::path::from_bstr(gix::bstr::BStr::new(&target[..]))?.into_owned())
}

fn files_of(repo: &gix::Repository, commit: &gix::Commit) -> Result<Files> {
    let mut files = Files::new();
    let tree = commit.tree_id()?.detach();
    store::walk(repo, tree, Path::new(""), &mut |path, blob, kind| {
        if kind != EntryKind::Tree {
            files.insert(path.to_path_buf(), (blob, kind));
        }
    })?;
    Ok(files)
}

fn is_executable(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .ok()
        .and_then(|meta| unix_mode(&meta))
        .is_some_and(|mode| mode & 0o100 != 0)
}

/// Only "executable" is in the history. The rest stays as it is, or follows
/// the folder, so that a file in a private folder is private.
fn permissions_for(path: &Path, executable: bool) -> io::Result<Permissions> {
    let with_executable = |mode: u32| {
        if executable {
            mode | ((mode & 0o444) >> 2)
        } else {
            mode & !0o111
        }
    };
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {
            let mode = unix_mode(&meta).map(|mode| {
                // Keeps unusual combinations if there is nothing to change.
                if (mode & 0o100 != 0) == executable {
                    mode
                } else {
                    with_executable(mode)
                }
            });
            Ok(Permissions {
                mode,
                readonly: meta.permissions().readonly(),
            })
        }
        _ => {
            let parent = fs::metadata(path.parent().unwrap_or(path))?;
            Ok(Permissions {
                mode: unix_mode(&parent).map(|mode| with_executable(mode & 0o666 | 0o600)),
                readonly: false,
            })
        }
    }
}

/// Never goes through a link, because that could lead out of the project.
fn create_parents(root: &Path, relative: &Path) -> io::Result<()> {
    let mut folder = root.to_path_buf();
    for part in relative.parent().into_iter().flat_map(Path::components) {
        folder.push(part);
        match fs::symlink_metadata(&folder) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(io::Error::other("A folder was replaced by a file")),
            Err(err) if err.kind() == io::ErrorKind::NotFound => fs::create_dir(&folder)?,
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

impl History {
    /// What a version changed.
    pub fn changes(&self, version: &str) -> Result<VersionChanges> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let commit = self.find(&repo, version)?;
        let files = files_of(&repo, &commit)?;
        let Some(previous) = self.previous(&repo, version)? else {
            return Ok(VersionChanges {
                previous: None,
                changes: Vec::new(),
                not_included: Vec::new(),
                file_count: files.len(),
            });
        };
        let before = files_of(&repo, &self.find(&repo, &previous)?)?;
        let (then, now) = (self.not_included(&previous)?, self.not_included(version)?);
        let (left_then, left_now) = (LeftOut::new(&then), LeftOut::new(&now));
        let mut changes = Vec::new();
        let mut not_included: BTreeMap<RelPath, Excluded> = changed_outside(
            &then,
            &now,
            |path| before.contains_key(path),
            |path| files.contains_key(path),
        )
        .into_iter()
        .collect();
        let mut add = |path: &Path, change, left_out: Option<Excluded>| {
            let path = RelPath(path.to_path_buf());
            match left_out {
                // Not known to have been added or deleted.
                Some(reason) => drop(not_included.insert(path, reason)),
                None => changes.push(Difference { path, change }),
            }
        };
        for (path, (blob, kind)) in &files {
            match before.get(path) {
                None => add(path, Change::Added, left_then.reason(path)),
                Some(old) if *old == (*blob, *kind) => {}
                Some((old, _)) if old == blob && *kind != EntryKind::Link => {
                    add(path, Change::Permissions, None)
                }
                Some(_) => add(path, Change::Edited, None),
            }
        }
        for path in before.keys().filter(|path| !files.contains_key(*path)) {
            add(path, Change::Deleted, left_now.reason(path));
        }
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(VersionChanges {
            previous: Some(previous),
            changes,
            not_included: not_included.into_iter().collect(),
            file_count: files.len(),
        })
    }

    /// List what it takes to have everything as it was in a version.
    pub fn plan_return(&self, version: &str) -> Result<Plan> {
        self.plan(version, None, None)
    }

    /// List what it takes to undo what a version changed.
    pub fn plan_undo(&self, version: &str) -> Result<Plan> {
        let changes = self.changes(version)?;
        let previous = changes.previous.ok_or(HistoryError::NotFound)?;
        let paths = changes.changes.into_iter().map(|item| item.path.0);
        let mut plan = self.plan(&previous, Some(&paths.collect()), Some(version))?;
        let reasons = changes.not_included.into_iter();
        plan.blocked
            .extend(reasons.map(|(path, reason)| (path, Blocked::NotIncluded(reason))));
        Ok(plan)
    }

    /// List what it takes to finish or undo an interrupted restore.
    pub fn plan_recovery(&self, recovery: Recovery) -> Result<Plan> {
        let journal = self.read_journal()?.ok_or(HistoryError::NotFound)?;
        let version = match recovery {
            Recovery::Finish => &journal.target,
            Recovery::Undo => &journal.undo,
        };
        let paths = journal.paths.into_iter().map(|path| path.0).collect();
        let mut plan = self.plan(version, Some(&paths), None)?;
        plan.is_recovery = true;
        Ok(plan)
    }

    /// `only` limits this to some files. `undone` is the version they are
    /// expected to be from.
    fn plan(
        &self,
        version: &str,
        only: Option<&HashSet<PathBuf>>,
        undone: Option<&str>,
    ) -> Result<Plan> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let target = files_of(&repo, &self.find(&repo, version)?)?;
        let undone = match undone {
            Some(undone) => Some(files_of(&repo, &self.find(&repo, undone)?)?),
            None => None,
        };
        let target_list = self.not_included(version)?;
        let left_then = LeftOut::new(&target_list);
        let now = scan::scan(
            &repo,
            &self.root,
            &self.data_folder,
            self.max_file,
            &self.control,
        )?;
        let left_now = LeftOut::new(&now.not_included);
        let index = store::latest(&repo)?.and_then(|latest| self.load_index(latest));
        let current = Current::new(&self.root, &repo, index.as_ref());
        let is_selected = |path: &Path| only.is_none_or(|only| only.contains(path));
        let changed_later = |path: &Path, now: &Now| -> Result<bool> {
            let Some(undone) = &undone else {
                return Ok(false);
            };
            Ok(match undone.get(path) {
                Some(entry) => current.has_contents(path, now, *entry)? != Some(true),
                None => *now != Now::Missing,
            })
        };

        let mut steps = Vec::new();
        let mut blocked = Vec::new();
        // Where file names ignore case, "a.txt" still exists after a rename to
        // "A.txt". Trashing the seemingly new "A.txt" would remove the original.
        let listed: HashSet<&Path> = now.found.iter().map(|found| found.path.as_path()).collect();
        let mut alias_names = HashSet::new();
        let mut alias_ids = HashSet::new();
        let total = target.len() as u64;
        for (number, (path, entry)) in target.iter().enumerate() {
            self.step(Phase::Comparing, number as u64, total)?;
            let now = look(&self.root, path);
            if !listed.contains(path.as_path())
                && !matches!(now, Now::Missing | Now::ParentReplaced)
            {
                alias_names.insert(path.to_string_lossy().to_lowercase());
                alias_ids.extend(file_id(&self.root.join(path)));
            }
            if !is_selected(path) {
                continue;
            }
            let action = match &now {
                Now::Missing => Ok(None),
                Now::Directory | Now::ParentReplaced => Err(Blocked::Replaced),
                Now::Other => Err(Blocked::Unreadable),
                Now::File(_) | Now::Symlink(_) => {
                    let left_out = left_now.reason(path);
                    // Reading it would download it.
                    let same = match left_out {
                        Some(Excluded::OnlineOnly) => Some(false),
                        _ => current.has_contents(path, &now, *entry)?,
                    };
                    match (same, left_out) {
                        (Some(true), _) => {
                            let executable = entry.1 == EntryKind::BlobExecutable;
                            let differs = cfg!(unix)
                                && entry.1 != EntryKind::Link
                                && is_executable(&self.root.join(path)) != executable;
                            if !differs {
                                continue;
                            }
                            Ok(Some(Action::SetExecutable(executable)))
                        }
                        (_, Some(reason)) => Err(Blocked::NotIncluded(reason)),
                        (None, None) => Err(Blocked::Unreadable),
                        (Some(false), None) => Ok(None),
                    }
                }
            };
            let action = match action {
                Ok(Some(action)) => Ok(action),
                Ok(None) if entry.1 == EntryKind::Link && !cfg!(unix) => Err(Blocked::Unsupported),
                Ok(None) if entry.1 == EntryKind::Link => Ok(Action::WriteLink {
                    target: link_target(&repo, entry.0)?,
                }),
                Ok(None) => Ok(Action::WriteFile {
                    blob: entry.0,
                    size: repo.find_header(entry.0)?.size(),
                    executable: entry.1 == EntryKind::BlobExecutable,
                }),
                Err(reason) => Err(reason),
            };
            match action {
                Ok(action) => steps.push(Step {
                    changed_later: changed_later(path, &now)?,
                    path: RelPath(path.clone()),
                    action,
                    expected: now,
                }),
                Err(reason) => blocked.push((RelPath(path.clone()), reason)),
            }
        }

        for found in &now.found {
            let path = found.path.as_path();
            if target.contains_key(path) || !is_selected(path) {
                continue;
            }
            let is_alias = alias_names.contains(&path.to_string_lossy().to_lowercase())
                || (!alias_ids.is_empty()
                    && file_id(&self.root.join(path)).is_some_and(|id| alias_ids.contains(&id)));
            if is_alias || left_then.reason(path).is_some() {
                // Not new, or not known to be.
                continue;
            }
            let now = look(&self.root, path);
            if now == Now::Missing {
                continue;
            }
            steps.push(Step {
                changed_later: changed_later(path, &now)?,
                path: RelPath(found.path.clone()),
                action: Action::MoveToTrash,
                expected: now,
            });
        }
        match only {
            // Added back then, but left out now.
            Some(only) => {
                let gone = only.iter().filter(|path| !target.contains_key(*path));
                for path in gone.filter(|path| look(&self.root, path) != Now::Missing) {
                    if let Some(reason) = left_now.reason(path) {
                        blocked.push((RelPath(path.clone()), Blocked::NotIncluded(reason)));
                    }
                }
            }
            None => {
                let changed = changed_outside(
                    &target_list,
                    &now.not_included,
                    |path| target.contains_key(path),
                    |path| listed.contains(path),
                );
                // Being included from now on is not a change by itself.
                let is_same = |path: &Path| match (left_then.file(path), look(&self.root, path)) {
                    (Some(then), Now::File(now)) => {
                        then.size == Some(now.size) && then.modified_ns == Some(now.modified_ns)
                    }
                    _ => false,
                };
                let changed = changed
                    .into_iter()
                    .filter(|(path, _)| !target.contains_key(&path.0) && !is_same(&path.0))
                    .map(|(path, reason)| (path, Blocked::NotIncluded(reason)));
                blocked.extend(changed);
            }
        }
        steps.sort_by(|a, b| a.path.cmp(&b.path));
        blocked.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(Plan {
            version: version.to_string(),
            steps,
            blocked,
            is_recovery: false,
        })
    }

    /// Carry out a plan. The current state is saved first, so that this can be
    /// undone. If that is not possible, nothing is touched.
    ///
    /// Stopping after the first file leaves it pending until it is finished,
    /// undone or dismissed.
    pub fn restore(&self, plan: &Plan) -> Result<RestoreReport> {
        if uses_git(&self.root) {
            return Err(HistoryError::UsesGit);
        }
        let _lock = self.lock()?;
        let pending = self.read_journal()?;
        if pending.is_some() && !plan.is_recovery {
            return Err(HistoryError::RestorePending);
        }
        self.check_unchanged(plan)?;
        let (saved, files) = self.save_locked(Reason::Undo, "")?;
        self.check_unchanged(plan)?;
        check_saved(plan, &files)?;
        self.check_space(plan)?;
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        // It could have been deleted in another window.
        self.find(&repo, &plan.version)?;

        // When settling an interrupted restore, undoing still means going back
        // to before it first started.
        let undo = pending.map_or(saved.version.id, |journal| journal.undo);
        let journal = Journal {
            version: JOURNAL_VERSION,
            target: plan.version.clone(),
            undo: undo.clone(),
            paths: plan.steps.iter().map(|step| step.path.clone()).collect(),
        };
        let bytes = serde_json::to_vec(&journal).map_err(io::Error::from)?;
        write_atomic(&self.journal_file(), &bytes)?;

        let mut outcomes = Vec::with_capacity(plan.steps.len());
        let total = plan.steps.len() as u64;
        for step in &plan.steps {
            let outcome = self
                .run_step(&repo, step)
                .unwrap_or_else(|err| Outcome::Failed(err.to_string()));
            outcomes.push((step.path.clone(), outcome));
            let result = self.step(Phase::Restoring, outcomes.len() as u64, total);
            // Once everything is done there is nothing left to stop.
            if outcomes.len() < plan.steps.len() {
                result?;
                self.crash("first step")?;
            }
        }
        fs::remove_file(self.journal_file())?;
        platform::sync_dir(&self.dir)?;
        Ok(RestoreReport { undo, outcomes })
    }

    fn run_step(&self, repo: &gix::Repository, step: &Step) -> Result<Outcome> {
        let relative = step.path.0.as_path();
        let path = self.root.join(relative);
        // Before anything else, so that a changed file is not even prepared for.
        if look(&self.root, relative) != step.expected {
            return Ok(Outcome::Changed);
        }
        let writer = Writer {
            root: &self.root,
            trash: &*self.trash,
        };
        let is_done = match &step.action {
            Action::WriteFile {
                blob, executable, ..
            } => {
                let contents = read_blob(repo, *blob)?;
                create_parents(&self.root, relative)?;
                let permissions = permissions_for(&path, *executable)?;
                let mut contents = Cursor::new(contents);
                writer.write_file(relative, &step.expected, permissions, &mut contents)?
            }
            Action::WriteLink { target } => {
                create_parents(&self.root, relative)?;
                writer.write_symlink(relative, &step.expected, target)?
            }
            Action::SetExecutable(executable) => {
                let permissions = permissions_for(&path, *executable)?;
                set_permissions(&path, permissions.mode, permissions.readonly)?;
                true
            }
            Action::MoveToTrash => {
                return Ok(match writer.move_to_trash(relative)? {
                    Some(Ok(())) => Outcome::Done,
                    Some(Err(message)) => Outcome::Failed(message),
                    None => Outcome::LeftInPlace,
                })
            }
        };
        Ok(if is_done {
            Outcome::Done
        } else {
            Outcome::Changed
        })
    }

    fn check_unchanged(&self, plan: &Plan) -> Result<()> {
        let changed: Vec<RelPath> = plan
            .steps
            .iter()
            .filter(|step| look(&self.root, &step.path.0) != step.expected)
            .map(|step| step.path.clone())
            .collect();
        if changed.is_empty() {
            Ok(())
        } else {
            Err(HistoryError::Changed(changed))
        }
    }

    /// Running out of space halfway is recoverable, but better avoided.
    fn check_space(&self, plan: &Plan) -> Result<()> {
        let (mut total, mut largest) = (0u64, 0u64);
        for step in &plan.steps {
            if let Action::WriteFile { size, .. } = step.action {
                let replaced = match &step.expected {
                    Now::File(now) => now.size,
                    _ => 0,
                };
                total = total.saturating_add(size.saturating_sub(replaced));
                largest = largest.max(size);
            }
        }
        if platform::disk_space(&self.root)?.available < total.saturating_add(largest) {
            return Err(HistoryError::NoSpace);
        }
        Ok(())
    }

    /// Whether files were being put back when Farledge stopped.
    pub fn has_pending_restore(&self) -> bool {
        // While another window has the lock, it may still be running.
        self.journal_file().exists()
            && matches!(platform::try_lock(&self.dir.join("lock")), Ok(Some(_)))
            && self.journal_file().exists()
    }

    /// Leave everything as the interrupted restore left it.
    pub fn dismiss_pending_restore(&self) -> Result<()> {
        let _lock = self.lock()?;
        match fs::remove_file(self.journal_file()) {
            Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
            _ => Ok(()),
        }
    }

    /// Versions that must not be removed until it is settled.
    pub(super) fn needed_by_pending(&self) -> Result<Vec<String>> {
        let journal = self.read_journal()?;
        Ok(journal.map_or_else(Vec::new, |journal| vec![journal.target, journal.undo]))
    }

    pub(super) fn journal_file(&self) -> PathBuf {
        self.dir.join("restore.json")
    }

    fn read_journal(&self) -> Result<Option<Journal>> {
        let bytes = match fs::read(self.journal_file()) {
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
            .ok_or_else(|| HistoryError::Damaged("the interrupted undo cannot be read".into()))
    }

    fn step(&self, phase: Phase, items: u64, total: u64) -> Result<()> {
        self.control
            .step(Progress {
                phase,
                items,
                total_items: Some(total),
                bytes: 0,
                total_bytes: 0,
            })
            .map_err(|_| HistoryError::Cancelled)
    }

    fn previous(&self, repo: &gix::Repository, version: &str) -> Result<Option<String>> {
        let commits = self.commits(repo)?;
        let position = commits.iter().position(|id| id.to_string() == version);
        Ok(position
            .and_then(|position| commits.get(position + 1))
            .map(ToString::to_string))
    }

    /// Whether the file on disk has the contents of a version.
    pub fn is_current(&self, version: &str, path: &RelPath) -> Result<bool> {
        let repo = self.open_existing()?.ok_or(HistoryError::NotFound)?;
        let files = files_of(&repo, &self.find(&repo, version)?)?;
        let Some(entry) = files.get(&path.0) else {
            return Ok(false);
        };
        let now = look(&self.root, &path.0);
        let same = Current::new(&self.root, &repo, None).has_contents(&path.0, &now, *entry)?;
        Ok(same == Some(true))
    }

    pub(super) fn opened_dir(&self) -> PathBuf {
        self.dir.join("opened")
    }

    /// Make a read-only copy for another app to open. `label` tells it apart
    /// from the current file.
    pub fn copy_for_opening(&self, version: &str, path: &RelPath, label: &str) -> Result<PathBuf> {
        let _lock = self.lock()?;
        self.remove_opened();
        let contents = self.read(version, path)?;
        let key = blob_id(&contents)?;
        platform::create_private_dir(&self.opened_dir())?;
        // Not every app can open two files with the same name.
        let dir = self.opened_dir().join(format!("{version}-{key}"));
        platform::create_private_dir(&dir)?;
        let copy = dir.join(name_with_label(&path.0, label));
        // It may still be open, and some systems do not let it be replaced then.
        if fs::read(&copy).is_ok_and(|existing| existing == contents) {
            return Ok(copy);
        }
        write_atomic(&copy, &contents)?;
        // Edits would be lost with the copy, so let apps point that out.
        let mut permissions = fs::metadata(&copy)?.permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&copy, permissions)?;
        Ok(copy)
    }

    /// Problems are ignored: a copy that is still open is removed next time.
    fn remove_opened(&self) {
        for item in fs::read_dir(self.opened_dir())
            .into_iter()
            .flatten()
            .flatten()
        {
            let age = item
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.elapsed().ok());
            if age.is_some_and(|age| age >= KEEP_OPENED) {
                let _ = store::remove_folder(&item.path());
            }
        }
    }
}

/// Everything that will be replaced must have been saved, exactly as planned.
fn check_saved(plan: &Plan, files: &[Known]) -> Result<()> {
    let saved: HashMap<&RelPath, &Stamp> =
        files.iter().map(|file| (&file.path, &file.stamp)).collect();
    let mut unsaved = Vec::new();
    for step in &plan.steps {
        let is_safe = match (&step.action, &step.expected) {
            // The trash keeps what it is given.
            (Action::MoveToTrash | Action::SetExecutable(_), _) | (_, Now::Missing) => true,
            (_, Now::File(now)) => saved.get(&step.path) == Some(&now),
            (_, Now::Symlink(_)) => saved.contains_key(&step.path),
            _ => false,
        };
        if !is_safe {
            unsaved.push(step.path.clone());
        }
    }
    if unsaved.is_empty() {
        Ok(())
    } else {
        Err(HistoryError::CannotSave(unsaved))
    }
}

#[cfg(test)]
#[path = "restore_tests.rs"]
mod tests;
