use super::*;
use crate::history::{Excluded, Reason};
use tempfile::TempDir;

fn setup() -> (TempDir, TempDir, History) {
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let history = History::open(data.path(), project.path(), 1000).unwrap();
    (project, data, history)
}

fn is_empty(dir: &TempDir) -> bool {
    fs::read_dir(dir.path()).unwrap().next().is_none()
}

#[test]
fn looking_at_a_project_leaves_nothing_behind() {
    let (project, data, history) = setup();
    assert!(!history.is_on());
    assert!(history.versions().unwrap().is_empty());
    assert!(history.preview().unwrap().is_empty());
    history.delete().unwrap();
    assert!(is_empty(&project) && is_empty(&data));
}

#[test]
fn turning_on_adds_an_ignore_file() {
    let (project, _data, history) = setup();
    history.turn_on().unwrap();
    assert!(history.is_on());
    let path = project.path().join(".gitignore");
    assert_eq!(fs::read_to_string(&path).unwrap(), DEFAULT_IGNORE);

    // The user's own changes stay.
    fs::write(&path, "mine").unwrap();
    history.turn_off().unwrap();
    assert!(!history.is_on());
    history.turn_on().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "mine");
}

#[test]
fn turning_off_or_deleting_keeps_the_rest() {
    let (_project, _data, history) = setup();
    history.turn_on().unwrap();
    history.save(Reason::Manual, "").unwrap();
    history.turn_off().unwrap();
    assert_eq!(history.versions().unwrap().len(), 1);
    history.turn_on().unwrap();
    history.delete().unwrap();
    assert!(history.is_on());
    assert!(history.versions().unwrap().is_empty());
}

#[test]
fn projects_that_use_git_are_not_touched() {
    let (project, data, history) = setup();
    fs::create_dir(project.path().join(".git")).unwrap();
    fs::write(project.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    assert!(matches!(history.turn_on(), Err(HistoryError::UsesGit)));
    assert!(!has_ignore_file(project.path()));
    assert!(is_empty(&data));
}

/// The list shown before choosing must be the one that applies afterwards.
#[test]
fn preview_equals_the_first_version() {
    let (project, _data, history) = setup();
    for path in [
        "node_modules/a/b.js",
        "~$Report.docx",
        "Report.docx",
        "sub/Thumbs.db",
    ] {
        let path = project.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x").unwrap();
    }
    fs::write(project.path().join("film.mp4"), vec![0; 2000]).unwrap();
    let preview = history.preview().unwrap();
    assert_eq!(preview.len(), 4);
    let large: Vec<_> = preview
        .iter()
        .filter(|item| item.reason == Excluded::TooLarge)
        .collect();
    assert_eq!(large[0].path.0, Path::new("film.mp4"));
    history.turn_on().unwrap();
    assert_eq!(
        history.save(Reason::Manual, "").unwrap().not_included,
        preview
    );

    // An ignore file of the user replaces the default one.
    fs::write(project.path().join(".gitignore"), "").unwrap();
    assert_eq!(history.preview().unwrap().len(), 1);
}

#[test]
fn settings_are_kept_in_range() {
    let data = tempfile::tempdir().unwrap();
    let load = || HistorySettings::load(data.path()).max_file;
    assert_eq!(load(), 50 * MB);
    HistorySettings { max_file: 10 * MB }
        .save(data.path())
        .unwrap();
    assert_eq!(load(), 10 * MB);
    HistorySettings { max_file: u64::MAX }
        .save(data.path())
        .unwrap();
    assert_eq!(load(), 200 * MB);
    fs::write(data.path().join(SETTINGS_FILE), "?").unwrap();
    assert_eq!(load(), 50 * MB);
}
