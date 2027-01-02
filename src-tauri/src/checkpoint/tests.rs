use super::*;
use crate::checkpoint::manifest::SkipReason;
use crate::checkpoint::Settings;
use std::fs::File;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

struct Setup {
    project: TempDir,
    data: TempDir,
}

fn limits() -> Limits {
    Limits {
        // Tests must not depend on how full the disk is.
        reserve: 0,
        ..Limits::default()
    }
}

impl Setup {
    fn new() -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
        }
    }

    fn service(&self, limits: Limits) -> CheckpointService {
        CheckpointService::open(self.data.path(), self.project.path(), limits).unwrap()
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        let path = self.project.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn blob_count(&self, service: &CheckpointService) -> usize {
        let dir = service.dir.join("blobs").join(CopyStore::ID);
        let mut count = 0;
        for item in fs::read_dir(dir).unwrap() {
            let item = item.unwrap();
            count += if item.file_type().unwrap().is_dir() {
                fs::read_dir(item.path()).unwrap().count()
            } else {
                1
            };
        }
        count
    }
}

fn reason(manifest: &Manifest, path: &str) -> Option<NotProtected> {
    manifest
        .not_protected()
        .find(|(found, _)| found.0 == Path::new(path))
        .map(|(_, reason)| reason)
}

fn has(manifest: &Manifest, path: &str) -> bool {
    manifest
        .entries
        .iter()
        .any(|entry| entry.path.0 == Path::new(path))
}

fn read_saved(service: &CheckpointService, manifest: &Manifest, path: &str) -> Result<Vec<u8>> {
    let out = tempfile::tempdir().unwrap();
    let temp = out.path().join("out");
    let (_, stamp, saved) = manifest
        .saved_files()
        .find(|(entry, _, _)| entry.path.0 == Path::new(path))
        .unwrap_or_else(|| panic!("{path} is not saved"));
    let result = service.extract(stamp, saved, &temp);
    assert_eq!(result.is_ok(), temp.exists());
    result.map(|()| fs::read(&temp).unwrap())
}

/// Pretend a checkpoint is older than every file, so stamps can be trusted.
fn rewrite_start(service: &CheckpointService, id: &str, started_ns: i64) {
    let mut manifest = service.load(id).unwrap();
    manifest.started_ns = started_ns;
    service.write_manifest(&manifest).unwrap();
}

#[test]
fn saves_and_returns_exact_contents() {
    let setup = Setup::new();
    let large: Vec<u8> = (0..1_000_003u32).map(|n| (n * 31 % 251) as u8).collect();
    setup.write("empty", b"");
    setup.write("notes/a b ü.md", "one\r\ntwo\n");
    setup.write("large.bin", &large);
    let sparse = File::create(setup.project.path().join("sparse")).unwrap();
    sparse.set_len(3_000_000).unwrap();

    let service = setup.service(limits());
    let id = service.create(&[]).unwrap().id;
    let manifest = service.load(&id).unwrap();

    assert_eq!(manifest.not_protected().count(), 0);
    assert_eq!(read_saved(&service, &manifest, "empty").unwrap(), b"");
    assert_eq!(read_saved(&service, &manifest, "large.bin").unwrap(), large);
    assert_eq!(
        read_saved(&service, &manifest, "notes/a b ü.md").unwrap(),
        "one\r\ntwo\n".as_bytes()
    );
    assert_eq!(
        read_saved(&service, &manifest, "sparse").unwrap(),
        vec![0; 3_000_000]
    );
}

#[test]
fn keeps_old_versions_and_shares_identical_contents() {
    let setup = Setup::new();
    setup.write("a.txt", "same");
    setup.write("b.txt", "same");
    let service = setup.service(limits());
    let first = service.create(&[]).unwrap();
    assert_eq!(setup.blob_count(&service), 1);

    // Same length, straight after the checkpoint.
    setup.write("a.txt", "SAME");
    fs::remove_file(setup.project.path().join("b.txt")).unwrap();
    let second = service.create(&[]).unwrap();

    assert!(second.id > first.id);
    assert!(!has(&second, "b.txt"));
    assert_eq!(read_saved(&service, &first, "a.txt").unwrap(), b"same");
    assert_eq!(read_saved(&service, &first, "b.txt").unwrap(), b"same");
    assert_eq!(read_saved(&service, &second, "a.txt").unwrap(), b"SAME");
}

