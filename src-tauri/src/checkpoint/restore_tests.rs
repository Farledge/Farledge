use super::*;
use crate::checkpoint::{Limits, ProjectSettings};
use std::collections::BTreeMap;
use tempfile::TempDir;

struct Setup {
    project: TempDir,
    data: TempDir,
    trash: TempDir,
}

impl Setup {
    fn new() -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
            trash: tempfile::tempdir().unwrap(),
        }
    }

    fn service(&self) -> CheckpointService {
        self.service_with(Limits::default())
    }

    fn service_with(&self, limits: Limits) -> CheckpointService {
        let limits = Limits {
            reserve: 0,
            ..limits
        };
        let mut service =
            CheckpointService::open(self.data.path(), self.project.path(), limits).unwrap();
        let trash = self.trash.path().to_path_buf();
        service.trash = Box::new(move |path| {
            let name = path.file_name().unwrap();
            Some(fs::rename(path, trash.join(name)).map_err(|err| err.to_string()))
        });
        service
    }

    fn path(&self, path: &str) -> PathBuf {
        self.project.path().join(path)
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn read(&self, path: &str) -> String {
        fs::read_to_string(self.path(path)).unwrap_or_else(|err| format!("<{:?}>", err.kind()))
    }

    /// Every path with its contents, to compare whole projects.
    fn state(&self) -> BTreeMap<PathBuf, Vec<u8>> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
            for item in fs::read_dir(dir).unwrap() {
                let path = item.unwrap().path();
                let meta = fs::symlink_metadata(&path).unwrap();
                let contents = if meta.is_dir() {
                    walk(root, &path, out);
                    b"<dir>".to_vec()
                } else if meta.is_file() {
                    fs::read(&path).unwrap()
                } else {
                    format!("<{:?}>", fs::read_link(&path)).into_bytes()
                };
                out.insert(path.strip_prefix(root).unwrap().to_path_buf(), contents);
            }
        }
        let mut out = BTreeMap::new();
        walk(self.project.path(), self.project.path(), &mut out);
        out
    }
}

fn paths(list: &[&str]) -> Vec<RelPath> {
    list.iter().map(|path| RelPath(path.into())).collect()
}

fn outcome<'a>(report: &'a RestoreReport, path: &str) -> &'a Outcome {
    &report
        .outcomes
        .iter()
        .find(|(found, _)| found.0 == Path::new(path))
        .unwrap_or_else(|| panic!("{path} is not in the report"))
        .1
}

fn restore_all(service: &CheckpointService, id: &str) -> RestoreReport {
    let plan = service.plan_restore(id, None).unwrap();
    assert_eq!(plan.blocked, []);
    let report = service.restore(&plan, Unprotected::Refuse).unwrap();
    for (path, outcome) in &report.outcomes {
        assert_eq!(*outcome, Outcome::Done, "{path:?}");
    }
    report
}

/// A project, and what an agent might do to it.
fn example(setup: &Setup) {
    setup.write("same.txt", "same");
    setup.write("edited.txt", "before");
    setup.write("same-size.txt", "aaaa");
    setup.write("gone/deep/file.txt", "deleted");
    setup.write("empty", "");
    setup.write("node_modules/x.js", "old");
}

fn change_example(setup: &Setup) {
    setup.write("edited.txt", "after, and longer");
    setup.write("same-size.txt", "bbbb");
    fs::remove_dir_all(setup.path("gone")).unwrap();
    setup.write("empty", "not empty");
    setup.write("new.txt", "new");
    setup.write("new-dir/a/b.txt", "new too");
    setup.write("node_modules/x.js", "new");
}

#[test]
fn restores_everything_and_can_undo_it() {
    let setup = Setup::new();
    example(&setup);
    let service = setup.service();
    let original = setup.state();
    let checkpoint = service.create(&[]).unwrap();
    assert!(service
        .plan_restore(&checkpoint.id, None)
        .unwrap()
        .steps
        .is_empty());

    change_example(&setup);
    let changed = setup.state();
    let report = restore_all(&service, &checkpoint.id);

    let mut expected = original.clone();
    // Skipped folders are left alone.
    expected.insert("node_modules/x.js".into(), b"new".to_vec());
    assert_eq!(setup.state(), expected);
    assert!(setup.trash.path().join("new-dir/a/b.txt").exists());
    assert!(!service.has_pending_restore().unwrap());
    assert!(service
        .plan_restore(&checkpoint.id, None)
        .unwrap()
        .steps
        .is_empty());

    restore_all(&service, &report.undo);
    assert_eq!(setup.state(), changed);
}

