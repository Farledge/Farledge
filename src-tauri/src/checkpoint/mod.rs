//! Checkpoints: saved versions of a project's files, kept outside the project.
//! See `docs/checkpoints.md`.

mod control;
mod follow;
mod manifest;
pub(crate) mod platform;
pub(crate) mod put;
mod restore;
pub(crate) mod scan;
mod service;
mod settings;
mod store;

pub use control::{Control, Phase, Progress};
pub use follow::Follower;
pub use manifest::{
    Entry, EntryKind, Manifest, NotProtected, Origin, Protection, RelPath, SavedFile, SkipReason,
    Skipped, Stamp,
};
pub use restore::{
    Action, Blocked, Change, Outcome, Recovery, RestorePlan, RestoreReport, Step, Unprotected,
};
pub use service::{cleanup_all, CheckpointError, CheckpointService, CleanupReport, Limits};
pub(crate) use service::{name_with_label, project_id, write_atomic};
pub use settings::{ProjectSettings, Settings};
pub use store::{CopyStore, SaveError, Saved, SnapshotStore};