/// Counts how often files are really read.
struct Counting(CopyStore, Arc<AtomicU64>);

impl SnapshotStore for Counting {
    fn id(&self) -> &'static str {
        self.0.id()
    }
    fn is_full_copy(&self) -> bool {
        true
    }
    fn save(
        &self,
        source: &File,
        size: u64,
    ) -> std::result::Result<super::super::Saved, SaveError> {
        self.1.fetch_add(1, Ordering::Relaxed);
        self.0.save(source, size)
    }
    fn contains(&self, blob: &str, size: u64) -> bool {
        self.0.contains(blob, size)
    }
    fn open(&self, blob: &str) -> io::Result<Box<dyn Read>> {
        self.0.open(blob)
    }
    fn restore_to(&self, blob: &str, temp: &Path) -> io::Result<()> {
        self.0.restore_to(blob, temp)
    }
    fn sweep(&self, keep: &HashSet<String>) -> io::Result<()> {
        self.0.sweep(keep)
    }
}

#[test]
fn rereads_only_files_that_may_have_changed() {
    let setup = Setup::new();
    setup.write("a.txt", "a");
    setup.write("b.txt", "b");
    let mut service = setup.service(limits());
    let reads = Arc::new(AtomicU64::new(0));
    let copies = CopyStore::new(service.dir.join("blobs").join(CopyStore::ID)).unwrap();
    service.stores = vec![Box::new(Counting(copies, reads.clone()))];
    let take = || reads.swap(0, Ordering::Relaxed);

    let first = service.create(&[]).unwrap();
    assert_eq!(take(), 2);
    // Touched too recently for their timestamps to prove anything.
    let second = service.create(&[]).unwrap();
    assert_eq!(take(), 2);

    let later = now_ns() + 10_000_000_000;
    rewrite_start(&service, &second.id, later);
    service.create(&[]).unwrap();
    assert_eq!(take(), 0);

    let newest = service.list().unwrap().0.pop().unwrap();
    rewrite_start(&service, &newest.id, later);
    setup.write("b.txt", "changed");
    let changed = service.create(&[]).unwrap();
    assert_eq!(take(), 1);
    assert_eq!(read_saved(&service, &changed, "b.txt").unwrap(), b"changed");

    // A truncated blob is saved again instead of being reused.
    rewrite_start(&service, &changed.id, later);
    let (_, _, saved) = first
        .saved_files()
        .find(|(entry, _, _)| entry.path.0 == Path::new("a.txt"))
        .unwrap();
    let blob = service
        .dir
        .join("blobs/copy-v1")
        .join(&saved.blob[..2])
        .join(&saved.blob);
    fs::write(blob, b"").unwrap();
    let repaired = service.create(&[]).unwrap();
    assert_eq!(take(), 1);
    assert_eq!(read_saved(&service, &repaired, "a.txt").unwrap(), b"a");
}

#[test]
fn damaged_blobs_are_detected() {
    let setup = Setup::new();
    setup.write("a.txt", "right");
    let service = setup.service(limits());
    let manifest = service.create(&[]).unwrap();
    let (_, _, saved) = manifest.saved_files().next().unwrap();
    let blob = service
        .dir
        .join("blobs/copy-v1")
        .join(&saved.blob[..2])
        .join(&saved.blob);
    fs::write(&blob, b"wrong").unwrap();
    assert!(matches!(
        read_saved(&service, &manifest, "a.txt"),
        Err(CheckpointError::Damaged(_))
    ));
    fs::remove_file(&blob).unwrap();
    assert!(read_saved(&service, &manifest, "a.txt").is_err());
}