#[test]
fn restores_only_what_was_chosen() {
    let setup = Setup::new();
    example(&setup);
    let service = setup.service();
    let id = service.create(&[]).unwrap().id;
    change_example(&setup);

    let only = paths(&["gone/deep/file.txt", "edited.txt"]);
    let plan = service.plan_restore(&id, Some(&only)).unwrap();
    service.restore(&plan, Unprotected::Refuse).unwrap();
    assert_eq!(setup.read("gone/deep/file.txt"), "deleted");
    assert_eq!(setup.read("edited.txt"), "before");
    assert_eq!(setup.read("same-size.txt"), "bbbb");
    assert_eq!(setup.read("new.txt"), "new");
}

#[test]
fn a_crash_at_any_step_can_be_finished_or_undone() {
    let steps = {
        let setup = Setup::new();
        example(&setup);
        let service = setup.service();
        let id = service.create(&[]).unwrap().id;
        change_example(&setup);
        service.plan_restore(&id, None).unwrap().steps.len()
    };
    assert!(steps >= 7);
    for crash_after in 0..steps {
        for recovery in [Recovery::Finish, Recovery::Undo] {
            let setup = Setup::new();
            example(&setup);
            let mut service = setup.service();
            let id = service.create(&[]).unwrap().id;
            let mut original = setup.state();
            original.insert("node_modules/x.js".into(), b"new".to_vec());
            change_example(&setup);
            let changed = setup.state();

            let plan = service.plan_restore(&id, None).unwrap();
            service.crash_after = Some(crash_after);
            assert!(service.restore(&plan, Unprotected::Refuse).is_err());
            // Started again.
            drop(service);
            let mut service = setup.service();
            assert!(service.has_pending_restore().unwrap());
            assert!(matches!(
                service.restore(&plan, Unprotected::Refuse),
                Err(CheckpointError::RestorePending)
            ));
            assert!(matches!(
                service.clear(),
                Err(CheckpointError::RestorePending)
            ));

            // Crash once more while recovering, then succeed.
            let plan = service.plan_recovery(recovery).unwrap();
            service.crash_after = Some(1);
            let _ = service.restore(&plan, Unprotected::Refuse);
            service.crash_after = None;
            if service.has_pending_restore().unwrap() {
                let plan = service.plan_recovery(recovery).unwrap();
                service.restore(&plan, Unprotected::Refuse).unwrap();
            }
            assert!(!service.has_pending_restore().unwrap());
            let expected = match recovery {
                Recovery::Finish => &original,
                Recovery::Undo => &changed,
            };
            assert_eq!(
                &setup.state(),
                expected,
                "{recovery:?} after step {crash_after}"
            );
        }
    }
}

#[test]
fn cancelling_a_restore_keeps_it_recoverable() {
    use crate::checkpoint::Control;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    // (phase, items, whether files may already have been restored)
    for (phase, items, started) in [
        (Phase::Scanning, 0, false),
        (Phase::Saving, 1, false),
        (Phase::Restoring, 1, true),
        (Phase::Restoring, 3, true),
    ] {
        let setup = Setup::new();
        example(&setup);
        let id = setup.service().create(&[]).unwrap().id;
        change_example(&setup);
        let changed = setup.state();
        let plan = setup.service().plan_restore(&id, None).unwrap();

        let cancelled = Arc::new(AtomicBool::new(false));
        let control = Control::new(cancelled.clone(), move |progress| {
            if progress.phase == phase && progress.items == items {
                cancelled.store(true, Ordering::Relaxed);
            }
        })
        .report_always();
        let service = setup.service().with_control(control);
        assert!(matches!(
            service.restore(&plan, Unprotected::Refuse),
            Err(CheckpointError::Cancelled)
        ));

        let service = setup.service();
        assert_eq!(service.has_pending_restore().unwrap(), started);
        if started {
            assert_ne!(setup.state(), changed);
            let plan = service.plan_recovery(Recovery::Undo).unwrap();
            service.restore(&plan, Unprotected::Refuse).unwrap();
        }
        assert_eq!(setup.state(), changed);
    }
}

