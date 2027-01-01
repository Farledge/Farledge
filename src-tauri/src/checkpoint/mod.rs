//! Checkpoints: saved versions of a project's files, kept outside the project.
//! See `docs/checkpoints.md`. Restoring into the project is not implemented yet.

mod manifest;
mod platform;
mod scan;
mod service;
mod store;

pub use manifest::{
    Entry, EntryKind, Manifest, NotProtected, Protection, RelPath, SavedFile, SkipReason, Skipped,
    Stamp,
};
pub use service::{CheckpointError, CheckpointService, CleanupReport, Limits};
pub use store::{CopyStore, SaveError, Saved, SnapshotStore};
