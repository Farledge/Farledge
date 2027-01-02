# Checkpoints and Restore

Status: **the store, restore, settings and a first UI are implemented.** The Rust core is in `src-tauri/src/checkpoint/`, its commands in `src-tauri/src/commands/checkpoints.rs`, the UI in `src/plugins/checkpoints/`, and the comparison in `src/plugins/compare/`. Checkpoints are only made when the user asks for one, or before a restore. While a project is open, later checkpoints look only at what changed. Reading from Git and clones are planned, see [Plan](#plan).

## Why

People will let agents change real files: contracts, spreadsheets, images, notes. Most of them do not use Git, so once a file changes, the old version is gone. Farledge needs its own "before", for two reasons:

- **Undo**: put files back the way they were.
- **Compare**: show what changed, in each file type's own form.

## Goals

- Work for any file type, in any folder, without Git. Where a Git repository exists, use it to save time and space.
- Save only what changed. Scanning the whole project is for the first checkpoint and for when changes may have been missed.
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
  git (read only)  │  clone  │  copy  │  later: chunks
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
| `git-v1` (planned) | Reads the version the project's Git repository already has | Committed, unchanged files | Nothing is copied |
| `clone-v1` (planned) | Filesystem copy-on-write | APFS, Btrfs, some XFS; ReFS / Dev Drive later | Almost none until the file changes |
| `copy-v1` | Full copy | Everywhere | Time and space equal to the file |
| `chunks-v1` (later) | Content-defined chunks, as used by backup tools | Everywhere | Reads the whole file, stores only new parts |

Rules:

1. **Choose per file.** Use `git` if the repository has exactly this version, then try `clone`, then `copy` if the file fits the limits, otherwise mark it not protected. One project can span several volumes.
2. **Try, don't guess.** `save` answers "unsupported" and the next method gets its turn. Support is never derived from the OS or filesystem name, so no separate probe is needed.
3. **Clone explicitly.** `std::fs::copy` already clones on some systems, but does not say whether it did. We need to know, because size limits apply only to real copies. Use `clonefile` on macOS and `FICLONE` on Linux; `libc` is already a dependency on both.
4. **Never use hard links.** An in-place edit would change the saved version too.
5. **Keep old readers.** A manifest names the method for each file, so reading code stays for as long as checkpoints using it can exist.

### Reading from Git

Most files in a Git project are committed and unchanged, so copying them again wastes time and space. What decides is whether Git has the file, not how big it is:

| File | Saved version comes from |
|---|---|
| Committed and unchanged, any size | Git |
| Edited, new, staged only, or ignored | `clone` or `copy` |
| In a folder without Git | `clone` or `copy` |

- **Checkpoints never depend on Git.** It only makes them cheaper. Any doubt or error means `clone` or `copy`.
- **Never write to the repository**: no objects, refs, index updates or hidden repository of our own. Never run its hooks or filters.
- **Git does not have to be installed.** The planned library is [gitoxide](https://github.com/GitoxideLabs/gitoxide) (`gix`), written in Rust and built into the app, with only the features for reading. `git2` is the fallback choice.
- A file counts as unchanged when its times and size match the Git index and the index matches the current commit. If its times are too recent to trust, compare the contents.
- Git must hold exactly the bytes on disk. Files that Git LFS, a filter or line ending conversion changes on checkout use `clone` or `copy`. So do objects missing from a shallow or partial clone, and files in nested repositories and submodules.
- The manifest records the Git object ID instead of the BLAKE3 hash. It serves the same purpose: the contents are checked against it before they are shown or restored.
- Git can delete an old object, for example some time after an amended commit or a rebase. That version can then no longer be restored, so the protection summary and the list before a restore check that the objects still exist.

Restoring works the same for every method: the Git reader writes the old version to a temporary file, and the normal restore code checks it and swaps it in. Restore never runs `git checkout`, `reset` or `stash`, because those could change the user's branch or staged files.

`save` only receives an open file, so it cannot look up a Git object. The service asks the Git reader first, by path, and calls `save` only if that finds nothing. Cleanup never touches Git objects, and they do not count toward the size limits.

### Projects that use Git

Git keeps the history the user chooses to record. Checkpoints are temporary undo, and cover what Git does not: uncommitted edits, new files and ignored files.

- Never commit, stash or create a branch for the user.
- The Git panel keeps using the installed `git` program, so that SSH keys, signing and the user's settings work. `gix` is only for checkpoints.
- Each manifest records the current branch and commit (planned). If they differ when comparing or restoring, say: "The branch or commit changed since this checkpoint. Restoring files won't undo that."

### Workspaces

A workspace is only a set of projects that are open together. Checkpoints belong to each project, never to the workspace: an unpinned workspace is replaced by another one when a folder is added, and only the 12 most recent are kept.

- A task in several projects makes one checkpoint in each, see [agent.md](agent.md#several-projects).
- Restoring several projects is one restore for each, with its own list, conflict checks and `restore.json`. It is not all-or-nothing, so the result is reported per project.
- If one project is inside another, a task uses only the outer one, so that files are not saved or restored twice. Folders the outer one skips stay unprotected, and are listed as such.

## Where data lives

```
<app_data_dir>/checkpoints/<project id>/
  lock
  settings.json       this project's settings
  manifests/<checkpoint id>.json
  blobs/<method>/...
  restore.json        only while a restore is running
  opened/             copies of earlier versions opened in other apps
<app_data_dir>/checkpoints/settings.json
                      settings for all projects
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
| Content hash | BLAKE3, see below. For `git-v1`, the Git object ID |
| Not protected reason | Too large, no space, unreadable, online only, kept changing |

Each manifest also records why it was made: by the user, before a restore, or (planned) for an agent's task.

The existing `content_version` in `fs.rs` is only meant for comparisons within one app run, so manifests need a stable hash. `copy` computes it while copying. `clone` does not read the file, so the hash is computed afterwards, in the background, from the saved clone.

The manifest is written last, to a temporary file and then renamed. **A checkpoint without a manifest does not exist**, and its blobs are cleaned up later.

## Creating a checkpoint

This is the first checkpoint after a project is opened. Later ones look only at what changed, see [Following changes](#following-changes).

1. Scan the project.
2. Reuse the previous blob when all recorded times, the size and the file ID match. Files modified around the time of the previous checkpoint are saved again, because their timestamps cannot be trusted.
3. Save the rest, smallest first, so limits leave out as few files as possible. Compare metadata before and after each file; if it changed meanwhile, retry, then mark it "kept changing".
4. Write the manifest.

A checkpoint is not a single frozen moment: a file changed during the scan may be captured before or after that change. Each file is checked for consistency, the set may not be consistent. The per-file check relies on timestamps, so it can miss a write on filesystems with very coarse ones, such as FAT.

### Following changes

With an agent, a checkpoint is needed before every message, and a full scan each time would be too slow in large projects. Instead:

1. **Start following, then scan once** for a complete first checkpoint. In this order, changes made during the scan are not missed.
2. **Collect the paths that change** while the project is open.
3. **When the agent finishes** (planned), check and save only those paths. This is also the starting point for the next message.
4. **When the user sends a message** (planned), check and save only what changed since then. If nothing did, use the same checkpoint again.

The code is in `follow.rs`, and `rescan` in `scan.rs`. Following starts with the first checkpoint and ends when no window has the project open. **Save checkpoint** already uses it. The checkpoint before a restore and the list of changes still scan everything.

Each checkpoint still has a complete manifest: unchanged entries are taken from the previous one. Restore, compare and cleanup therefore work as before.

- An event only says where to look. What happened is read from the disk, as in a scan. For a folder that was added or moved, scan that folder.
- Events arrive with a delay, so wait until there were none for 0.1 seconds, and at most 1 second, before saving. This cannot rule out that a change made by another program in the last moment is missed. It is then found with its next event or the next scan.
- Following needs its own list of folders. It uses the rules in [What gets skipped](#what-gets-skipped), not the ignore list of the existing watcher, or changes in `dist` would be missed without notice.
- On Linux, writes through mapped memory are only noticed when the file is closed.
- On Linux, following uses at most half of the watches the system allows, because other programs need them too.
- Such a manifest records when the last full scan was. Timestamps are trusted only for files older than that.

**Scan again**, comparing metadata and saving only what differs:

| When | What |
|---|---|
| The project was closed since the last checkpoint | Everything, in the background when the Agent view opens |
| The system reports lost events | Everything |
| Some folders cannot be followed, for example because Linux has run out of watches | Only those folders, before and after each task |
| The drive reports no changes, as some network drives do | Everything, before and after each task |
| Windows, for now: `notify` 8 does not tell when events were lost. Version 9 does, but needs Rust 1.91 | Everything, before and after each task |
| Folders to skip were changed in the settings, or the project folder was replaced | Everything |

When saving takes longer because of the drive or the system, say why (planned).

Measured on Linux with one small file changed and about 20 older checkpoints, including the 0.1 seconds of waiting:

| Files in the project | First checkpoint | Full scan | Only changes |
|---|---|---|---|
| 1,000 | 0.3 s | 0.14 s | 0.13 s |
| 10,000 | 2.4 s | 1.5 s | 0.24 s |
| 50,000 | 14 s | 7.9 s | 0.75 s |

When Farledge launches the agent, **it sends the message only after the checkpoint finishes**, unless the user chooses to continue without one. Normally this takes only a moment; the first time, show the progress. Farledge cannot enforce this for agents started in a terminal, so the UI offers **Save checkpoint** there.

### Progress and cancelling

Long operations report their phase, items and bytes, at most ten times a second. They can be cancelled between two files:

- **Creating**: no checkpoint is made, and what was saved so far is deleted. Older checkpoints that were already removed to stay within the size limit do not come back.
- **Restoring, before the first file**: nothing in the project has changed.
- **Restoring, after that**: handled like an interruption, so the user can finish, undo or dismiss it. See below.

### What gets skipped

The watcher's ignore list must not be reused. It contains names like `dist`, `target` and `coverage`, which are harmless to skip for screen updates but could be someone's real work folder.

- Skip `node_modules` and `__pycache__` by name.
- Skip other tool folders only when a file inside confirms what they are: `CACHEDIR.TAG` (written by Cargo, pytest, mypy and ruff) or `pyvenv.cfg` (Python environments).
- Skip folders the user chose in the settings. Their older saved versions stay usable.
- Skip `.git`. Restore brings back working files, not commits, branches or the index.
- List every skipped folder in the protection summary.
- Do not trigger downloads for online-only cloud files. Mark them not protected.

## Finding changes

Compare the folder with the manifest using size, time and file ID, then confirm by content where both versions are available. The result is **added, edited or deleted**, plus permission changes. A move shows up as a delete and an add; recognizing moves by content belongs to the "What changed" view.

Anything inside a folder the checkpoint skipped or could not list is unknown, not "added". On filesystems that ignore case, a file renamed from `a.txt` to `A.txt` is still the same file, not an added one.

For files without a saved version, we can still say they changed, but cannot show or restore the old contents.

## Comparing

Clicking a changed file opens a tab with the version from the checkpoint and the current one. It follows changes to the file on disk. Unsaved edits are not included.

| Files | View |
|---|---|
| Markdown | Both versions rendered side by side, changed blocks marked, scrolling together |
| CSV, TSV | One table with changed cells, rows and columns marked. Two wide tables would not fit side by side |
| Images | Side by side, with dimensions and size |
| SVG | As images, or as text |
| Other text | The same text comparison as for Git, also available for Markdown, tables and SVG |
| Everything else | States what each side is, such as its size, or why it has no saved version |

- Saved versions are checked against their hash before they are shown.
- Limits are those of the normal viewers: 5 MB for text, 20 MB for images. Very long Markdown and tables open as text.
- If only line endings differ, the tab says so instead of marking every line.
- In tables, the first row is taken as column names. Rows are matched by their contents, so an inserted row does not make all later ones look changed.

Word, Excel, PDF, audio and video have no comparison view yet. That would need a way to extract their contents.

### Open earlier version

This works for every saved file. It opens the version from the checkpoint with its default app.

- The app gets a verified copy in Farledge's own folder, never the saved version itself. The copy is read-only, because edits to it would be lost.
- The date is part of the name, as in `Report (2027-01-31 09.05).docx`. Excel cannot open two workbooks with the same name, and people need to tell the versions apart.
- Copies can hold private data. The cleanup at startup removes those older than a day, and **Clear checkpoints** removes all of them.
- On Linux, apps installed as Snap or Flatpak may not be allowed to read Farledge's folder.

## Restoring

The user can restore one file or everything in a checkpoint.

1. **List what will happen**, including files that cannot be restored and why.
2. **Save a checkpoint of the current state**, so the restore can be undone.
3. **Check every affected file.** If one changed since the list was made, or its current version could not be saved, nothing is restored and the checkpoint from step 2 is removed again. The user can choose to overwrite files that could not be saved; this covers only the files they were shown.
4. **Write `restore.json`** with the affected paths.
5. For each file, copy the saved version to Farledge's own folder and **check its size and hash**. Look at the target once more, and skip it if it changed. Then swap the file in.
6. Move files added since the checkpoint to the **system trash**. Never delete them permanently.
7. Remove `restore.json` and report the result for every file.

Rules for writing into the project:

- Never write through a folder that has become a link, because it could lead outside the project.
- Never replace a folder with a file, or a file with a folder. Report it instead.
- Replacing a file uses the same code as saving in the editor, which keeps owner, ACLs and hard links. Files with hard links or ACLs are overwritten in place, so those are not swapped atomically.
- Restored files get a new modified time, so that other programs notice the change.

Between the last look at a file and the swap there is a very short moment in which another program's change could still be replaced. It is not in the checkpoint either. Editors have the same gap.

### After an interruption

Swapping is atomic per file, not for the whole set. If Farledge stops halfway, `restore.json` is still there and the app can offer to **finish**, **undo** or **dismiss**. Finishing and undoing are ordinary restores of the affected paths, so they show a list and save the current state first. The checkpoints they need are never removed, and no other restore can start until this is settled.

### Trash

Only macOS has trash support in Farledge. On Windows and Linux, **added files are left in place and reported**. The common Rust package for this, `trash`, is marked as unmaintained, so supporting those systems needs its own decision.

### For the UI

- The list of changes stays in Rust. The UI refers to its items by number, so exactly what was listed is restored.
- Open tabs with unsaved edits count as conflicts: the restore does not start until they are saved or discarded. The backend cannot see them, and a window cannot see the tabs of other windows. There, the editor's own check for changed files protects the edits.
- **Save checkpoint** says when open tabs have unsaved edits, because only files on disk are saved.
- Show failed, untouched and left-in-place files after every restore, not only a success message.
- Mark the list as out of date when files change, instead of comparing again by itself. Agents can change files all the time.
- An interrupted restore opens the Checkpoints view and stays visible in the status bar until it is settled.

## When nothing works

Viewing, editing, notes, terminals and agents keep working. What changes:

- Restore is disabled, with the reason shown.
- Changes are still listed from size and time.
- Compare works only where another "before" exists, such as Git.
- Before starting an agent, Farledge asks once per project: **"Changes in this folder can't be undone. Continue?"**

Partly protected is the common case, so the summary is specific: "1,204 files protected, 2 not protected", with the list one click away. **Protection must never fail silently.**

## Limits and cleanup

Starting values, to be tuned on real folders. All but the free space can be changed in the settings:

| Limit | Default | Applies to |
|---|---|---|
| Largest file | 50 MB | `copy` only |
| Total size per project | 5 GB | `copy` only |
| Free disk space kept | 10% or 10 GB, whichever is smaller | All methods |
| Age | 30 days, since saved copies can hold private data | All methods |

- When a project reaches its total size, remove the oldest checkpoints first. Low disk space does not remove any: new files are marked not protected instead. Never remove one that belongs to a running task or an unfinished restore.
- Delete a blob only when no manifest, and no checkpoint being created, refers to it. While any manifest is unreadable, delete none. Unreadable manifests expire like others, based on the time in their ID.
- Clean up after each new checkpoint, and for all projects when the app starts. Otherwise checkpoints of projects that are never opened again would not expire. An interrupted restore keeps the checkpoints it needs until it is settled.
- Clones start out free, but hold on to old data as files change. They count toward the free space rule.
- Use one lock per project, because several windows, or two copies of the app, can open the same folder.

## Settings

| Setting | Choices | For |
|---|---|---|
| Use checkpoints | On, off | The app, and each project |
| Keep for | 7, 30 or 90 days | The app |
| Space per project | 1, 5, 20 or 50 GB | The app |
| Largest file | 50 MB, 200 MB, 1 GB or 4 GB | The app |
| Folders to skip | Any folder inside the project | Each project |

Each project also shows the space it uses, with a **Clear checkpoints** button.

- Turning checkpoints off stops new ones. Existing ones stay usable until they expire or are cleared. A restore still saves the current state first, because it must be possible to undo it.
- Rust stores these settings, not the webview like other settings, because the cleanup at startup needs them. If the file cannot be read, checkpoints are kept for the longest time instead of the default, so that nothing is deleted early.
- **Reset defaults** leaves them alone, and a shorter **Keep for** asks first, because both could delete checkpoints.
- The storage method and the free space reserve are not settings. The app can pick the best method for each disk, and the reserve keeps the disk from filling up.
- Restoring has no settings either. What to restore, and whether to overwrite something that cannot be undone, is asked each time.

## Testing

All of these run as Rust unit tests on temporary folders:

- Byte-for-byte round trip for each method, including empty, large and sparse files.
- Every method passes the same shared test suite.
- A stop at each step of create and restore, then recovery.
- Full disk, unreadable files, and files that change while being saved.
- Symlinks, hard links, read-only files, unusual names, and names that differ only by case.
- A damaged blob is detected and never replaces the user's file.
- Following changes gives the same manifest as a full scan after creating, editing, moving and deleting files and folders, including in `dist`, and during the first scan.
- Lost events and folders that cannot be followed lead to a new scan.
- Git: unchanged, edited, staged, ignored, LFS and converted files, and a deleted object. The repository is the same byte for byte afterwards.
- A commit or a branch switch after the checkpoint is reported, and restoring leaves the branch, commit and index alone.
- Cleanup never removes a blob that is still referenced.

Clone tests need a filesystem that supports cloning. Where it is missing they must report as skipped, not passed.

## Plan

1. **Store** (done): the trait, `copy-v1`, manifests, create, cleanup.
2. **Restore** (done): streaming replace, recovery, conflict checks, trash on macOS.
3. **Progress, cancelling and startup cleanup** (done).
4. **Following changes** (done; tested on Linux, not yet on macOS; Windows still scans): save only what changed.
5. **Reading from Git**: `git-v1`. First a small test of how much `gix` adds to the app, and whether it recognizes LFS and converted files.
6. **Clone**: `clone-v1` on macOS, then Linux.
7. **UI** (first version done): Save checkpoint, protection summary, What changed, Restore, settings. Still missing: asking before an agent starts in a folder that is not protected.
8. **Compare** (done for text, Markdown, tables and images): before and after views. Office documents and PDF are still open.
9. **Later**: `chunks-v1`, ReFS cloning.

Steps 1 and 2 come before any UI. `copy` comes before `clone` because every platform needs it, and it is the simplest way to prove the safety rules. The UI came before `clone` so that checkpoints can be tried out early.

## Decisions

1. **External drives** use plain copies in v1. Clones would need a hidden folder on the drive.
2. **Secrets** such as `.env` are saved.
3. **Checkpoints belong to a project**, with an optional task ID added later.
4. **Checkpoints expire after 30 days** unless the user picks another time, in addition to the size limit.
5. **No full scan before each message.** Follow changes, and scan only when some may have been missed.
6. **Git is a source, not a requirement.** Farledge reads the project's repository with a built-in library and never writes to it.
7. **Workspaces own no checkpoints.** Each project has its own.

## Open questions

1. How should added files be moved to the trash on Windows and Linux?
2. Is a complete manifest per checkpoint still fine with 100,000 files and many messages a day? If not, store only the differences.
