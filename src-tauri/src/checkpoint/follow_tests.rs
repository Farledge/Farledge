use super::*;
use crate::checkpoint::manifest::{EntryKind, Manifest, RelPath};
use crate::checkpoint::{CheckpointError, CheckpointService, Control, Limits, ProjectSettings};
use std::os::unix::fs::{symlink, PermissionsExt};
use tempfile::TempDir;

const TAG: &str = "Signature: 8a477f597d28d172789f06886806bc55\n";

struct Setup {
    project: TempDir,
    data: TempDir,
    /// For full scans to compare with.
    other_data: TempDir,
}

impl Setup {
    fn new() -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
            other_data: tempfile::tempdir().unwrap(),
        }
    }

    fn limits() -> Limits {
        Limits {
            reserve: 0,
            ..Limits::default()
        }
    }

    fn open(data: &TempDir, project: &TempDir) -> CheckpointService {
        CheckpointService::open(data.path(), project.path(), Self::limits()).unwrap()
    }

    fn service(&self) -> CheckpointService {
        Self::open(&self.data, &self.project)
    }

    fn path(&self, path: &str) -> PathBuf {
        self.project.path().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn rename(&self, from: &str, to: &str) {
        fs::rename(self.path(from), self.path(to)).unwrap();
    }

    /// Checks that looking only at changes finds the same as a full scan.
    fn check(&self, service: &CheckpointService, follower: &Follower, step: &str) -> Manifest {
        let followed = service.create_following(&[], Some(follower)).unwrap();
        let full = Self::open(&self.other_data, &self.project)
            .create(&[])
            .unwrap();
        assert_eq!(followed.entries, full.entries, "{step}");
        assert_eq!(followed.skipped, full.skipped, "{step}");
        // What is on disk must be complete as well.
        assert_eq!(service.load(&followed.id).unwrap(), followed, "{step}");
        followed
    }

    /// Like `check`, and the full scan must not have been needed.
    fn check_partial(&self, service: &CheckpointService, follower: &Follower, step: &str) {
        let manifest = self.check(service, follower, step);
        assert!(manifest.scanned_ns.is_some(), "{step}: full scan");
    }
}

fn has(manifest: &Manifest, path: &str) -> bool {
    let path = RelPath(path.into());
    manifest.entries.iter().any(|entry| entry.path == path)
}

#[test]
fn finds_the_same_as_a_full_scan() {
    let setup = Setup::new();
    setup.write("a.txt", "a");
    setup.write("dist/letter.txt", "1");
    setup.write("docs/deep/er/b.txt", "b");
    setup.write("docs/other.txt", "o");
    setup.write("docs-old/c.txt", "c");
    setup.write(".git/HEAD", "x");
    setup.write("cache/CACHEDIR.TAG", TAG);
    setup.write("cache/sub/x.o", "x");
    let service = setup.service();
    let follower = service.follow().unwrap();
    let first = setup.check(&service, &follower, "first");
    assert_eq!(first.scanned_ns, None);

    setup.check_partial(&service, &follower, "nothing");

    setup.write("a.txt", "A");
    setup.write("dist/letter.txt", "2");
    setup.write("docs/deep/er/b.txt", "bb");
    setup.check_partial(&service, &follower, "edited");

    setup.write("new/x/y/z.txt", "z");
    setup.write("docs/deep/new.txt", "n");
    setup.check_partial(&service, &follower, "added");

    setup.write("new/x/y/z.txt", "zz");
    setup.check_partial(&service, &follower, "edited in a new folder");

    setup.rename("docs", "papers");
    setup.check_partial(&service, &follower, "moved a folder");
    setup.write("papers/deep/er/b.txt", "after");
    setup.check_partial(&service, &follower, "edited in a moved folder");

    // Another folder takes the place of a known one.
    setup.rename("new", "swap");
    setup.rename("papers", "new");
    setup.rename("swap", "papers");
    setup.check_partial(&service, &follower, "swapped folders");
    setup.write("papers/x/y/z.txt", "swapped");
    setup.write("new/deep/er/b.txt", "swapped");
    setup.check_partial(&service, &follower, "edited in swapped folders");

    fs::remove_dir_all(setup.path("papers")).unwrap();
    fs::remove_file(setup.path("a.txt")).unwrap();
    setup.check_partial(&service, &follower, "deleted");

    setup.write("a.txt/now/a/folder.txt", "f");
    fs::remove_dir_all(setup.path("new")).unwrap();
    setup.write("new", "now a file");
    setup.check_partial(&service, &follower, "changed kind");

    symlink("a.txt", setup.path("link")).unwrap();
    fs::set_permissions(setup.path("a.txt"), fs::Permissions::from_mode(0o700)).unwrap();
    setup.check_partial(&service, &follower, "link and permissions");

    fs::remove_file(setup.path("cache/CACHEDIR.TAG")).unwrap();
    setup.check_partial(&service, &follower, "no longer a cache");
    setup.write("cache/sub/x.o", "edited");
    setup.check_partial(&service, &follower, "edited in a former cache");
    setup.write("a.txt/CACHEDIR.TAG", TAG);
    let last = setup.check(&service, &follower, "became a cache");
    assert!(last.scanned_ns.is_some());
    assert!(!has(&last, "a.txt"));
}