#[test]
fn cancelling_after_the_last_step_changes_nothing() {
    use crate::checkpoint::Control;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let setup = Setup::new();
    setup.write("a", "before");
    let id = setup.service().create(&[]).unwrap().id;
    setup.write("a", "after");
    let plan = setup.service().plan_restore(&id, None).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let control = Control::new(cancelled.clone(), move |progress| {
        if progress.phase == Phase::Restoring {
            cancelled.store(true, Ordering::Relaxed);
        }
    });
    let service = setup.service().with_control(control);
    service.restore(&plan, Unprotected::Refuse).unwrap();
    assert_eq!(setup.read("a"), "before");
    assert!(!service.has_pending_restore().unwrap());
}

#[test]
fn checkpoints_needed_for_recovery_are_never_removed() {
    let setup = Setup::new();
    setup.write("a", [1; 100]);
    let mut service = setup.service_with(Limits {
        max_project: 250,
        max_age: std::time::Duration::ZERO,
        ..Limits::default()
    });
    let id = service.create(&[]).unwrap().id;
    setup.write("a", [2; 100]);
    let plan = service.plan_restore(&id, None).unwrap();
    service.crash_after = Some(0);
    assert!(service.restore(&plan, Unprotected::Refuse).is_err());
    service.crash_after = None;

    setup.write("a", [3; 100]);
    service.create(&[]).unwrap();
    service.cleanup(&[]).unwrap();
    service.plan_recovery(Recovery::Finish).unwrap();
    service.plan_recovery(Recovery::Undo).unwrap();

    // Also when it is unknown which ones are needed.
    fs::write(service.journal_path(), b"{").unwrap();
    service.cleanup(&[]).unwrap();
    service.load(&id).unwrap();
    service.dismiss_pending_restore().unwrap();
    service.cleanup(&[]).unwrap();
    assert!(matches!(service.load(&id), Err(CheckpointError::NotFound)));
}