#[test]
fn skips_only_folders_that_are_certainly_regenerated() {
    let setup = Setup::new();
    for path in [
        ".git/HEAD",
        "web/node_modules/x/index.js",
        "env/pyvenv.cfg",
        "py/__pycache__/a.pyc",
        "rust/target/debug/app",
        "target/plan.md",
        "dist/letter.txt",
        "coverage/map.csv",
        ".farledge-1-1.tmp",
    ] {
        setup.write(path, "x");
    }
    setup.write(
        "rust/target/CACHEDIR.TAG",
        "Signature: 8a477f597d28d172789f06886806bc55\n# comment",
    );
    setup.write("fake/CACHEDIR.TAG", "something else");
    setup.write("fake/work.txt", "x");

    let manifest = setup.service(limits()).create(&[]).unwrap();
    let skipped: Vec<_> = manifest
        .skipped
        .iter()
        .map(|item| {
            (
                item.path.0.to_str().unwrap().replace('\\', "/"),
                item.reason,
            )
        })
        .collect();
    assert_eq!(
        skipped,
        [
            (".git".to_string(), SkipReason::VersionControl),
            ("env".to_string(), SkipReason::Dependencies),
            ("py/__pycache__".to_string(), SkipReason::Cache),
            ("rust/target".to_string(), SkipReason::Cache),
            ("web/node_modules".to_string(), SkipReason::Dependencies),
        ]
    );
    for path in [
        "target/plan.md",
        "dist/letter.txt",
        "coverage/map.csv",
        "fake/work.txt",
    ] {
        assert!(has(&manifest, path), "{path} must be saved");
    }
    assert!(!has(&manifest, ".farledge-1-1.tmp"));
}

#[test]
fn does_not_save_its_own_data() {
    let home = tempfile::tempdir().unwrap();
    fs::write(home.path().join("a.txt"), "a").unwrap();
    let service = CheckpointService::open(&home.path().join("app"), home.path(), limits()).unwrap();
    service.create(&[]).unwrap();
    let manifest = service.create(&[]).unwrap();
    assert_eq!(manifest.saved_files().count(), 1);
    assert_eq!(manifest.skipped[0].reason, SkipReason::Checkpoints);
}

#[test]
fn large_files_are_reported_and_small_ones_saved_first() {
    let setup = Setup::new();
    setup.write("a-too-large", [1; 101]);
    setup.write("b-medium", [2; 90]);
    setup.write("c-small", [3; 20]);
    let service = setup.service(Limits {
        max_file: 100,
        max_project: 100,
        ..limits()
    });
    let manifest = service.create(&[]).unwrap();
    assert_eq!(
        reason(&manifest, "a-too-large"),
        Some(NotProtected::TooLarge)
    );
    assert_eq!(
        reason(&manifest, "b-medium"),
        Some(NotProtected::ProjectLimit)
    );
    assert_eq!(reason(&manifest, "c-small"), None);
}

#[test]
fn full_disk_is_reported_per_file() {
    let setup = Setup::new();
    setup.write("a", "a");
    let mut service = setup.service(limits());
    struct Full;
    impl SnapshotStore for Full {
        fn id(&self) -> &'static str {
            "full"
        }
        fn is_full_copy(&self) -> bool {
            true
        }
        fn save(&self, _: &File, _: u64) -> std::result::Result<super::super::Saved, SaveError> {
            let code = if cfg!(windows) { 112 } else { 28 };
            Err(SaveError::Store(io::Error::from_raw_os_error(code)))
        }
        fn contains(&self, _: &str, _: u64) -> bool {
            false
        }
        fn open(&self, _: &str) -> io::Result<Box<dyn Read>> {
            unreachable!()
        }
        fn restore_to(&self, _: &str, _: &Path) -> io::Result<()> {
            unreachable!()
        }
        fn sweep(&self, _: &HashSet<String>) -> io::Result<()> {
            Ok(())
        }
    }
    service.stores.insert(0, Box::new(Full));
    // The next method still gets its turn.
    assert_eq!(service.create(&[]).unwrap().saved_files().count(), 1);

    service.stores.truncate(1);
    setup.write("a", "b");
    let manifest = service.create(&[]).unwrap();
    assert_eq!(reason(&manifest, "a"), Some(NotProtected::NoSpace));
}

