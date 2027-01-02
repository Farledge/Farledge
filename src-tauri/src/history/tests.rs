use super::*;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tempfile::TempDir;

const MAX_FILE: u64 = 1000;

struct Setup {
    project: TempDir,
    data: TempDir,
}

impl Setup {
    fn new() -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
        }
    }

    fn history(&self) -> History {
        self.limited(MAX_FILE)
    }

    fn limited(&self, max_file: u64) -> History {
        History::open(self.data.path(), self.project.path(), max_file).unwrap()
    }

    fn save(&self) -> Saved {
        self.history().save(Reason::Manual, "").unwrap()
    }

    fn path(&self, path: &str) -> PathBuf {
        self.project.path().join(path)
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn read(&self, version: &str, path: &str) -> Vec<u8> {
        self.history().read(version, &rel(path)).unwrap()
    }

    fn paths(&self, version: &str) -> Vec<String> {
        let files = self.history().files(version).unwrap();
        let path = |file: File| file.path.0.to_string_lossy().replace('\\', "/");
        files.into_iter().map(path).collect()
    }

    /// The `git` program must find nothing wrong, not even a leftover object.
    fn assert_sound(&self) {
        let output = Command::new("git")
            .arg("--git-dir")
            .arg(self.history().repo_dir())
            .args(["fsck", "--strict", "--full", "--unreachable"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout).into_owned()
            + &String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{text}");
        // Only the commit messages mention the lists of what is not included.
        let history = self.history();
        let repo = history.open_existing().unwrap().unwrap();
        let lists: Vec<String> = history
            .commits(&repo)
            .unwrap()
            .into_iter()
            .map(|id| {
                let commit = repo.find_commit(id).unwrap();
                let message = commit.message_raw().unwrap();
                parse_message(message).unwrap().list.to_string()
            })
            .collect();
        for line in text.lines().filter(|line| line.contains("unreachable")) {
            assert!(lists.iter().any(|id| line.ends_with(id)), "{line}");
        }
    }
}

fn rel(path: &str) -> RelPath {
    RelPath(PathBuf::from(path))
}

fn reason(list: &[NotIncluded], path: &str) -> Option<Excluded> {
    let item = list.iter().find(|item| item.path == rel(path));
    item.map(|item| item.reason)
}

#[test]
fn saves_lists_and_reads_versions() {
    let setup = Setup::new();
    assert!(setup.history().versions().unwrap().is_empty());
    setup.write("a.txt", "one\r\ntwo\n");
    setup.write("docs/empty.docx", "");
    setup.write("docs/deep/b.bin", [0, 255, 13, 10]);
    let first = setup
        .history()
        .save(Reason::Task, "Fix  the\nheader")
        .unwrap();
    assert!(first.is_new);
    assert_eq!(first.version.name, "Fix the header");

    setup.write("a.txt", "three");
    fs::remove_file(setup.path("docs/deep/b.bin")).unwrap();
    let second = setup.save();

    let versions = setup.history().versions().unwrap();
    assert_eq!(versions, [second.version.clone(), first.version.clone()]);
    assert_eq!(versions[1].reason, Reason::Task);
    let old = &first.version.id;
    assert_eq!(
        setup.paths(old),
        ["a.txt", "docs/deep/b.bin", "docs/empty.docx"]
    );
    assert_eq!(setup.read(old, "a.txt"), b"one\r\ntwo\n");
    assert_eq!(setup.read(old, "docs/deep/b.bin"), [0, 255, 13, 10]);
    assert_eq!(setup.read(old, "docs/empty.docx"), b"");
    let new = &second.version.id;
    assert_eq!(setup.paths(new), ["a.txt", "docs/empty.docx"]);
    assert_eq!(setup.read(new, "a.txt"), b"three");
    setup.assert_sound();
    // Nothing was added to the project.
    assert_eq!(fs::read_dir(setup.project.path()).unwrap().count(), 2);
}

#[test]
fn no_new_version_without_changes() {
    let setup = Setup::new();
    setup.write("a", "1");
    let first = setup.save();
    // Saved again with the same contents.
    setup.write("a", "1");
    let again = setup.save();
    assert!(!again.is_new);
    assert_eq!(again.version, first.version);
    fs::remove_file(setup.history().index_file()).unwrap();
    assert!(!setup.save().is_new);
    assert_eq!(setup.history().versions().unwrap().len(), 1);
}

#[test]
fn an_empty_project_has_a_version() {
    let setup = Setup::new();
    let saved = setup.save();
    assert!(saved.is_new && setup.paths(&saved.version.id).is_empty());
    assert!(!setup.save().is_new);
    setup.assert_sound();
}

#[test]
fn unusual_names_and_messages() {
    let setup = Setup::new();
    #[allow(unused_mut)]
    let mut names = vec!["文档/凭栏 é.txt", "with space", "-dash", "CON.txt", "git~1"];
    #[cfg(unix)]
    names.extend(["line\nbreak", "back\\slash", "tab\t\"quote\"", "...", "a:b"]);
    for name in &names {
        setup.write(name, name);
    }
    let text = format!("x{REASON}manual{NOT_INCLUDED}{}\0", "0".repeat(40));
    let saved = setup.history().save(Reason::Undo, &text).unwrap();
    assert_eq!(saved.version.reason, Reason::Undo);
    assert!(!saved.version.name.contains(['\n', '\0']));
    for name in &names {
        assert_eq!(setup.read(&saved.version.id, name), name.as_bytes());
    }
    let long = setup.history();
    setup.write("more", "");
    let saved = long.save(Reason::Manual, &"凭".repeat(500)).unwrap();
    assert_eq!(saved.version.name.chars().count(), MAX_NAME_LEN + 1);
}

#[cfg(unix)]
#[test]
fn names_that_are_not_text_links_and_executables() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};
    let setup = Setup::new();
    let odd = PathBuf::from(OsStr::from_bytes(b"odd\xff"));
    // macOS does not allow such names.
    let has_odd = fs::write(setup.project.path().join(&odd), "odd").is_ok();
    setup.write("run", "x");
    fs::set_permissions(setup.path("run"), fs::Permissions::from_mode(0o755)).unwrap();
    symlink("/nowhere/at all", setup.path("link")).unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("secret"), "s").unwrap();
    symlink(outside.path(), setup.path("folder-link")).unwrap();

    let id = setup.save().version.id;
    let files = setup.history().files(&id).unwrap();
    let content = |path: &str| files.iter().find(|f| f.path == rel(path)).unwrap().content;
    assert_eq!(content("run"), Content::File { executable: true });
    assert_eq!(content("link"), Content::Link);
    assert_eq!(content("folder-link"), Content::Link);
    assert_eq!(setup.read(&id, "link"), b"/nowhere/at all");
    assert_eq!(files.len(), 3 + usize::from(has_odd));
    if has_odd {
        assert_eq!(setup.history().read(&id, &RelPath(odd)).unwrap(), b"odd");
    }

    // Only the permission changes.
    fs::set_permissions(setup.path("run"), fs::Permissions::from_mode(0o644)).unwrap();
    assert!(setup.save().is_new);
}

