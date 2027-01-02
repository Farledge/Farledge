use super::*;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

const MAX_FILE: u64 = 1000;

struct Setup {
    project: TempDir,
    data: TempDir,
    /// What was moved to the trash.
    trash: Arc<Mutex<Vec<PathBuf>>>,
}

impl Setup {
    fn new() -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
            trash: Arc::default(),
        }
    }

    fn limited(&self, max_file: u64) -> History {
        let mut history = History::open(self.data.path(), self.project.path(), max_file).unwrap();
        let trash = self.trash.clone();
        history.trash = Box::new(move |path| {
            fs::remove_file(path).unwrap();
            trash.lock().unwrap().push(path.to_path_buf());
            Some(Ok(()))
        });
        history
    }

    fn history(&self) -> History {
        self.limited(MAX_FILE)
    }

    fn save(&self) -> String {
        let saved = self.history().save(Reason::Manual, "").unwrap();
        assert!(saved.is_new);
        saved.version.id
    }

    fn path(&self, path: &str) -> PathBuf {
        self.project.path().join(path)
    }

    fn write(&self, path: &str, contents: impl AsRef<[u8]>) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.path(path)).unwrap()
    }

    fn remove(&self, path: &str) {
        fs::remove_file(self.path(path)).unwrap();
    }

    fn has_trashed(&self, path: &str) -> bool {
        let path = self.project.path().canonicalize().unwrap().join(path);
        self.trash.lock().unwrap().contains(&path)
    }
}

fn steps(plan: &Plan) -> Vec<(&str, Change)> {
    plan.steps
        .iter()
        .map(|step| (step.path.0.to_str().unwrap(), step.change()))
        .collect()
}

fn blocked(plan: &Plan) -> Vec<(&str, Blocked)> {
    plan.blocked
        .iter()
        .map(|(path, reason)| (path.0.to_str().unwrap(), *reason))
        .collect()
}

fn all_done(report: &RestoreReport) -> bool {
    report
        .outcomes
        .iter()
        .all(|(_, outcome)| *outcome == Outcome::Done)
}

#[test]
fn lists_what_a_version_changed() {
    let setup = Setup::new();
    setup.write("edited", "1");
    setup.write("deleted", "1");
    setup.write("same", "1");
    let first = setup.save();
    setup.write("edited", "2");
    setup.remove("deleted");
    setup.write("new/added", "1");
    let second = setup.save();

    let changes = setup.history().changes(&second).unwrap();
    assert_eq!(changes.previous.as_deref(), Some(&first[..]));
    assert_eq!(changes.file_count, 3);
    let found: Vec<_> = changes
        .changes
        .iter()
        .map(|item| (item.path.0.to_str().unwrap(), item.change))
        .collect();
    let expected = [
        ("deleted", Change::Deleted),
        ("edited", Change::Edited),
        ("new/added", Change::Added),
    ];
    assert_eq!(found, expected);
    let oldest = setup.history().changes(&first).unwrap();
    assert!(oldest.previous.is_none() && oldest.changes.is_empty());
}

#[test]
fn returns_to_a_version_and_back() {
    let setup = Setup::new();
    setup.write("edited", "1\r\n");
    setup.write("folder/deleted", "1");
    setup.write("same", "1");
    let first = setup.save();
    setup.write("edited", "22");
    fs::remove_dir_all(setup.path("folder")).unwrap();
    setup.write("added", "1");

    let history = setup.history();
    let plan = history.plan_return(&first).unwrap();
    let expected = [
        ("added", Change::Added),
        ("edited", Change::Edited),
        ("folder/deleted", Change::Deleted),
    ];
    assert_eq!(steps(&plan), expected);
    let report = history.restore(&plan).unwrap();
    assert!(all_done(&report));
    assert_eq!(setup.read("edited"), "1\r\n");
    assert_eq!(setup.read("folder/deleted"), "1");
    assert!(setup.has_trashed("added"));
    assert!(history.plan_return(&first).unwrap().steps.is_empty());
    assert!(!history.has_pending_restore());

    // Undoing it, with what was never saved by hand.
    let versions = history.versions().unwrap();
    assert_eq!(
        (&versions[0].id, versions[0].reason),
        (&report.undo, Reason::Undo)
    );
    let plan = history.plan_return(&report.undo).unwrap();
    assert!(all_done(&history.restore(&plan).unwrap()));
    assert_eq!(setup.read("edited"), "22");
    assert_eq!(setup.read("added"), "1");
    assert!(!setup.path("folder/deleted").exists());
}