#[test]
fn oldest_checkpoints_make_room_unless_kept() {
    let setup = Setup::new();
    let service = setup.service(Limits {
        max_project: 250,
        ..limits()
    });
    let mut ids = Vec::new();
    for n in 0..3u8 {
        setup.write("a", [n; 100]);
        ids.push(service.create(&[]).unwrap().id);
    }
    let (left, _) = service.list().unwrap();
    assert_eq!(
        left.iter().map(|m| &m.id).collect::<Vec<_>>(),
        [&ids[1], &ids[2]]
    );
    assert_eq!(setup.blob_count(&service), 2);
    assert_eq!(read_saved(&service, &left[0], "a").unwrap(), [1; 100]);

    setup.write("a", [9; 100]);
    let blocked = service.create(&ids[1..]).unwrap();
    assert_eq!(reason(&blocked, "a"), Some(NotProtected::ProjectLimit));
    assert!(service.load(&ids[1]).is_ok() && service.load(&ids[2]).is_ok());
}

#[test]
fn a_file_that_can_never_fit_does_not_cost_history() {
    let setup = Setup::new();
    let service = setup.service(Limits {
        max_project: 150,
        ..limits()
    });
    setup.write("a", [1; 100]);
    let first = service.create(&[]).unwrap();
    setup.write("b", [2; 200]);
    let second = service.create(&[]).unwrap();
    assert_eq!(reason(&second, "b"), Some(NotProtected::ProjectLimit));
    assert!(service.load(&first.id).is_ok());
}

#[test]
fn cleanup_removes_expired_checkpoints_and_unused_blobs() {
    let setup = Setup::new();
    let service = setup.service(limits());
    setup.write("a", "one");
    setup.write("shared", "shared");
    let old = service.create(&[]).unwrap();
    setup.write("a", "two");
    let new = service.create(&[]).unwrap();
    rewrite_start(&service, &old.id, 0);

    let kept = service.cleanup(&[old.id.clone()]).unwrap();
    assert!(kept.removed.is_empty());
    assert_eq!(setup.blob_count(&service), 3);

    let report = service.cleanup(&[]).unwrap();
    assert_eq!(report.removed, [old.id.clone()]);
    assert!(matches!(
        service.load(&old.id),
        Err(CheckpointError::NotFound)
    ));
    assert_eq!(setup.blob_count(&service), 2);
    assert_eq!(read_saved(&service, &new, "shared").unwrap(), b"shared");

    service.clear().unwrap();
    assert!(service.list().unwrap().0.is_empty());
    assert_eq!(setup.blob_count(&service), 0);
}

#[test]
fn unreadable_manifests_stop_blob_removal() {
    let setup = Setup::new();
    setup.write("a", "one");
    let service = setup.service(limits());
    let first = service.create(&[]).unwrap();
    let path = service.manifest_path(&first.id).unwrap();
    let original = fs::read(&path).unwrap();
    fs::write(&path, b"{").unwrap();

    setup.write("a", "two");
    service.create(&[]).unwrap();
    assert_eq!(service.cleanup(&[]).unwrap().unreadable, [first.id.clone()]);

    fs::write(&path, original).unwrap();
    assert_eq!(read_saved(&service, &first, "a").unwrap(), b"one");
}

/// A control that records progress and cancels at the given report.
fn recording(cancel_at: Option<(Phase, u64)>) -> (Control, Arc<Mutex<Vec<Progress>>>) {
    let cancelled = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let control = Control::new(cancelled.clone(), {
        let seen = seen.clone();
        move |progress| {
            seen.lock().unwrap().push(progress);
            if cancel_at == Some((progress.phase, progress.items)) {
                cancelled.store(true, Ordering::Relaxed);
            }
        }
    });
    (control.report_always(), seen)
}

#[test]
fn reports_progress_while_saving() {
    let setup = Setup::new();
    setup.write("a", [1; 10]);
    setup.write("dir/b", [2; 20]);
    let (control, seen) = recording(None);
    setup
        .service(limits())
        .with_control(control)
        .create(&[])
        .unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].phase, Phase::Scanning);
    let saving: Vec<_> = seen
        .iter()
        .filter(|progress| progress.phase == Phase::Saving)
        .map(|progress| {
            (
                progress.items,
                progress.total_items,
                progress.bytes,
                progress.total_bytes,
            )
        })
        .collect();
    assert_eq!(
        saving,
        [
            (0, Some(2), 0, 30),
            (1, Some(2), 10, 30),
            (2, Some(2), 30, 30)
        ]
    );
}

