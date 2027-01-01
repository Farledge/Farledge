//! Checkpoints: saved versions of a project's files, kept outside the project.
//! See `docs/checkpoints.md`. The app only runs the cleanup so far.

mod control;
mod manifest;
mod platform;
mod restore;
mod scan;
mod service;
mod store;

pub use control::{Control, Phase, Progress};
pub use manifest::{
    Entry, EntryKind, Manifest, NotProtected, Protection, RelPath, SavedFile, SkipReason, Skipped,
    Stamp,
};
pub use restore::{
    Action, Blocked, Outcome, Recovery, RestorePlan, RestoreReport, Step, Unprotected,
};
pub use service::{cleanup_all, CheckpointError, CheckpointService, CleanupReport, Limits};
pub use store::{CopyStore, SaveError, Saved, SnapshotStore};