#[test]
fn stops_when_something_changed_since_the_plan() {
    let setup = Setup::new();
    example(&setup);
    let service = setup.service();
    let id = service.create(&[]).unwrap().id;
    change_example(&setup);
    let plan = service.plan_restore(&id, None).unwrap();
    setup.write("edited.txt", "typed just now");
    setup.write("gone/deep/file.txt", "recreated");
    let before = setup.state();
    match service.restore(&plan, Unprotected::Refuse) {
        Err(CheckpointError::ChangedSincePlan(changed)) => {
            assert!(changed.contains(&RelPath("edited.txt".into())));
            assert!(changed.contains(&RelPath("gone/deep/file.txt".into())));
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(setup.state(), before);
    assert!(!service.has_pending_restore().unwrap());
}

#[test]
fn a_change_during_the_restore_is_not_overwritten() {
    let setup = Setup::new();
    setup.write("b.txt", "before");
    let mut service = setup.service();
    let id = service.create(&[]).unwrap().id;
    setup.write("b.txt", "after");
    setup.write("a-new", "x");
    let mut plan = service.plan_restore(&id, None).unwrap();
    plan.steps.reverse(); // The trash step first, which edits the other file.
    let victim = setup.path("b.txt");
    service.trash = Box::new(move |_| {
        fs::write(&victim, "typed just now").unwrap();
        Some(Ok(()))
    });
    let report = service.restore(&plan, Unprotected::Refuse).unwrap();
    assert_eq!(*outcome(&report, "b.txt"), Outcome::Changed);
    assert_eq!(setup.read("b.txt"), "typed just now");
}

#[test]
fn refuses_to_lose_versions_it_could_not_save() {
    let setup = Setup::new();
    setup.write("a", "small");
    setup.write("b", "other");
    let service = setup.service_with(Limits {
        max_file: 10,
        ..Limits::default()
    });
    let id = service.create(&[]).unwrap().id;
    setup.write("a", "now over the limit");
    setup.write("b", "OTHER");
    let plan = service.plan_restore(&id, None).unwrap();
    match service.restore(&plan, Unprotected::Refuse) {
        Err(CheckpointError::CannotUndo(list)) => assert_eq!(list, paths(&["a"])),
        other => panic!("{other:?}"),
    }
    assert_eq!(setup.read("a"), "now over the limit");
    assert_eq!(setup.read("b"), "OTHER");
    // Refused before anything happened, so no checkpoint is left behind.
    assert_eq!(service.list().unwrap().0.len(), 1);
    // Agreeing to lose one file does not cover another.
    match service.restore(&plan, Unprotected::Overwrite(&paths(&["b"]))) {
        Err(CheckpointError::CannotUndo(list)) => assert_eq!(list, paths(&["a"])),
        other => panic!("{other:?}"),
    }
    service
        .restore(&plan, Unprotected::Overwrite(&paths(&["a"])))
        .unwrap();
    assert_eq!(setup.read("a"), "small");
}

#[test]
fn restores_only_the_chosen_steps() {
    let setup = Setup::new();
    setup.write("docs/deep/a", "a");
    setup.write("docs/deep/b", "b");
    setup.write("other", "before");
    let service = setup.service();
    let id = service.create(&[]).unwrap().id;
    fs::remove_dir_all(setup.path("docs")).unwrap();
    setup.write("other", "after");
    setup.write("added", "new");

    let plan = service.plan_restore(&id, None).unwrap();
    let step = |path: &str| {
        plan.steps
            .iter()
            .position(|step| step.path.0 == Path::new(path))
            .unwrap()
    };
    let change = |path: &str| plan.steps[step(path)].change();
    assert_eq!(change("docs/deep/a"), Change::Deleted);
    assert_eq!(change("other"), Change::Edited);
    assert_eq!(change("added"), Change::Added);
    assert!(plan.steps[step("docs")].is_directory());

    // The folders it needs come along, its neighbours do not.
    let one = plan.only(&[step("docs/deep/a")]).unwrap();
    let report = service.restore(&one, Unprotected::Refuse).unwrap();
    assert_eq!(setup.read("docs/deep/a"), "a");
    assert!(!setup.path("docs/deep/b").exists());
    assert_eq!(setup.read("other"), "after");
    assert!(setup.path("added").exists());
    let undo = service.load(&report.undo).unwrap();
    assert_eq!(undo.origin, Origin::BeforeRestore);
    assert_eq!(service.load(&id).unwrap().origin, Origin::Manual);

    // Choosing a folder includes everything in it.
    let plan = service.plan_restore(&report.undo, None).unwrap();
    assert!(plan.only(&[]).is_none());
    assert!(plan.only(&[99]).is_none());
    fs::remove_dir_all(setup.path("docs")).unwrap();
    let plan = service.plan_restore(&id, None).unwrap();
    let docs = plan
        .steps
        .iter()
        .position(|step| step.path.0 == Path::new("docs"))
        .unwrap();
    service
        .restore(&plan.only(&[docs]).unwrap(), Unprotected::Refuse)
        .unwrap();
    assert_eq!(setup.read("docs/deep/b"), "b");
}

#[test]
fn a_folder_skipped_later_is_not_treated_as_deleted() {
    let setup = Setup::new();
    setup.write("videos/a", "a");
    setup.write("videos/b", "b");
    let mut service = setup.service();
    let before = service.create(&[]).unwrap().id;
    let videos = service.folder_inside(&setup.path("videos")).unwrap();
    service
        .save_settings(ProjectSettings {
            skip: vec![videos],
            ..ProjectSettings::default()
        })
        .unwrap();
    assert!(service
        .plan_restore(&before, None)
        .unwrap()
        .steps
        .is_empty());
    let after = service.create(&[]).unwrap().id;

    // Its old versions stay usable, but the current one is not saved any more.
    setup.write("videos/a", "changed");
    let plan = service.plan_restore(&before, None).unwrap();
    assert_eq!(plan.steps.len(), 1);
    assert!(matches!(
        service.restore(&plan, Unprotected::Refuse),
        Err(CheckpointError::CannotUndo(_))
    ));

    // Saving it again later does not make its files look added.
    service.save_settings(ProjectSettings::default()).unwrap();
    assert!(service.plan_restore(&after, None).unwrap().steps.is_empty());
}

#[test]
fn lists_what_cannot_be_restored() {
    let setup = Setup::new();
    setup.write("large", "larger than ten bytes");
    setup.write("large-deleted", "larger than ten bytes");
    setup.write("large-same", "larger than ten bytes");
    setup.write("file", "file");
    setup.write("dir/inner", "inner");
    let service = setup.service_with(Limits {
        max_file: 10,
        ..Limits::default()
    });
    let id = service.create(&[]).unwrap().id;
    setup.write("large", "changed but still larger");
    fs::remove_file(setup.path("large-deleted")).unwrap();
    fs::remove_file(setup.path("file")).unwrap();
    setup.write("file/now-a-dir", "x");
    fs::remove_dir_all(setup.path("dir")).unwrap();
    setup.write("dir", "now a file");

    let mut plan = service.plan_restore(&id, None).unwrap();
    plan.blocked.sort_by(|a, b| a.0.cmp(&b.0));
    let too_large = Blocked::NotProtected(NotProtected::TooLarge);
    assert_eq!(
        plan.blocked,
        [
            (RelPath("dir".into()), Blocked::Replaced),
            (RelPath("dir/inner".into()), Blocked::Replaced),
            (RelPath("file".into()), Blocked::Replaced),
            (RelPath("large".into()), too_large),
            (RelPath("large-deleted".into()), too_large),
        ]
    );
}

#[test]
fn damaged_versions_never_reach_the_project() {
    let setup = Setup::new();
    setup.write("a", "right");
    let service = setup.service();
    let manifest = service.create(&[]).unwrap();
    let (_, _, saved) = manifest.saved_files().next().unwrap();
    let blob = service
        .dir
        .join("blobs/copy-v1")
        .join(&saved.blob[..2])
        .join(&saved.blob);
    setup.write("a", "current");
    fs::write(blob, "wrong").unwrap();
    let plan = service.plan_restore(&manifest.id, None).unwrap();
    let report = service.restore(&plan, Unprotected::Refuse).unwrap();
    assert!(matches!(outcome(&report, "a"), Outcome::Failed(_)));
    assert_eq!(setup.read("a"), "current");
    assert_eq!(setup.state().len(), 1);
}

#[test]
fn without_a_trash_added_files_stay() {
    let setup = Setup::new();
    setup.write("a", "a");
    let mut service = setup.service();
    service.trash = Box::new(|_| None);
    let id = service.create(&[]).unwrap().id;
    setup.write("new", "new");
    let plan = service.plan_restore(&id, None).unwrap();
    let report = service.restore(&plan, Unprotected::Refuse).unwrap();
    assert_eq!(*outcome(&report, "new"), Outcome::LeftInPlace);
    assert_eq!(setup.read("new"), "new");
}

/// Needs a temporary folder that ignores case, as on macOS and Windows.
#[test]
fn a_case_only_rename_does_not_trash_the_original() {
    let setup = Setup::new();
    setup.write("docs/a.txt", "contents");
    if !setup.path("DOCS/A.TXT").exists() {
        eprintln!("SKIPPED: this filesystem distinguishes case");
        return;
    }
    let service = setup.service();
    let id = service.create(&[]).unwrap().id;
    // In two steps, because some filesystems ignore a rename that only changes case.
    for (from, to) in [("docs/a.txt", "docs/A.txt"), ("docs", "Docs")] {
        fs::rename(setup.path(from), setup.path("other")).unwrap();
        fs::rename(setup.path("other"), setup.path(to)).unwrap();
    }
    setup.write("Docs/new.txt", "new");
    let plan = service.plan_restore(&id, None).unwrap();
    let steps: Vec<_> = plan
        .steps
        .iter()
        .map(|step| (step.path.0.to_str().unwrap(), &step.action))
        .collect();
    assert_eq!(steps, [("Docs/new.txt", &Action::MoveToTrash)]);
    service.restore(&plan, Unprotected::Refuse).unwrap();
    assert_eq!(setup.read("docs/a.txt"), "contents");
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    fn chmod(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn never_writes_through_a_folder_that_became_a_link() {
        let setup = Setup::new();
        let outside = tempfile::tempdir().unwrap();
        setup.write("docs/a.txt", "before");
        let service = setup.service();
        let id = service.create(&[]).unwrap().id;

        setup.write("docs/a.txt", "after");
        let plan = service.plan_restore(&id, None).unwrap();
        fs::remove_dir_all(setup.path("docs")).unwrap();
        fs::write(outside.path().join("a.txt"), "outside").unwrap();
        symlink(outside.path(), setup.path("docs")).unwrap();
        assert!(matches!(
            service.restore(&plan, Unprotected::Overwrite(&paths(&["docs/a.txt"]))),
            Err(CheckpointError::ChangedSincePlan(_))
        ));
        let plan = service.plan_restore(&id, None).unwrap();
        assert!(plan.steps.is_empty());
        assert!(plan
            .blocked
            .contains(&(RelPath("docs/a.txt".into()), Blocked::Replaced)));
        assert_eq!(
            fs::read_to_string(outside.path().join("a.txt")).unwrap(),
            "outside"
        );
    }

    #[test]
    fn restores_permissions_links_and_read_only_items() {
        let setup = Setup::new();
        setup.write("run.sh", "run");
        setup.write("locked.txt", "locked");
        setup.write("locked-dir/inner", "inner");
        setup.write("becomes-link", "file");
        symlink("run.sh", setup.path("link")).unwrap();
        symlink("run.sh", setup.path("gone-link")).unwrap();
        chmod(&setup.path("run.sh"), 0o755);
        chmod(&setup.path("locked.txt"), 0o444);
        chmod(&setup.path("locked-dir"), 0o555);
        let service = setup.service();
        let id = service.create(&[]).unwrap().id;

        chmod(&setup.path("run.sh"), 0o600);
        chmod(&setup.path("locked.txt"), 0o644);
        setup.write("locked.txt", "changed");
        chmod(&setup.path("locked.txt"), 0o444);
        chmod(&setup.path("locked-dir"), 0o755);
        fs::remove_dir_all(setup.path("locked-dir")).unwrap();
        for link in ["link", "gone-link", "becomes-link"] {
            fs::remove_file(setup.path(link)).unwrap();
        }
        symlink("elsewhere", setup.path("link")).unwrap();
        symlink("run.sh", setup.path("becomes-link")).unwrap();
        let changed = setup.state();

        let report = restore_all(&service, &id);
        assert_eq!(mode(&setup.path("run.sh")), 0o755);
        assert_eq!(setup.read("locked.txt"), "locked");
        assert_eq!(mode(&setup.path("locked.txt")), 0o444);
        assert_eq!(setup.read("locked-dir/inner"), "inner");
        assert_eq!(mode(&setup.path("locked-dir")), 0o555);
        assert_eq!(
            fs::read_link(setup.path("link")).unwrap(),
            Path::new("run.sh")
        );
        assert_eq!(
            fs::read_link(setup.path("gone-link")).unwrap(),
            Path::new("run.sh")
        );
        assert!(fs::symlink_metadata(setup.path("becomes-link"))
            .unwrap()
            .is_file());
        // The file the link pointed to was not written through.
        assert_eq!(setup.read("run.sh"), "run");

        restore_all(&service, &report.undo);
        assert_eq!(setup.state(), changed);
        assert_eq!(mode(&setup.path("run.sh")), 0o600);
    }

    #[test]
    fn hard_links_stay_linked() {
        let setup = Setup::new();
        setup.write("a", "before");
        fs::hard_link(setup.path("a"), setup.path("b")).unwrap();
        let service = setup.service();
        let id = service.create(&[]).unwrap().id;
        setup.write("a", "after!");
        restore_all(&service, &id);
        assert_eq!(setup.read("a"), "before");
        assert_eq!(setup.read("b"), "before");
        assert_eq!(fs::metadata(setup.path("a")).unwrap().nlink(), 2);
    }
}