#[test]
fn progress_is_limited_but_always_complete() {
    let setup = Setup::new();
    for n in 0..200 {
        setup.write(&format!("f{n}"), [n as u8]);
    }
    let seen = Arc::new(Mutex::new(Vec::new()));
    let control = Control::new(Arc::default(), {
        let seen = seen.clone();
        move |progress: Progress| seen.lock().unwrap().push(progress)
    });
    setup
        .service(limits())
        .with_control(control)
        .create(&[])
        .unwrap();
    let seen = seen.lock().unwrap();
    assert!(seen.len() < 100, "{} reports", seen.len());
    assert_eq!(seen.last().unwrap().items, 200);
}

#[test]
fn a_cancelled_checkpoint_leaves_nothing_behind() {
    for at in [(Phase::Scanning, 0), (Phase::Saving, 1), (Phase::Saving, 2)] {
        let setup = Setup::new();
        setup.write("old", "old");
        let first = setup.service(limits()).create(&[]).unwrap();
        setup.write("new1", "1");
        setup.write("new2", "2");
        let (control, _) = recording(Some(at));
        let service = setup.service(limits()).with_control(control);
        assert!(matches!(
            service.create(&[]),
            Err(CheckpointError::Cancelled)
        ));

        let (left, unreadable) = service.list().unwrap();
        assert_eq!((left.len(), unreadable.len()), (1, 0));
        assert_eq!(setup.blob_count(&service), 1, "{at:?}");
        assert_eq!(read_saved(&service, &first, "old").unwrap(), b"old");
        // Not stuck in the cancelled state.
        setup.service(limits()).create(&[]).unwrap();
    }
}

#[test]
fn startup_cleanup_covers_every_project() {
    let data = tempfile::tempdir().unwrap();
    assert!(cleanup_all(data.path(), &limits()).is_empty());
    assert_eq!(fs::read_dir(data.path()).unwrap().count(), 0);

    let projects: Vec<_> = (0..4).map(|_| tempfile::tempdir().unwrap()).collect();
    let services: Vec<_> = projects
        .iter()
        .map(|project| {
            fs::write(project.path().join("a"), "a").unwrap();
            CheckpointService::open(data.path(), project.path(), limits()).unwrap()
        })
        .collect();
    let ids: Vec<_> = services
        .iter()
        .map(|service| service.create(&[]).unwrap().id)
        .collect();
    // 0: expired, and its folder is gone. 1: recent. 2: expired but in use.
    // 3: unreadable and expired.
    for index in [0, 2] {
        rewrite_start(&services[index], &ids[index], 0);
    }
    let old = services[3].manifest_path("0000000001-1000").unwrap();
    fs::rename(services[3].manifest_path(&ids[3]).unwrap(), &old).unwrap();
    fs::write(&old, "{").unwrap();
    fs::remove_dir_all(projects[0].path()).unwrap();
    let in_use = services[2].lock().unwrap();
    fs::write(data.path().join("checkpoints/unrelated"), "x").unwrap();

    assert!(cleanup_all(data.path(), &limits()).is_empty());
    let left = |index: usize| services[index].manifest_ids().unwrap().len();
    assert_eq!([left(0), left(1), left(2), left(3)], [0, 1, 1, 0]);
    let blobs = |index: usize| {
        let dir = services[index].dir.join("blobs").join(CopyStore::ID);
        fs::read_dir(dir)
            .unwrap()
            .map(|item| fs::read_dir(item.unwrap().path()).unwrap().count())
            .sum::<usize>()
    };
    assert_eq!([blobs(0), blobs(1), blobs(2), blobs(3)], [0, 1, 1, 0]);

    drop(in_use);
    cleanup_all(data.path(), &limits());
    assert_eq!(left(2), 0);
}

#[test]
fn rejects_manifests_that_point_outside_the_project() {
    let setup = Setup::new();
    setup.write("a", "one");
    let service = setup.service(limits());
    let mut manifest = service.create(&[]).unwrap();
    manifest.entries[0].path = RelPath("../a".into());
    service.write_manifest(&manifest).unwrap();
    assert!(matches!(
        service.load(&manifest.id),
        Err(CheckpointError::Damaged(_))
    ));
    for id in ["", "../lock", "1/2", "1.json"] {
        assert!(matches!(service.load(id), Err(CheckpointError::NotFound)));
    }
}

