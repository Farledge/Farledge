# Checkpoints and Restore

Status: **step 1 of the plan (the store) is implemented** in `src-tauri/src/checkpoint/`. It is not connected to the app yet, and nothing can be restored into a project.

## Why

People will let agents change real files: contracts, spreadsheets, images, notes. Most of them do not use Git, so once a file changes, the old version is gone. Farledge needs its own "before", for two reasons:

- **Undo**: put files back the way they were.
- **Compare**: show what changed, in each file type's own form.

## Goals

- Work for any file type, in any folder, without Git.
- Handle large files without long waits or wasted space where the filesystem allows it.
- Keep Farledge fully usable when no storage method works.
- Always tell the user which files are not protected, and why.

## Non-goals

- Backup. Checkpoints live on the same computer and are removed over time.
- Undoing anything outside the project folder: other folders, sent emails, web actions, databases on a server.
- Proving who changed a file. The watcher cannot tell, so the UI says "changed during this task", never "changed by the agent".
- Third-party storage plugins.

## Overview

```
Checkpoint service (one, shared)
  scan, manifest, restore, conflicts, limits, cleanup
        │
        ▼
Storage methods (swappable, chosen per file)
  clone  │  copy  │  later: chunks
```

Both layers live in Rust. The safety rules exist once, in the service. A storage method only saves bytes and gives them back.

## Storage methods

```rust
trait SnapshotStore: Send + Sync {
    /// Stable name recorded in manifests, e.g. "copy-v1".
    fn id(&self) -> &'static str;
    /// Whether the size limits apply.
    fn is_full_copy(&self) -> bool;
    /// Takes an open file, so a path swapped for a link cannot redirect it.
    fn save(&self, source: &File, size: u64) -> Result<Saved, SaveError>;
    fn contains(&self, blob: &str, size: u64) -> bool;
    /// Write to a new temporary file. Never touches the user's file.
    fn restore_to(&self, blob: &str, temp: &Path) -> io::Result<()>;
    /// Delete everything except these blobs.
    fn sweep(&self, keep: &HashSet<String>) -> io::Result<()>;
}
```

| Method | How | Works on | Cost |
|---|---|---|---|
| `clone-v1` | Filesystem copy-on-write | APFS, Btrfs, some XFS; ReFS / Dev Drive later | Almost none until the file changes |
| `copy-v1` | Full copy | Everywhere | Time and space equal to the file |
| `chunks-v1` (later) | Content-defined chunks, as used by backup tools | Everywhere | Reads the whole file, stores only new parts |

Rules:

1. **Choose per file.** Try `clone`, then `copy` if the file fits the limits, otherwise mark it not protected. One project can span several volumes.
2. **Try, don't guess.** `save` answers "unsupported" and the next method gets its turn. Support is never derived from the OS or filesystem name, so no separate probe is needed.
3. **Clone explicitly.** `std::fs::copy` already clones on some systems, but does not say whether it did. We need to know, because size limits apply only to real copies. Use `clonefile` on macOS and `FICLONE` on Linux; `libc` is already a dependency on both.
4. **Never use hard links.** An in-place edit would change the saved version too.
5. **Keep old readers.** A manifest names the method for each file, so reading code stays for as long as checkpoints using it can exist.

## Where data lives

```
<app_data_dir>/checkpoints/<project id>/
  lock
  manifests/<checkpoint id>.json
  blobs/<method>/...
  restore.json        only while a restore is running
```

- The directory is readable only by the user (`0700` on Unix). Saved copies may hold private data.
- It is outside the project, so an agent working in the project does not normally come across it. This is not a security boundary: an agent with full user permissions can still reach it.
- Clones only work within one volume. For a project on another volume, such as an external drive, v1 falls back to `copy`, so the copy limits apply there.
- Files such as `.env` are saved like any other. Skipping them would make undo unreliable, and the folder is private to the user.
- Checkpoints belong to a project. A task ID can be added to the manifest once tasks exist.

## Manifest

One record per entry:

| Field | Notes |
|---|---|
| Relative path | Stored without loss, including names that are not valid UTF-8 |
| Kind | File, directory, or symlink (target saved as text, never followed) |
| Size, modified time, change time, file ID | Used to find changes cheaply. Windows has only size and modified time |
| Permissions | Unix mode bits, and read-only |
| Method and blob | Missing when not protected |
| Content hash | BLAKE3, see below |
| Not protected reason | Too large, no space, unreadable, online only, kept changing |

The existing `content_version` in `fs.rs` is only meant for comparisons within one app run, so manifests need a stable hash. `copy` computes it while copying. `clone` does not read the file, so the hash is computed afterwards, in the background, from the saved clone.

The manifest is written last, to a temporary file and then renamed. **A checkpoint without a manifest does not exist**, and its blobs are cleaned up later.

## Creating a checkpoint

1. Scan the project.
2. Reuse the previous blob when all recorded times, the size and the file ID match. Files modified around the time of the previous checkpoint are saved again, because their timestamps cannot be trusted.
3. Save the rest, smallest first, so limits leave out as few files as possible. Compare metadata before and after each file; if it changed meanwhile, retry, then mark it "kept changing".
4. Write the manifest.

