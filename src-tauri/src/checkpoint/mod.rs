//! Checkpoints: saved versions of a project's files, kept outside the project.
//! See `docs/checkpoints.md`. Not connected to the app yet.

mod manifest;
mod platform;
mod restore;
mod scan;
mod service;
mod store;

pub use manifest::{
    Entry, EntryKind, Manifest, NotProtected, Protection, RelPath, SavedFile, SkipReason, Skipped,
    Stamp,
};
pub use restore::{
    Action, Blocked, Outcome, Recovery, RestorePlan, RestoreReport, Step, Unprotected,
};
pub use service::{CheckpointError, CheckpointService, CleanupReport, Limits};
pub use store::{CopyStore, SaveError, Saved, SnapshotStore};