#[test]
fn interrupted_checkpoints_leave_nothing_behind() {
    let setup = Setup::new();
    setup.write("a", "one");
    let service = setup.service(limits());
    let first = service.create(&[]).unwrap();
    // As after a crash: a partial copy, an unreferenced blob, a partial manifest.
    let blobs = service.dir.join("blobs/copy-v1");
    fs::write(blobs.join("saving-1-1"), b"par").unwrap();
    let orphan = "ab".repeat(32);
    fs::create_dir_all(blobs.join("ab")).unwrap();
    fs::write(blobs.join("ab").join(&orphan), b"orphan").unwrap();
    fs::write(service.dir.join("manifests/writing.tmp"), b"{").unwrap();

    assert_eq!(service.list().unwrap().0.len(), 1);
    service.create(&[]).unwrap();
    assert_eq!(setup.blob_count(&service), 1);
    assert_eq!(read_saved(&service, &first, "a").unwrap(), b"one");
}

#[test]
fn only_one_change_at_a_time() {
    let setup = Setup::new();
    let service = setup.service(limits());
    let other = setup.service(limits());
    let lock = service.lock().unwrap();
    assert!(matches!(other.create(&[]), Err(CheckpointError::Busy)));
    assert!(matches!(other.cleanup(&[]), Err(CheckpointError::Busy)));
    drop(lock);
    other.create(&[]).unwrap();
}

/// Changes the file during each of the first `times` saves.
struct Meddling {
    inner: CopyStore,
    path: PathBuf,
    times: AtomicU64,
}

impl SnapshotStore for Meddling {
    fn id(&self) -> &'static str {
        self.inner.id()
    }
    fn is_full_copy(&self) -> bool {
        true
    }
    fn save(
        &self,
        source: &File,
        size: u64,
    ) -> std::result::Result<super::super::Saved, SaveError> {
        let saved = self.inner.save(source, size);
        if self.times.load(Ordering::Relaxed) > 0 {
            self.times.fetch_sub(1, Ordering::Relaxed);
            fs::write(&self.path, vec![b'n'; size as usize]).unwrap();
        }
        saved
    }
    fn contains(&self, blob: &str, size: u64) -> bool {
        self.inner.contains(blob, size)
    }
    fn open(&self, blob: &str) -> io::Result<Box<dyn Read>> {
        self.inner.open(blob)
    }
    fn restore_to(&self, blob: &str, temp: &Path) -> io::Result<()> {
        self.inner.restore_to(blob, temp)
    }
    fn sweep(&self, keep: &HashSet<String>) -> io::Result<()> {
        self.inner.sweep(keep)
    }
}

/// Filesystems with coarse timestamps cannot be relied on in tests, so this
/// checks the rule that covers them.
#[test]
fn waits_for_files_that_changed_just_now() {
    let changed = |age: i64| Stamp {
        size: 1,
        modified_ns: 0,
        changed_ns: Some(now_ns() - age),
        file_id: None,
    };
    assert!(changed_just_now(&changed(0)));
    assert!(!changed_just_now(&changed(1_000_000_000)));
    // A time in the future would otherwise delay every checkpoint.
    assert!(!changed_just_now(&changed(-1_000_000_000)));
}

#[test]
fn notices_changes_made_during_a_save() {
    for (times, protected) in [(1, true), (100, false)] {
        for _ in 0..20 {
            let setup = Setup::new();
            let mut service = setup.service(limits());
            let inner = CopyStore::new(service.dir.join("blobs").join(CopyStore::ID)).unwrap();
            service.stores = vec![Box::new(Meddling {
                inner,
                path: setup.project.path().join("busy"),
                times: AtomicU64::new(times),
            })];
            // Written right before, so its timestamp may still be the current one.
            setup.write("busy", "old");
            let manifest = service.create(&[]).unwrap();
            if protected {
                assert_eq!(read_saved(&service, &manifest, "busy").unwrap(), b"nnn");
            } else {
                assert_eq!(reason(&manifest, "busy"), Some(NotProtected::KeptChanging));
            }
        }
    }
}