#[test]
fn undoes_one_version_and_keeps_later_work() {
    let setup = Setup::new();
    setup.write("a", "1");
    setup.write("b", "1");
    setup.write("c", "1");
    setup.save();
    setup.write("a", "task");
    setup.write("b", "task");
    setup.write("made", "task");
    let task = setup.save();
    setup.write("b", "later");
    setup.write("c", "later");
    setup.save();

    let history = setup.history();
    let plan = history.plan_undo(&task).unwrap();
    let later: Vec<_> = plan.steps.iter().map(|step| step.changed_later).collect();
    assert_eq!(
        steps(&plan),
        [
            ("a", Change::Edited),
            ("b", Change::Edited),
            ("made", Change::Added)
        ]
    );
    assert_eq!(later, [false, true, false]);

    let report = history.restore(&plan.only(&[0, 2]).unwrap()).unwrap();
    assert!(all_done(&report));
    assert_eq!(setup.read("a"), "1");
    assert_eq!(setup.read("b"), "later");
    assert_eq!(setup.read("c"), "later");
    assert!(!setup.path("made").exists());
    assert!(plan.only(&[9]).is_none());
}

/// Neither overwritten nor deleted, whatever the lists say now.
#[test]
fn never_touches_files_that_cannot_be_saved() {
    let setup = Setup::new();
    setup.write("grows.txt", "small");
    setup.write("ignored-later.txt", "1");
    setup.write("film.mp4", vec![1; 2000]);
    setup.write("same-film.mp4", vec![1; 2000]);
    let first = setup.save();
    setup.write("grows.txt", vec![b'x'; 2000]);
    setup.write("ignored-later.txt", "2");
    setup.write(".gitignore", "ignored*\n");
    setup.write("film.mp4", vec![2; 3000]);
    setup.write("new-film.mp4", vec![1; 2000]);
    let second = setup.save();

    let history = setup.history();
    let expected = [
        ("film.mp4", Blocked::NotIncluded(Excluded::TooLarge)),
        ("grows.txt", Blocked::NotIncluded(Excluded::TooLarge)),
        ("ignored-later.txt", Blocked::NotIncluded(Excluded::Ignored)),
        ("new-film.mp4", Blocked::NotIncluded(Excluded::TooLarge)),
    ];
    let plan = history.plan_return(&first).unwrap();
    assert_eq!(steps(&plan), [(".gitignore", Change::Added)]);
    assert_eq!(blocked(&plan), expected);
    // The same when undoing, and none of it counts as deleted.
    let plan = history.plan_undo(&second).unwrap();
    assert_eq!(steps(&plan), [(".gitignore", Change::Added)]);
    assert_eq!(blocked(&plan), expected);
    history.restore(&plan).unwrap();
    assert_eq!(setup.read("ignored-later.txt"), "2");
    assert_eq!(setup.read("grows.txt").len(), 2000);

    // With a higher limit they are included, but were not at the time, so they
    // must not be seen as added.
    let plan = setup.limited(5000).plan_return(&first).unwrap();
    let found = steps(&plan);
    assert!(found
        .iter()
        .all(|(path, _)| !path.ends_with("film.mp4") || *path == "new-film.mp4"));
    assert_eq!(
        blocked(&plan),
        [("film.mp4", Blocked::NotIncluded(Excluded::TooLarge))]
    );
}

#[test]
fn files_and_folders_do_not_replace_each_other() {
    let setup = Setup::new();
    setup.write("was-file", "1");
    setup.write("was-folder/a", "1");
    let first = setup.save();
    setup.remove("was-file");
    setup.write("was-file/inner", "2");
    fs::remove_dir_all(setup.path("was-folder")).unwrap();
    setup.write("was-folder", "2");
    let plan = setup.history().plan_return(&first).unwrap();
    assert_eq!(
        blocked(&plan),
        [
            ("was-file", Blocked::Replaced),
            ("was-folder/a", Blocked::Replaced)
        ]
    );
}