/// Many random operations, checked against full scans.
#[test]
fn random_changes_are_found() {
    for seed in 1..=3u64 {
        let setup = Setup::new();
        let mut state = seed;
        let mut random = |below: u64| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) % below
        };
        let service = setup.service();
        let follower = service.follow().unwrap();
        setup.check(&service, &follower, "start");
        for round in 0..8 {
            let mut log = Vec::new();
            for _ in 0..12 {
                let mut name = || {
                    let depth = 1 + random(3);
                    (0..depth)
                        .map(|_| format!("d{}", random(3)))
                        .collect::<Vec<_>>()
                        .join("/")
                };
                let (from, to) = (name(), name());
                let action = random(5);
                log.push(format!("{action} {from} {to}"));
                // Some are impossible, which does not matter.
                match action {
                    0 | 1 => {
                        let _ = fs::create_dir_all(setup.path(&from));
                        let _ = fs::write(setup.path(&from).join("f"), format!("{round}{to}"));
                    }
                    2 => drop(fs::rename(setup.path(&from), setup.path(&to))),
                    3 => drop(fs::remove_dir_all(setup.path(&from))),
                    _ => drop(fs::write(setup.path(&from), &to)),
                }
            }
            let step = format!("seed {seed}, round {round}: {log:?}");
            setup.check_partial(&service, &follower, &step);
        }
    }
}

#[test]
fn notices_writes_through_mapped_memory() {
    use std::os::fd::AsRawFd;
    let setup = Setup::new();
    setup.write("db", "old");
    let service = setup.service();
    let follower = service.follow().unwrap();
    setup.check(&service, &follower, "first");

    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(setup.path("db"))
        .unwrap();
    // SAFETY: the mapping covers the three bytes of the open file, and is not
    // used after it is removed.
    unsafe {
        let map = libc::mmap(
            std::ptr::null_mut(),
            3,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_SHARED,
            file.as_raw_fd(),
            0,
        );
        assert_ne!(map, libc::MAP_FAILED);
        std::ptr::copy_nonoverlapping(b"new".as_ptr(), map.cast::<u8>(), 3);
        libc::msync(map, 3, libc::MS_SYNC);
        libc::munmap(map, 3);
    }
    drop(file);
    setup.check_partial(&service, &follower, "mapped");
}

#[test]
fn a_cancelled_checkpoint_does_not_lose_changes() {
    let setup = Setup::new();
    setup.write("a", "a");
    let service = setup.service();
    let follower = service.follow().unwrap();
    setup.check(&service, &follower, "first");
    setup.write("a", "b");

    let cancelled = Control::new(Arc::new(AtomicBool::new(true)), |_| {});
    let result = setup
        .service()
        .with_control(cancelled)
        .create_following(&[], Some(&follower));
    assert!(matches!(result, Err(CheckpointError::Cancelled)));
    setup.check_partial(&service, &follower, "after cancelling");
}