#[test]
fn skips_folders_the_user_chose() {
    let setup = Setup::new();
    setup.write("videos/a", "a");
    setup.write("work/videos/a", "a");
    setup.write("b", "b");
    let mut service = setup.service(limits());
    let root = setup.project.path();
    assert_eq!(service.folder_inside(root), None);
    assert_eq!(service.folder_inside(setup.data.path()), None);
    assert_eq!(service.folder_inside(&root.join("b")), None);
    let videos = service.folder_inside(&root.join("videos")).unwrap();
    service
        .save_settings(ProjectSettings {
            skip: vec![videos.clone()],
            ..ProjectSettings::default()
        })
        .unwrap();

    // Settings belong to the project, so a new service sees them as well.
    let manifest = setup.service(limits()).create(&[]).unwrap();
    assert!(!has(&manifest, "videos/a"));
    assert!(has(&manifest, "work/videos/a"));
    assert_eq!(manifest.skipped.len(), 1);
    assert_eq!(manifest.skipped[0].path, videos);
    assert_eq!(manifest.skipped[0].reason, SkipReason::UserChoice);

    service.clear().unwrap();
    assert_eq!(setup.service(limits()).settings().skip, vec![videos]);
}

#[test]
fn settings_are_kept_and_never_shorten_the_time_by_accident() {
    let data = tempfile::tempdir().unwrap();
    assert_eq!(Settings::load(data.path()), Settings::default());
    let mine = Settings {
        enabled: false,
        keep_days: 90,
        max_project: 20 * GB,
        max_file: 200 * MB,
    };
    mine.save(data.path()).unwrap();
    assert_eq!(Settings::load(data.path()), mine);
    assert_eq!(
        mine.limits().max_age,
        Duration::from_secs(90 * 24 * 60 * 60)
    );
    assert_eq!(mine.limits().max_file, 200 * MB);

    fs::write(data.path().join("checkpoints/settings.json"), "{").unwrap();
    assert!(Settings::load(data.path()).keep_days >= 90);
    let broken = Settings {
        keep_days: 0,
        max_project: 0,
        ..mine
    };
    assert!(broken.limits().max_age >= Duration::from_secs(24 * 60 * 60));
    assert!(broken.limits().max_project > 0);
}

#[test]
fn makes_read_only_copies_for_other_apps() {
    let setup = Setup::new();
    setup.write("docs/Report.docx", "before");
    let service = setup.service(limits());
    let manifest = service.create(&[]).unwrap();
    setup.write("docs/Report.docx", "after");
    let (entry, _, _) = manifest.saved_files().next().unwrap();
    let copy = |label: &str| {
        service
            .copy_for_opening(&manifest.id, entry, label)
            .unwrap()
    };

    let path = copy("2027-01-01 14.30");
    assert_eq!(path.file_name().unwrap(), "Report (2027-01-01 14.30).docx");
    assert!(!path.starts_with(setup.project.path()));
    assert_eq!(fs::read(&path).unwrap(), b"before");
    assert!(fs::metadata(&path).unwrap().permissions().readonly());
    assert_eq!(copy("2027-01-01 14.30"), path);
    assert_eq!(copy("../../x").parent(), path.parent());

    // A copy that was changed after all is not taken for the saved version.
    remove_copy(&path).unwrap();
    fs::write(&path, "edited").unwrap();
    assert_eq!(fs::read(copy("2027-01-01 14.30")).unwrap(), b"before");

    // It may still be in use at first.
    service.cleanup(&[]).unwrap();
    assert!(path.exists());
    service.remove_opened(Duration::ZERO);
    assert!(!path.exists());
    let path = copy("x");
    service.clear().unwrap();
    assert!(!path.exists());

    let folder = manifest
        .entries
        .iter()
        .find(|entry| entry.path.0 == Path::new("docs"))
        .unwrap();
    assert!(service.copy_for_opening(&manifest.id, folder, "x").is_err());
}