#[cfg(unix)]
#[test]
fn links_and_permissions() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let setup = Setup::new();
    let mode = |path: &str| fs::metadata(setup.path(path)).unwrap().permissions().mode() & 0o777;
    let set_mode = |path: &str, mode| {
        fs::set_permissions(setup.path(path), fs::Permissions::from_mode(mode)).unwrap()
    };
    setup.write("run", "1");
    setup.write("private/secret", "1");
    setup.write("locked", "1");
    setup.write("folder/inside", "1");
    symlink("first", setup.path("link")).unwrap();
    symlink("gone", setup.path("deleted-link")).unwrap();
    set_mode("run", 0o755);
    set_mode("private", 0o700);
    let first = setup.save();
    set_mode("run", 0o640);
    setup.remove("private/secret");
    setup.write("locked", "2");
    set_mode("locked", 0o440);
    setup.remove("link");
    symlink("second", setup.path("link")).unwrap();
    setup.remove("deleted-link");
    // Writing through this would change a file outside the project.
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("inside"), "outside").unwrap();
    fs::remove_dir_all(setup.path("folder")).unwrap();
    symlink(outside.path(), setup.path("folder")).unwrap();

    let history = setup.history();
    let plan = history.plan_return(&first).unwrap();
    assert_eq!(blocked(&plan), [("folder/inside", Blocked::Replaced)]);
    assert_eq!(steps(&plan)[4], ("private/secret", Change::Deleted));
    assert_eq!(steps(&plan)[5], ("run", Change::Permissions));
    assert!(all_done(&history.restore(&plan).unwrap()));
    assert_eq!(mode("run"), 0o750);
    assert_eq!(mode("private/secret"), 0o600);
    assert_eq!((setup.read("locked"), mode("locked")), ("1".into(), 0o440));
    assert_eq!(
        fs::read_link(setup.path("link")).unwrap(),
        Path::new("first")
    );
    assert!(fs::read_link(setup.path("deleted-link")).is_ok());
    let untouched = fs::read_to_string(outside.path().join("inside")).unwrap();
    assert_eq!(untouched, "outside");
}

#[test]
fn nothing_is_touched_if_something_changed_meanwhile() {
    let setup = Setup::new();
    setup.write("a", "1");
    setup.write("b", "1");
    let first = setup.save();
    setup.write("a", "2");
    setup.write("b", "2");
    let history = setup.history();
    let plan = history.plan_return(&first).unwrap();
    setup.write("b", "33");
    match history.restore(&plan) {
        Err(HistoryError::Changed(paths)) => assert_eq!(paths, [RelPath("b".into())]),
        other => panic!("{other:?}"),
    }
    assert_eq!(setup.read("a"), "2");
    assert_eq!(history.versions().unwrap().len(), 1);

    // The limit was lowered after the list was made.
    setup.write("b", vec![b'x'; 500]);
    let plan = history.plan_return(&first).unwrap();
    let result = setup.limited(100).restore(&plan);
    assert!(matches!(result, Err(HistoryError::CannotSave(paths)) if paths.len() == 1));
    assert_eq!(setup.read("a"), "2");
}

#[test]
fn an_interrupted_restore_can_be_settled() {
    for recovery in [Recovery::Finish, Recovery::Undo] {
        let setup = Setup::new();
        setup.write("a", "1");
        setup.write("b", "1");
        let first = setup.save();
        setup.write("a", "2");
        setup.write("b", "2");
        setup.write("c", "2");
        setup.save();
        let mut history = setup.history();
        let plan = history.plan_return(&first).unwrap();
        history.crash_at = Some("first step");
        assert!(history.restore(&plan).is_err());
        assert_eq!((setup.read("a"), setup.read("b")), ("1".into(), "2".into()));

        let history = setup.history();
        assert!(history.has_pending_restore());
        let other = history.plan_return(&first).unwrap();
        let result = history.restore(&other);
        assert!(matches!(result, Err(HistoryError::RestorePending)));
        // What it needs is not removed.
        history.remove(store::Keep::Latest, &[]).unwrap();
        assert_eq!(history.versions().unwrap().last().unwrap().id, first);

        let plan = history.plan_recovery(recovery).unwrap();
        assert!(plan.only(&[0]).is_none());
        assert!(all_done(&history.restore(&plan).unwrap()));
        assert!(!history.has_pending_restore());
        let expected = if recovery == Recovery::Finish {
            "1"
        } else {
            "2"
        };
        assert_eq!(setup.read("a"), expected);
        assert_eq!(setup.read("b"), expected);
        assert_eq!(setup.path("c").exists(), recovery == Recovery::Undo);
    }
}