#[test]
fn files_and_folders_trade_places() {
    let setup = Setup::new();
    setup.write("x/y/z", "1");
    setup.write("w", "2");
    setup.save();
    fs::remove_dir_all(setup.path("x")).unwrap();
    fs::remove_file(setup.path("w")).unwrap();
    setup.write("x", "file");
    setup.write("w/inner", "folder");
    let id = setup.save().version.id;
    assert_eq!(setup.paths(&id), ["w/inner", "x"]);
    fs::remove_dir_all(setup.path("w")).unwrap();
    let id = setup.save().version.id;
    assert_eq!(setup.paths(&id), ["x"]);
    setup.assert_sound();
}

#[test]
fn reports_what_is_not_included() {
    let setup = Setup::new();
    setup.write(".gitignore", "*.log\nbuild/\n!keep.log\n");
    setup.write("big.mp4", vec![1; MAX_FILE as usize + 1]);
    setup.write("just.mp4", vec![1; MAX_FILE as usize]);
    setup.write("x.log", "");
    setup.write("keep.log", "");
    setup.write("build/out", "");
    setup.write("sub/.gitignore", "local\n");
    setup.write("sub/local", "");
    setup.write("local", "");
    setup.write("other/.git/HEAD", "ref: refs/heads/main\n");
    setup.write("other/file", "");
    let saved = setup.save();
    let list = &saved.not_included;
    assert_eq!(reason(list, "big.mp4"), Some(Excluded::TooLarge));
    assert_eq!(reason(list, "x.log"), Some(Excluded::Ignored));
    assert_eq!(reason(list, "build"), Some(Excluded::Ignored));
    assert_eq!(reason(list, "sub/local"), Some(Excluded::Ignored));
    assert_eq!(reason(list, "other"), Some(Excluded::UsesGit));
    assert_eq!(list.len(), 5);
    let id = &saved.version.id;
    let expected = [
        ".gitignore",
        "just.mp4",
        "keep.log",
        "local",
        "sub/.gitignore",
    ];
    assert_eq!(setup.paths(id), expected);
    assert_eq!(&setup.history().not_included(id).unwrap(), list);

    // Another limit and other ignore files apply from the next version on.
    setup.write(".gitignore", "");
    let saved = setup
        .limited(MAX_FILE + 1)
        .save(Reason::Manual, "")
        .unwrap();
    assert_eq!(saved.not_included.len(), 2);
    assert_eq!(&setup.history().not_included(id).unwrap(), list);
    assert!(setup.paths(&saved.version.id).contains(&"big.mp4".into()));
    // Turned around: no longer included, though nothing changed on the disk.
    let saved = setup.save();
    assert!(saved.is_new);
    assert_eq!(
        reason(&saved.not_included, "big.mp4"),
        Some(Excluded::TooLarge)
    );
}

