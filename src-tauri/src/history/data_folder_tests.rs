use super::*;
use crate::history::{History, Reason};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tempfile::TempDir;

struct Setup {
    app: TempDir,
    project: TempDir,
    /// Something like a drive the user wants to use.
    other: TempDir,
}

impl Setup {
    /// With two versions of one project.
    fn new() -> Self {
        let setup = Self {
            app: tempfile::tempdir().unwrap(),
            project: tempfile::tempdir().unwrap(),
            other: tempfile::tempdir().unwrap(),
        };
        setup.history().turn_on().unwrap();
        setup.save("1");
        setup.save("2");
        setup
    }

    fn folder(&self) -> DataFolder {
        DataFolder::new(&self.app.path().canonicalize().unwrap())
    }

    fn history(&self) -> History {
        let current = self.folder().current().unwrap();
        History::open(&current, self.project.path(), 1000).unwrap()
    }

    fn save(&self, text: &str) {
        fs::write(self.project.path().join("a"), text).unwrap();
        assert!(self.history().save(Reason::Manual, "").unwrap().is_new);
    }

    fn count(&self) -> usize {
        self.history().versions().unwrap().len()
    }

    fn other(&self) -> PathBuf {
        self.other.path().canonicalize().unwrap()
    }

    fn check(&self, path: &Path) -> Result<Candidate> {
        self.folder().check(Some(path), &[])
    }

    fn move_to(&self, path: &Path) -> Result<Option<PathBuf>> {
        let to = self.check(path)?;
        self.folder().switch(&to, Switch::Move, &Control::default())
    }
}

fn is_unsuitable<T>(result: Result<T>) -> bool {
    matches!(result, Err(HistoryError::UnsuitableFolder(_)))
}

#[test]
fn moves_everything_there_and_back() {
    let setup = Setup::new();
    let versions = setup.history().versions().unwrap();
    assert_eq!(setup.move_to(&setup.other()).unwrap(), None);
    assert_eq!(setup.folder().current().unwrap(), setup.other());
    assert_eq!(setup.history().versions().unwrap(), versions);
    assert!(setup.history().is_on());
    let file = &setup.history().files(&versions[1].id).unwrap()[1];
    let contents = setup.history().read(&versions[1].id, &file.path).unwrap();
    assert_eq!(contents, b"1");
    assert!(!setup.app.path().join(HISTORY).exists());
    setup.save("3");

    // The chosen folder is left as it was.
    let to = setup.folder().check(None, &[]).unwrap();
    assert!(!to.has_data);
    setup
        .folder()
        .switch(&to, Switch::Move, &Control::default())
        .unwrap();
    assert_eq!(setup.folder().location().unwrap().1, true);
    assert_eq!(setup.count(), 3);
    assert!(!setup.other.path().exists());
}

#[test]
fn a_folder_with_other_files_gets_a_subfolder() {
    let setup = Setup::new();
    fs::write(setup.other().join("photo.jpg"), "x").unwrap();
    setup.move_to(&setup.other()).unwrap();
    assert_eq!(
        setup.folder().current().unwrap(),
        setup.other().join(SUBFOLDER)
    );
    assert_eq!(setup.count(), 2);
    // Choosing either one again is recognized.
    assert!(is_unsuitable(setup.check(&setup.other())));
    assert!(is_unsuitable(setup.check(&setup.other().join(SUBFOLDER))));

    let third = tempfile::tempdir().unwrap();
    fs::create_dir(third.path().join(SUBFOLDER)).unwrap();
    fs::write(third.path().join(SUBFOLDER).join("mine"), "x").unwrap();
    assert!(is_unsuitable(setup.check(third.path())));
}

#[test]
fn a_missing_folder_is_never_replaced() {
    let setup = Setup::new();
    setup.move_to(&setup.other()).unwrap();
    // A drive that is not connected leaves an empty folder.
    let marker = setup.other().join(MARKER);
    let hidden = setup.app.path().join("hidden");
    fs::rename(&marker, &hidden).unwrap();
    let missing = |result| matches!(result, Err(HistoryError::DataFolderMissing(_)));
    assert!(missing(setup.folder().current()));
    let third = tempfile::tempdir().unwrap();
    assert!(missing(setup.move_to(third.path()).map(|_| PathBuf::new())));
    assert!(is_empty(third.path()).unwrap());
    fs::rename(&hidden, &marker).unwrap();
    assert_eq!(setup.count(), 2);

    // The user can start again elsewhere, and come back.
    fs::rename(&marker, &hidden).unwrap();
    let to = setup.check(third.path()).unwrap();
    setup
        .folder()
        .switch(&to, Switch::Leave, &Control::default())
        .unwrap();
    assert_eq!(setup.count(), 0);
    fs::rename(&hidden, &marker).unwrap();
    let to = setup.check(&setup.other()).unwrap();
    assert!(to.has_data);
    setup
        .folder()
        .switch(&to, Switch::Leave, &Control::default())
        .unwrap();
    assert_eq!(setup.count(), 2);
}

#[test]
fn existing_data_is_never_merged_or_overwritten() {
    let setup = Setup::new();
    let second = Setup::new();
    second.move_to(&setup.other()).unwrap();
    let to = setup.check(&setup.other()).unwrap();
    assert!(to.has_data);
    let result = setup
        .folder()
        .switch(&to, Switch::Move, &Control::default());
    assert!(is_unsuitable(result));
    assert_eq!((setup.count(), second.count()), (2, 2));
}