#[test]
fn looks_everywhere_when_something_may_be_missing() {
    let setup = Setup::new();
    setup.write("a", "a");
    let service = setup.service();
    let follower = service.follow().unwrap();
    setup.check(&service, &follower, "first");

    locked(&follower.state).changes.add_everything();
    let manifest = setup.check(&service, &follower, "lost events");
    assert_eq!(manifest.scanned_ns, None);

    // The checkpoint that the changes refer to is gone.
    service.clear().unwrap();
    let manifest = setup.check(&service, &follower, "cleared");
    assert_eq!(manifest.scanned_ns, None);
    setup.check_partial(&service, &follower, "after that");

    for n in 0..=MAX_CHANGED {
        locked(&follower.state)
            .changes
            .add(format!("{n}").into(), false);
    }
    let manifest = setup.check(&service, &follower, "too many");
    assert_eq!(manifest.scanned_ns, None);
}

#[cfg(target_os = "linux")]
#[test]
fn folders_that_cannot_be_watched_are_always_looked_at() {
    let setup = Setup::new();
    for folder in ["a/b/c", "d/e/f", "g"] {
        setup.write(&format!("{folder}/file"), "1");
    }
    let service = setup.service();
    let follower = Follower::start_limited(service.scope(), 3).unwrap();
    assert!(!locked(&follower.state).unwatched.is_empty());
    setup.check(&service, &follower, "first");
    for folder in ["a/b/c", "d/e/f", "g"] {
        setup.write(&format!("{folder}/file"), "2");
    }
    setup.check_partial(&service, &follower, "edited");

    let blind = Follower::start_limited(service.scope(), 0).unwrap();
    setup.check(&service, &blind, "first without any");
    setup.write("g/file", "3");
    let manifest = setup.check(&service, &blind, "without any");
    assert_eq!(manifest.scanned_ns, None);
}

#[test]
fn stops_fitting_when_the_project_or_its_settings_change() {
    let parent = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let root = parent.path().join("project");
    fs::create_dir_all(root.join("videos")).unwrap();
    let open = || CheckpointService::open(data.path(), &root, Setup::limits()).unwrap();
    let follower = open().follow().unwrap();
    assert!(open().can_use(&follower));

    fs::rename(&root, parent.path().join("moved")).unwrap();
    fs::create_dir(&root).unwrap();
    assert!(!open().can_use(&follower));

    fs::create_dir(root.join("videos")).unwrap();
    let follower = open().follow().unwrap();
    assert!(open().can_use(&follower));
    open()
        .save_settings(ProjectSettings {
            skip: vec![RelPath("videos".into())],
            ..ProjectSettings::default()
        })
        .unwrap();
    assert!(!open().can_use(&follower));
}

#[test]
fn other_checkpoints_in_between_do_not_matter() {
    let setup = Setup::new();
    setup.write("a", "1");
    let service = setup.service();
    let follower = service.follow().unwrap();
    setup.check(&service, &follower, "first");
    setup.write("a", "2");
    service.create(&[]).unwrap();
    setup.write("b", "3");
    setup.check_partial(&service, &follower, "after another one");
}

#[test]
fn limits_apply_as_in_a_full_scan() {
    let setup = Setup::new();
    setup.write("kept", &"k".repeat(40));
    setup.write("large", &"1".repeat(40));
    let limits = Limits {
        max_project: 100,
        ..Setup::limits()
    };
    let service = CheckpointService::open(setup.data.path(), setup.project.path(), limits).unwrap();
    let follower = service.follow().unwrap();
    let first = service.create_following(&[], Some(&follower)).unwrap();
    for version in ["2", "3", "4"] {
        setup.write("large", &version.repeat(40));
        let manifest = service.create_following(&[], Some(&follower)).unwrap();
        assert_eq!(manifest.not_protected().count(), 0, "{version}");
        assert!(service.used_space() <= 100);
        // All it refers to is still there.
        for (_, stamp, saved) in manifest.saved_files() {
            let out = tempfile::tempdir().unwrap();
            service
                .extract(stamp, saved, &out.path().join("out"))
                .unwrap();
        }
    }
    assert!(matches!(
        service.load(&first.id),
        Err(CheckpointError::NotFound)
    ));

    // Does not fit at first, and is saved as soon as it does.
    setup.write("extra", &"e".repeat(50));
    let manifest = service.create_following(&[], Some(&follower)).unwrap();
    assert_eq!(manifest.not_protected().count(), 1);
    setup.write("kept", "");
    let manifest = service.create_following(&[], Some(&follower)).unwrap();
    assert_eq!(manifest.not_protected().count(), 0);
    assert!(manifest
        .entries
        .iter()
        .any(|entry| matches!(entry.kind, EntryKind::File { .. })));
}