#[cfg(unix)]
#[test]
fn unreadable_and_special_files_do_not_stop_a_save() {
    use std::os::unix::fs::PermissionsExt;
    let setup = Setup::new();
    setup.write("locked", "x");
    setup.write("closed/file", "x");
    setup.write("ok", "x");
    let _socket = std::os::unix::net::UnixListener::bind(setup.path("socket")).unwrap();
    let set_mode = |path: &str, mode| {
        fs::set_permissions(setup.path(path), fs::Permissions::from_mode(mode)).unwrap()
    };
    set_mode("locked", 0);
    set_mode("closed", 0);
    let is_root = fs::File::open(setup.path("locked")).is_ok();
    let saved = setup.save();
    set_mode("closed", 0o755);
    assert_eq!(
        reason(&saved.not_included, "socket"),
        Some(Excluded::SpecialFile)
    );
    if !is_root {
        assert_eq!(
            reason(&saved.not_included, "locked"),
            Some(Excluded::Unreadable)
        );
        assert_eq!(
            reason(&saved.not_included, "closed"),
            Some(Excluded::Unreadable)
        );
        assert_eq!(setup.paths(&saved.version.id), ["ok"]);
    }
}

#[test]
fn own_data_inside_the_project_is_not_included() {
    let setup = Setup::new();
    setup.write("a", "");
    fs::create_dir(setup.path("farledge")).unwrap();
    let history = History::open(&setup.path("farledge"), setup.project.path(), MAX_FILE).unwrap();
    let saved = history.save(Reason::Manual, "").unwrap();
    assert_eq!(
        reason(&saved.not_included, "farledge"),
        Some(Excluded::OwnData)
    );
    assert_eq!(history.files(&saved.version.id).unwrap().len(), 1);
}