#[test]
fn refuses_folders_in_projects_and_its_own() {
    let setup = Setup::new();
    let inside = setup.project.path().join("sub");
    fs::create_dir(&inside).unwrap();
    assert!(is_unsuitable(setup.check(&inside)));
    let open = [setup.other()];
    assert!(is_unsuitable(
        setup.folder().check(Some(&setup.other()), &open)
    ));
    assert!(is_unsuitable(setup.check(setup.app.path())));
    let own = folders(&setup.app.path().join(HISTORY)).unwrap();
    assert!(is_unsuitable(setup.check(&own[0])));
    assert!(setup.check(&setup.other().join("gone")).is_err());
    assert!(is_empty(&setup.other()).unwrap());
}

#[test]
fn keeps_the_old_folder_when_stopped_or_in_use() {
    let setup = Setup::new();
    let to = setup.check(&setup.other()).unwrap();
    let control = Control::new(Arc::new(AtomicBool::new(true)), |_| {});
    let result = setup.folder().switch(&to, Switch::Move, &control);
    assert!(matches!(result, Err(HistoryError::Cancelled)));
    assert!(is_empty(&setup.other()).unwrap());

    let lock = setup.history().lock().unwrap();
    let result = setup.move_to(&setup.other());
    assert!(matches!(result, Err(HistoryError::Busy)));
    drop(lock);
    assert_eq!(setup.count(), 2);
    setup.move_to(&setup.other()).unwrap();
}

#[test]
fn nothing_is_saved_while_moving_or_into_the_old_folder() {
    let setup = Setup::new();
    let moved = Arc::new(AtomicBool::new(false));
    let flag = moved.clone();
    let history = setup
        .history()
        .while_in_use(move || !flag.load(Ordering::SeqCst));
    fs::write(setup.project.path().join("a"), "3").unwrap();
    let moving = setup.app.path().join(HISTORY).join(MOVING_LOCK);
    let lock = wait_for_lock(&moving).unwrap();
    let result = history.save(Reason::Manual, "");
    assert!(matches!(result, Err(HistoryError::Busy)));
    drop(lock);

    setup.move_to(&setup.other()).unwrap();
    moved.store(true, Ordering::SeqCst);
    let result = history.save(Reason::Manual, "");
    assert!(matches!(result, Err(HistoryError::Busy)));
    assert!(!setup.app.path().join(HISTORY).exists());
}

/// As after a crash, or when another program had a file open.
#[test]
fn leftovers_are_deleted_later_but_never_what_is_in_use() {
    let setup = Setup::new();
    let app = setup.app.path().canonicalize().unwrap();
    let histories = app.join(HISTORY);
    setup.move_to(&setup.other()).unwrap();
    let mark = || {
        let folder = setup.folder();
        folder
            .update(|settings| settings.leftover = Some(app.clone()))
            .unwrap();
    };
    fs::create_dir_all(histories.join("old")).unwrap();
    mark();
    assert_eq!(setup.folder().clean_up(), None);
    assert!(!histories.exists());

    // While the folder in use is missing, the old one could be all there is.
    fs::create_dir_all(histories.join("old")).unwrap();
    mark();
    let marker = setup.other().join(MARKER);
    fs::remove_file(&marker).unwrap();
    setup.folder().clean_up();
    assert!(histories.exists());
    fs::write(&marker, MARKER_TEXT).unwrap();

    // In use again.
    let to = setup.folder().check(None, &[]).unwrap();
    assert!(to.has_data);
    setup
        .folder()
        .switch(&to, Switch::Leave, &Control::default())
        .unwrap();
    setup.folder().clean_up();
    assert!(histories.exists());
}

/// Then the leftover could be the last copy, if the drive is broken.
#[test]
fn leftovers_stay_after_starting_again_elsewhere() {
    let setup = Setup::new();
    let app = setup.app.path().canonicalize().unwrap();
    setup.move_to(&setup.other()).unwrap();
    fs::create_dir_all(app.join(HISTORY).join("old")).unwrap();
    let folder = setup.folder();
    folder
        .update(|settings| settings.leftover = Some(app.clone()))
        .unwrap();
    fs::remove_file(setup.other().join(MARKER)).unwrap();

    let third = tempfile::tempdir().unwrap();
    let to = setup.check(third.path()).unwrap();
    folder
        .switch(&to, Switch::Leave, &Control::default())
        .unwrap();
    setup.save("3");
    assert_eq!(folder.clean_up(), None);
    assert!(app.join(HISTORY).join("old").exists());
}

#[test]
fn warns_about_synced_folders() {
    let synced = Path::new("/home/me/Dropbox/Farledge");
    assert_eq!(warning(synced), Some(Warning::Synced));
}

#[test]
fn settings_are_kept_in_range_and_never_guessed() {
    let setup = Setup::new();
    let folder = setup.folder();
    assert_eq!(folder.settings().unwrap().max_file, 50 * MB);
    setup.move_to(&setup.other()).unwrap();
    assert_eq!(folder.set_max_file(u64::MAX).unwrap().max_file, 200 * MB);
    assert_eq!(folder.current().unwrap(), setup.other());
    fs::write(setup.app.path().join(SETTINGS_FILE), "?").unwrap();
    assert!(folder.current().is_err());
    assert!(folder.set_max_file(10 * MB).is_err());
}