#[test]
fn can_be_left_as_it_is_or_deleted() {
    let setup = Setup::new();
    setup.write("a", "1");
    setup.save();
    let history = setup.history();
    for settle in [History::dismiss_pending_restore, History::delete] {
        fs::write(history.journal_file(), "?").unwrap();
        assert!(history.has_pending_restore());
        // Unknown what it needs.
        assert!(history.remove(store::Keep::Latest, &[]).is_err());
        settle(&history).unwrap();
        assert!(!history.has_pending_restore());
    }
}

#[test]
fn without_a_trash_added_files_stay() {
    let setup = Setup::new();
    setup.write("a", "1");
    let first = setup.save();
    setup.write("added", "1");
    let mut history = setup.history();
    history.trash = Box::new(|_| None);
    let plan = history.plan_return(&first).unwrap();
    let report = history.restore(&plan).unwrap();
    assert_eq!(report.outcomes[0].1, Outcome::LeftInPlace);
    assert!(setup.path("added").exists());
}

#[test]
fn projects_that_started_using_git_are_only_looked_at() {
    let setup = Setup::new();
    setup.write("a", "1");
    let first = setup.save();
    setup.write("a", "2");
    setup.write(".git/HEAD", "ref: refs/heads/main\n");
    let history = setup.history();
    let plan = history.plan_return(&first).unwrap();
    assert_eq!(steps(&plan), [("a", Change::Edited)]);
    assert!(matches!(history.restore(&plan), Err(HistoryError::UsesGit)));
    assert_eq!(setup.read("a"), "2");
}

#[test]
fn opens_read_only_copies() {
    let setup = Setup::new();
    setup.write("docs/Report.docx", "old");
    let first = setup.save();
    let history = setup.history();
    let path = RelPath("docs/Report.docx".into());
    assert!(history.is_current(&first, &path).unwrap());
    setup.write("docs/Report.docx", "new");
    assert!(!history.is_current(&first, &path).unwrap());
    for _ in 0..2 {
        let copy = history
            .copy_for_opening(&first, &path, "2027-01-02 10.00")
            .unwrap();
        assert!(copy.ends_with("Report (2027-01-02 10.00).docx"));
        assert_eq!(fs::read(&copy).unwrap(), b"old");
        assert!(fs::metadata(&copy).unwrap().permissions().readonly());
    }
    assert_eq!(setup.read("docs/Report.docx"), "new");
    history.delete().unwrap();
    assert!(!history.opened_dir().exists());
}

/// Random edits, then back to a random version: the result must be identical.
#[test]
fn returning_gives_the_exact_state() {
    let setup = Setup::new();
    let mut seed = 11_u64;
    let mut next = |below: usize| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as usize % below
    };
    let history = setup.history();
    let mut ids = Vec::new();
    for _ in 0..40 {
        for _ in 0..3 {
            let path = format!("d{}/f{}", next(3), next(4));
            if next(3) == 0 {
                let _ = fs::remove_file(setup.path(&path));
            } else {
                setup.write(&path, next(5).to_string());
            }
        }
        ids.push(history.save(Reason::Manual, "").unwrap().version.id);
        let id = &ids[next(ids.len())];
        let plan = history.plan_return(id).unwrap();
        assert!(plan.blocked.is_empty());
        assert!(all_done(&history.restore(&plan).unwrap()));
        let now = history.save(Reason::Manual, "").unwrap().version.id;
        assert_eq!(history.files(&now).unwrap(), history.files(id).unwrap());
    }
}