#[test]
fn never_saves_in_projects_that_use_git() {
    let setup = Setup::new();
    gix::ThreadSafeRepository::init_opts(
        setup.project.path(),
        gix::create::Kind::WithWorktree,
        gix::create::Options::default(),
        gix::open::Options::isolated(),
    )
    .unwrap();
    setup.write("sub/a", "");
    for root in [setup.project.path().to_path_buf(), setup.path("sub")] {
        assert!(uses_git(&root));
        let history = History::open(setup.data.path(), &root, MAX_FILE).unwrap();
        let result = history.save(Reason::Manual, "");
        assert!(matches!(result, Err(HistoryError::UsesGit)));
        assert!(!history.repo_dir().exists());
    }
    // Also if the repository is damaged.
    fs::write(setup.path(".git/HEAD"), "?").unwrap();
    assert!(uses_git(setup.project.path()));
    // A linked working folder has a file instead.
    fs::remove_dir_all(setup.path(".git")).unwrap();
    assert!(!uses_git(setup.project.path()));
    fs::write(setup.path(".git"), "gitdir: /nowhere").unwrap();
    assert!(uses_git(&setup.path("sub")));
}

/// Changes that keep size and modification time are still noticed.
#[test]
fn notices_a_change_right_after_a_save() {
    let setup = Setup::new();
    setup.write("a", "1");
    for round in 0..20 {
        setup.save();
        let text = format!("{round:02}");
        setup.write("a", &text);
        let id = setup.save().version.id;
        assert_eq!(setup.read(&id, "a"), text.as_bytes());
    }
}

#[test]
fn removes_old_versions_only_when_asked() {
    let setup = Setup::new();
    let mut ids = Vec::new();
    for number in 0..6 {
        setup.write("changing", format!("{number}").repeat(100));
        setup.write("same", "same");
        ids.push(setup.save().version.id);
    }
    let history = setup.history();
    let nothing = history.remove(Keep::Since(0), &[]).unwrap();
    assert_eq!((nothing.versions, nothing.bytes), (0, 0));

    // The fourth is needed, so the ones after it stay too.
    let before = history.used_space();
    let removed = history.remove(Keep::Latest, &[ids[3].clone()]).unwrap();
    assert_eq!(removed.versions, 3);
    assert!(removed.bytes > 0 && history.used_space() < before);
    let left: Vec<_> = history
        .versions()
        .unwrap()
        .into_iter()
        .map(|v| v.id)
        .collect();
    assert_eq!(left, [ids[5].clone(), ids[4].clone(), ids[3].clone()]);
    assert_eq!(setup.read(&ids[3], "changing"), "3".repeat(100).as_bytes());
    assert_eq!(setup.read(&ids[3], "same"), b"same");
    let gone = history.files(&ids[2]);
    assert!(matches!(gone, Err(HistoryError::NotFound)));
    setup.assert_sound();

    setup.write("changing", "new");
    let latest = setup.save().version.id;
    let removed = history.remove(Keep::Latest, &[]).unwrap();
    assert_eq!(removed.versions, 3);
    assert_eq!(history.versions().unwrap().len(), 1);
    assert_eq!(setup.read(&latest, "same"), b"same");
    setup.assert_sound();

    history.delete().unwrap();
    assert!(history.versions().unwrap().is_empty());
    assert!(setup.save().is_new);
    setup.assert_sound();
}

#[test]
fn a_damaged_history_is_not_cleaned_up() {
    let setup = Setup::new();
    setup.write("dir/a", "1");
    setup.save();
    setup.write("b", "2");
    let id = setup.save().version.id;
    let history = setup.history();
    let repo = history.open_existing().unwrap().unwrap();
    let tree = history
        .find(&repo, &id)
        .unwrap()
        .tree_id()
        .unwrap()
        .to_string();
    let object = history
        .repo_dir()
        .join("objects")
        .join(&tree[..2])
        .join(&tree[2..]);
    remove_file(&object).unwrap();
    let count = history.used_space();
    assert!(history.remove(Keep::Latest, &[]).is_err());
    // Only the marks were added.
    assert!(history.used_space() >= count);
}