A checkpoint is not a single frozen moment: a file changed during the scan may be captured before or after that change. Each file is checked for consistency, the set may not be consistent. The per-file check relies on timestamps, so it can miss a write on filesystems with very coarse ones, such as FAT.

When Farledge launches the agent, **the agent starts only after the checkpoint finishes**. Farledge cannot enforce this for agents started in a terminal, so the UI offers **Save checkpoint** there.

### What gets skipped

The watcher's ignore list must not be reused. It contains names like `dist`, `target` and `coverage`, which are harmless to skip for screen updates but could be someone's real work folder.

- Skip `node_modules` and `__pycache__` by name.
- Skip other tool folders only when a file inside confirms what they are: `CACHEDIR.TAG` (written by Cargo, pytest, mypy and ruff) or `pyvenv.cfg` (Python environments).
- Skip `.git`. Restore brings back working files, not commits, branches or the index.
- List every skipped folder in the protection summary.
- Do not trigger downloads for online-only cloud files. Mark them not protected.

## Finding changes

Compare the folder with the manifest using size, time and file ID, then confirm by content where both versions are available. The result is **added, edited, deleted or moved**. A move is reported only when the content matches; otherwise it is a delete and an add.

For files without a saved version, we can still say they changed, but cannot show or restore the old contents.

## Restoring

The user can restore one file or everything in a checkpoint.

1. **List what will happen**, including files that cannot be restored.
2. **Check for later edits.** If a file changed since the list was shown, ask again. Open tabs with unsaved edits count as conflicts.
3. **Save a checkpoint of the current state**, so the restore can be undone. If an affected file cannot be saved, stop and ask.
4. **Write `restore.json`** with the planned steps.
5. For each file, restore to a temporary file beside the target, **check its size and hash**, then swap it in.
6. Move files added since the checkpoint to the **system trash**. Never delete them permanently.
7. Remove `restore.json` and report the result for every file.

Swapping is atomic per file, not for the whole set. If Farledge stops halfway, the next start finds `restore.json` and offers to finish or undo.

### Gaps in the current code

- `try_replace` and `write_in_place` in `fs.rs` take the whole content in memory. Restore needs versions that stream from a file. The handling of hard links, ACLs and ownership should be shared, not copied.
- `trash_entry_impl` uses the trash only on macOS. On Windows and Linux it deletes permanently. **Until real trash support exists there, restore must leave added files in place and say so.**

## When nothing works

Viewing, editing, notes, terminals and agents keep working. What changes:

- Restore is disabled, with the reason shown.
- Changes are still listed from size and time.
- Compare works only where another "before" exists, such as Git.
- Before starting an agent, Farledge asks once per project: **"Changes in this folder can't be undone. Continue?"**

Partly protected is the common case, so the summary is specific: "1,204 files protected, 2 not protected", with the list one click away. **Protection must never fail silently.**

## Limits and cleanup

Starting values, to be tuned on real folders:

| Limit | Value | Applies to |
|---|---|---|
| Largest file | 50 MB | `copy` only |
| Total size per project | 5 GB | `copy` only |
| Free disk space kept | 10% or 10 GB, whichever is smaller | All methods |
| Age | 30 days, since saved copies can hold private data | All methods |

- When a project reaches its total size, remove the oldest checkpoints first. Low disk space does not remove any: new files are marked not protected instead. Never remove one that belongs to a running task or an unfinished restore.
- Delete a blob only when no manifest, and no checkpoint being created, refers to it. While any manifest is unreadable, delete none.
- Clones start out free, but hold on to old data as files change. They count toward the free space rule.
- Use one lock per project, because several windows, or two copies of the app, can open the same folder.
- Settings shows the space used and a **Clear checkpoints** button.

## Testing

All of these run as Rust unit tests on temporary folders:

- Byte-for-byte round trip for each method, including empty, large and sparse files.
- Every method passes the same shared test suite.
- A stop at each step of create and restore, then recovery.
- Full disk, unreadable files, and files that change while being saved.
- Symlinks, hard links, read-only files, unusual names, and names that differ only by case.
- A damaged blob is detected and never replaces the user's file.
- Cleanup never removes a blob that is still referenced.

Clone tests need a filesystem that supports cloning. Where it is missing they must report as skipped, not passed.

## Plan

1. **Store** (done): the trait, `copy-v1`, manifests, create, cleanup.
2. **Restore**: streaming replace, recovery, conflict checks, trash on Windows and Linux.
3. **Clone**: `clone-v1` on macOS, then Linux.
4. **UI**: Save checkpoint, protection summary, What changed, Restore.
5. **Compare**: before/after views for Markdown, tables and images.
6. **Later**: agent launch integration, `chunks-v1`, ReFS cloning.

Steps 1 and 2 come before any UI. `copy` comes before `clone` because every platform needs it, and it is the simplest way to prove the safety rules.

## Decisions

1. **External drives** use plain copies in v1. Clones would need a hidden folder on the drive.
2. **Secrets** such as `.env` are saved.
3. **Checkpoints belong to a project**, with an optional task ID added later.
4. **Checkpoints expire after 30 days**, in addition to the size limit.

## Open questions

1. Creating a checkpoint cannot be cancelled and reports no progress yet. Both are needed before the UI.
2. Cleanup runs after each new checkpoint. It must also run at startup, or checkpoints of projects that are no longer used never expire.