#[test]
fn labels_names_of_any_kind() {
    let name = |path: &str| name_with_label(Path::new(path), "x");
    assert_eq!(name("a/Makefile"), "Makefile (x)");
    assert_eq!(name(".env"), ".env (x)");
    assert_eq!(name("a.tar.gz"), "a.tar (x).gz");
    let long = name(&format!("{}.pdf", "文".repeat(84)));
    assert!(long.len() < 200 && long.ends_with("(x).pdf"));
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn kind<'a>(manifest: &'a Manifest, path: &str) -> &'a EntryKind {
        &manifest
            .entries
            .iter()
            .find(|entry| entry.path.0 == Path::new(path))
            .unwrap_or_else(|| panic!("{path} is missing"))
            .kind
    }

    #[test]
    fn records_links_and_special_files_without_following_them() {
        let setup = Setup::new();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret"), "secret").unwrap();
        let root = setup.project.path();
        symlink(outside.path(), root.join("dir-link")).unwrap();
        symlink("missing", root.join("broken")).unwrap();
        let fifo = std::ffi::CString::new(root.join("pipe").as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);

        let manifest = setup.service(limits()).create(&[]).unwrap();
        assert_eq!(
            kind(&manifest, "broken"),
            &EntryKind::Symlink {
                target: RelPath("missing".into())
            }
        );
        assert!(matches!(
            kind(&manifest, "dir-link"),
            EntryKind::Symlink { .. }
        ));
        assert_eq!(reason(&manifest, "pipe"), Some(NotProtected::SpecialFile));
        assert_eq!(manifest.entries.len(), 3);
    }

    #[test]
    fn opening_a_source_does_not_follow_links_or_block() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("real"), "x").unwrap();
        symlink("real", dir.path().join("link")).unwrap();
        assert!(platform::open_source(&dir.path().join("link")).is_err());
        let fifo = dir.path().join("pipe");
        let raw = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(raw.as_ptr(), 0o600) }, 0);
        assert!(!platform::open_source(&fifo)
            .unwrap()
            .metadata()
            .unwrap()
            .is_file());
    }

    // macOS filesystems reject names that are not valid Unicode.
    #[cfg(target_os = "linux")]
    #[test]
    fn keeps_names_that_are_not_unicode() {
        let setup = Setup::new();
        let name = std::ffi::OsStr::from_bytes(b"bad-\xff.txt");
        fs::write(setup.project.path().join(name), "x").unwrap();
        fs::write(setup.project.path().join("A"), "upper").unwrap();
        fs::write(setup.project.path().join("a"), "lower").unwrap();
        let service = setup.service(limits());
        let id = service.create(&[]).unwrap().id;
        let manifest = service.load(&id).unwrap();
        assert!(manifest
            .entries
            .iter()
            .any(|entry| entry.path.0 == Path::new(name)));
        // Unless the filesystem ignores case, these are two files.
        if has(&manifest, "A") && has(&manifest, "a") {
            assert_eq!(read_saved(&service, &manifest, "A").unwrap(), b"upper");
            assert_eq!(read_saved(&service, &manifest, "a").unwrap(), b"lower");
        }
    }

    #[test]
    fn unreadable_items_do_not_stop_the_checkpoint() {
        let setup = Setup::new();
        setup.write("ok", "ok");
        setup.write("secret", "x");
        setup.write("closed/file", "x");
        let root = setup.project.path();
        fs::set_permissions(root.join("secret"), fs::Permissions::from_mode(0)).unwrap();
        fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0)).unwrap();
        let is_root = File::open(root.join("secret")).is_ok();
        let manifest = setup.service(limits()).create(&[]);
        fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0o700)).unwrap();
        if is_root {
            eprintln!("skipped: permissions do not apply to root");
            return;
        }
        let manifest = manifest.unwrap();
        assert_eq!(reason(&manifest, "secret"), Some(NotProtected::Unreadable));
        assert_eq!(reason(&manifest, "closed"), Some(NotProtected::Unreadable));
        assert_eq!(manifest.saved_files().count(), 1);
    }

    #[test]
    fn saved_data_is_private() {
        let setup = Setup::new();
        setup.write("a", "one");
        fs::set_permissions(
            setup.project.path().join("a"),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        let service = setup.service(limits());
        let manifest = service.create(&[]).unwrap();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(manifest.entries[0].mode, Some(0o644));
        assert_eq!(mode(&service.data_dir), 0o700);
        assert_eq!(mode(&service.dir), 0o700);
        assert_eq!(mode(&service.manifest_path(&manifest.id).unwrap()), 0o600);
        let (_, _, saved) = manifest.saved_files().next().unwrap();
        let blob = service
            .dir
            .join("blobs/copy-v1")
            .join(&saved.blob[..2])
            .join(&saved.blob);
        assert_eq!(mode(&blob), 0o600);
    }
}