#[test]
fn survives_a_stop_at_every_step() {
    for step in ["files", "commit", "branch"] {
        let setup = Setup::new();
        setup.write("a", "1");
        let first = setup.save().version.id;
        setup.write("a", "2");
        setup.write("b", "3");
        let mut history = setup.history();
        history.crash_at = Some(step);
        assert!(history.save(Reason::Manual, "").is_err());
        let done = step == "branch";
        assert_eq!(
            setup.history().versions().unwrap().len(),
            1 + usize::from(done)
        );
        assert_eq!(setup.read(&first, "a"), b"1");

        // Different contents, so that what was written before is left over.
        setup.write("a", "4");
        let id = setup.save().version.id;
        assert_eq!(setup.read(&id, "a"), b"4");
        assert_eq!(setup.read(&id, "b"), b"3");
        setup.assert_sound();
    }
}

#[test]
fn a_stopped_removal_is_finished_by_the_next_save() {
    let setup = Setup::new();
    for number in 0..3 {
        setup.write("a", number.to_string());
        setup.save();
    }
    let mut history = setup.history();
    history.crash_at = Some("cut");
    assert!(history.remove(Keep::Latest, &[]).is_err());
    assert_eq!(setup.history().versions().unwrap().len(), 1);
    assert!(!setup.save().is_new);
    setup.assert_sound();
}

#[test]
fn can_be_cancelled_and_used_by_one_at_a_time() {
    let setup = Setup::new();
    setup.write("a", "1");
    let cancel = Arc::new(AtomicBool::new(true));
    let control = Control::new(cancel.clone(), |_| {});
    let history = setup.history().with_control(control);
    let result = history.save(Reason::Manual, "");
    assert!(matches!(result, Err(HistoryError::Cancelled)));
    cancel.store(false, Ordering::Relaxed);
    let lock = setup.history().lock().unwrap();
    let result = history.save(Reason::Manual, "");
    assert!(matches!(result, Err(HistoryError::Busy)));
    let result = history.remove(Keep::Latest, &[]);
    assert!(matches!(result, Err(HistoryError::Busy)));
    drop(lock);
    assert!(history.save(Reason::Manual, "").unwrap().is_new);
}

#[test]
fn a_missing_data_folder_is_not_created() {
    let setup = Setup::new();
    let missing = setup.data.path().join("drive");
    assert!(History::open(&missing, setup.project.path(), MAX_FILE).is_err());
    assert!(!missing.exists());
}

/// Random changes, compared with saving everything from scratch.
#[test]
fn quick_saves_equal_full_ones() {
    let setup = Setup::new();
    let mut seed = 7_u64;
    let mut next = |below: u64| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) % below
    };
    for round in 0..60 {
        for _ in 0..next(4) {
            let path = format!("d{}/e{}/f{}", next(3), next(3), next(3));
            if next(3) == 0 {
                let _ = fs::remove_file(setup.path(&path));
            } else {
                setup.write(&path, next(5).to_string());
            }
        }
        let quick = setup.save().version.id;
        let other = tempfile::tempdir().unwrap();
        let full = History::open(other.path(), setup.project.path(), MAX_FILE).unwrap();
        let id = full.save(Reason::Manual, "").unwrap().version.id;
        let quick = setup.history().files(&quick).unwrap();
        assert_eq!(quick, full.files(&id).unwrap(), "round {round}");
    }
    setup.assert_sound();
}

/// Run by hand: `cargo test --release history_speed -- --ignored --nocapture`.
#[test]
#[ignore]
fn history_speed() {
    let setup = Setup::new();
    for number in 0..10_000 {
        let text = format!("{number}\n").repeat(400);
        setup.write(&format!("d{}/f{number}", number % 200), text);
    }
    let history = setup.limited(50 << 20);
    let time = |name: &str| {
        let start = std::time::Instant::now();
        history.save(Reason::Manual, "").unwrap();
        println!("{name}: {:?}", start.elapsed());
    };
    time("first");
    std::thread::sleep(Duration::from_secs(3));
    setup.write("d1/f1", "x");
    time("right after the first, one change");
    std::thread::sleep(Duration::from_secs(3));
    setup.write("d1/f1", "y");
    time("one change");
    time("no change");
}
