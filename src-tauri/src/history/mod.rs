//! The history of a project that does not use Git: versions of its files, kept
//! outside the project in a Git repository of Farledge's own. See
//! `docs/history.md`.

mod scan;
mod store;

pub use scan::{Excluded, NotIncluded};
pub use store::{
    uses_git, Content, File, History, HistoryError, Keep, Reason, Removed, Saved, Version,
};
