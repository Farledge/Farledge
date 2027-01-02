//! The history of a project that does not use Git: versions of its files, kept
//! outside the project in a Git repository of Farledge's own. See
//! `docs/history.md`.

mod data_folder;
mod project;
mod restore;
mod scan;
mod store;

pub use data_folder::{Candidate, DataFolder, HistorySettings, Switch, Warning};
pub use project::has_ignore_file;
pub use restore::{
    Blocked, Difference, Outcome, Plan, Recovery, RestoreReport, Step, VersionChanges,
};
pub use scan::{Excluded, NotIncluded};
pub use store::{
    uses_git, Content, File, History, HistoryError, Keep, Reason, Removed, Saved, Version,
};
