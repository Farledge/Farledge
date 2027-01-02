# Project History

Status: **all steps of the [plan](#plan) are built.** Agents do not use it yet. Only tested on Linux. History replaces [checkpoints](checkpoints.md), which are turned off.

## Why

People let agents change their files. Those who use Git can already go back. Most people Farledge is for do not use Git, so for them a changed file is gone. Farledge can keep a history for them, without asking them to learn Git.

## Who commits

| Project | Who commits | What Farledge does |
|---|---|---|
| Uses Git | The user only | Shows status and diffs in the Git panel. Never commits, stashes or creates a branch by itself |
| No Git, the user said yes | Farledge | Saves versions with [gix](https://github.com/GitoxideLabs/gitoxide), a Git library built into the app |
| No Git, the user said no | Nobody | No history and no undo |

A project uses Git if it is inside a Git repository, also when the `git` program is not installed.

If the user starts using Git in a project that has a history, Farledge stops saving versions and says so. The versions it has stay usable.

## Non-goals

- Backup. The history is on the same computer, unless the user moves the [data folder](#data-folder).
- Branches, merging, or sharing the history.
- Undoing anything outside the project folder.

## Asking the user

Ask when the user first starts an agent in a project without Git, not when the folder is opened:

> **Keep a history of this folder?**
> Farledge can save versions as you work, so you can undo changes made by agents.
> Not all files are included, for example files over 50 MB. **See what's not included**
> Versions are kept until you delete them, and use space on this computer.
> **Keep history** · Not now

The size shown is the one from the settings.

- The UI says "history" and "version", never "gix" or "commit".
- The answer is remembered for the project and can be changed in the settings.
- After **Keep history**, the first version is saved right away, so the history is useful from the start.
- If the folder has no `.gitignore`, the question says that one will be added.
- After **Not now**, the agent can still be used. The Agent view shows that changes cannot be undone.

## When versions are saved

1. **Before an agent starts**, if anything changed since the last version. This protects the user's own work. The message is sent only after this finishes.
2. **When the agent finishes** and is quiet. This shows what the task changed.

3. **When the user presses Save version**, with or without an agent. A short name is optional. While an agent works, the button is off, because it could catch a half-finished change.

If nothing changed, no version is saved, and **Save version** says so. The message of a version is the start of the user's request, or the name the user gave it. Author and committer are "Farledge", so no Git settings are needed or read.

The first version needs every file and can take a while. Show the progress, and offer **Continue without undo**.

Later versions read only files that may have changed. The change tracking from the checkpoint work already finds them, see [Following changes](checkpoints.md#following-changes). It also lists when a full scan is still needed, which is always the case on Windows for now.

## What is included

Every file type, including Word, Excel and PowerPoint. These matter most to people without Git. Each new version of such a file takes about its full size, because they are already compressed.

Not included:

| What | Shown in "Not included" |
|---|---|
| Files over the size limit | Yes |
| Files that match `.gitignore` | Yes, as folders or patterns where there are many |
| Files that cannot be read, or kept changing while being saved | Yes |
| Online-only cloud files. Farledge does not download them | Yes |
| Folders inside the project that are Git repositories of their own | Yes |
| Empty folders. Git does not store them | No |

**A file must never be left out silently.** See [The History view](#the-history-view).

Symbolic links are saved as links and never followed. Of the permissions, only "executable" is kept.

### Default `.gitignore`

When history is turned on, Farledge creates this file in the project:

```gitignore
# Created by Farledge. Files listed here are not kept in the history.
.DS_Store
Thumbs.db
desktop.ini
~$*
.~lock.*#
node_modules/
__pycache__/
.venv/
```

- It covers system files, lock files of office programs, and folders that tools can recreate.
- `dist`, `build` and `*.tmp` are left out on purpose. They could be someone's work, and ignored files cannot be undone.
- An existing `.gitignore` is used and never changed.
- `.env` files are included. The history is private to the user.
- Rules in the user's own Git settings are not used, so that the result is the same on every computer.

### Largest file

A setting for all projects: **10 MB, 50 MB (default), 100 MB or 200 MB**. gix reads a whole file into memory, so more would need too much of it.

A lower limit applies to new versions only. Saved ones stay.

## Undo

The user can restore one file, or everything a task changed.

1. List what will happen. If a file changed after the task, say so and let the user decide.
2. Save a version of the current state, so the undo can be undone. If a file to be replaced cannot be saved, or changed since the list was made, nothing is touched.
3. Replace the files, and report the result for each.

- **Files that are not in the history are never touched.** A file that is missing from a version because it was ignored or too large does not count as added or deleted.
- Files added by the task are moved to the system trash, never deleted for good. Where Farledge has no trash support, they are left in place and reported.
- The rules for writing into the project are the ones in [checkpoints.md](checkpoints.md#restoring): never write through a link, never replace a folder with a file, and recover from an interruption. Both use the same code (`checkpoint/put.rs`).
- After an interruption, Farledge offers to finish, undo or keep it as it is. Versions this needs are not deleted.
- In a project that uses Git, versions can be looked at and opened, but not put back, because nothing may be saved there first.

## The History view

A sidebar view for the active project:

- **Save version**, and the list of versions, newest first, with time, name and what made it: an agent's task, the user, or an undo.
- Opening a version shows what changed in it since the version before. Clicking a file compares the two.
- Two ways to put files back, both listing the files first, each of which can also be put back alone:
  - **Undo these changes…** undoes only what this version changed. Files that changed again later are marked.
  - **Go back to this version…** returns every file to how it was then.
- Always visible at the top, not only in the settings:

> **Not all files are included.** 3 files can't be restored. **Show**

- **Show** lists them with the reason, such as "Over 50 MB" or "Listed in .gitignore". For large files it links to the size setting.
- If every file is included, it says "All files are included".
- Always visible at the bottom:

> **Versions are kept until you delete them.** Using 120 MB. **Delete old versions…**

- **Delete old versions…** offers older than 30 days, 90 days or 1 year, or everything except the latest version. It says how many versions go and that this cannot be undone. The space it frees is only known afterwards, because versions share files.
- In a project that uses Git, the view says that the user's Git history is used instead, and links to the Git panel. Versions from before are still listed.
- In a project without either, it offers **Keep history**.

The same note about files that are not included appears before an undo, if any of them changed during the task: "2 changed files aren't in the history and won't be restored."

To know that, Farledge records the size and time of files that are not included with each version.

## Where it is stored

```
<data folder>/history/<project id>/
  lock
  project.json     project folder, and whether history is on
  index.json       what was read for the latest version, so unchanged files are not read again
  unfinished       exists while writing, so the next save cleans up after an interruption
  repo/            a bare Git repository
```

- **Never in the project.** Agents and cloud sync do not touch it there, it survives when the project folder is deleted, and the project is not mistaken for one the user manages with Git. The only file added to the project is `.gitignore`.
- The folder is readable only by the user (`0700` on Unix).
- The project ID is a hash of the canonical project path, as for checkpoints. A history therefore does not follow a project that is moved or renamed.
- One lock per project, because several windows or two copies of the app can use it.
- It is a normal Git repository, so `git` can read it if Farledge ever cannot.
- Turn on gix's setting for flushing files to the disk. The branch is updated last, so an interrupted save leaves the previous version in place, plus unused files that the next cleanup removes.

### Removing old versions

Farledge never removes versions by itself. Only the user does, with **Delete old versions…**.

gix has no function for this, so Farledge does it: cut the history after the oldest version to keep, marked the way `git clone --depth` does, then delete the objects that no remaining version needs.

- Only under the project's lock, and never while a version is being saved.
- If anything cannot be read, delete nothing.
- The versions of the latest task are always kept.

**Delete history** in the settings removes everything for one project, after asking.

## Data folder

The user can choose where Farledge keeps its data, in **Settings → Storage**:

> **Data folder:** `~/.local/share/com.farledge.app` · **Change…** · Reset

- **Moves:** project histories, and later agent conversations. They can grow large.
- **Stays:** settings and the list of open windows. They are small, and Farledge needs a fixed place to look up the data folder.

Changing it:

1. Wait until no agent runs and no version is being saved. Other windows and copies of the app must not write meanwhile.
2. Copy everything and check the copy.
3. Switch to the new folder.
4. Only then remove the old one. If anything fails before, keep using the old folder.

Rules:

- **A missing folder is never replaced with an empty one.** If it is on a drive that is not connected, say so, pause the history, and offer to try again or choose another folder.
- If the chosen folder already holds Farledge data, ask whether to use it. Never merge or overwrite it.
- A chosen folder is marked with `farledge-data.json`. An empty folder without it is what a disconnected drive leaves behind, not a new start.
- If the chosen folder has other files, a folder named `Farledge` is created in it.
- If the old copy cannot be deleted after a move, Farledge says so and tries again when the settings are opened.
- Refuse folders inside an open project, because the history would include itself. Opening a project that contains the data folder leaves the data folder out.
- Warn about network drives and synced folders such as Dropbox. Two computers using the data at the same time can damage it.

## Settings

| Setting | Choices | For |
|---|---|---|
| Keep history | On, off | Each project without Git |
| Largest file | 10, 50, 100 or 200 MB | The app |
| Data folder | Any suitable folder | The app |

Each project also shows the space its history uses, with **Delete old versions…** and **Delete history**.

## What was tested

With gix 0.92 on Linux, in a temporary folder, checked with the `git` program:

| Test | Result |
|---|---|
| Save versions in a separate folder, no `.git` in the project | Works |
| The default `.gitignore` | Works |
| No version when nothing changed | Works |
| Read old versions after edits and deletions | Exact |
| Remove old versions | Works with our own code. `git fsck` finds no errors |
| First version, 10,000 small files | 1.5 s |
| Next version, reading all files again | 0.3 s |
| Next version, one changed file that is already known | About 2 ms |
| 50 MB file | 0.6 s to save, about 100 MB of memory at most |
| 500 MB file | 5.7 s to save, about 1 GB of memory at most |

Not tested: macOS, Windows, a power cut while saving, and the disk flush setting.

## Testing

Rust unit tests on temporary folders:

- Save, list, compare and restore, including unusual names, links, empty files and line endings.
- Every reason for not being included is reported, and a changed file that is not included is mentioned before an undo.
- Nothing but the user's choice ever removes a version.
- A changed `.gitignore` or size limit never makes undo delete or overwrite a file.
- A stop at each step of saving, removing old versions, restoring and moving the data folder.
- A full disk, a missing data folder, and two windows at once.
- Nothing is ever written to a project that uses Git.
- The `git` program finds no errors in the result.

## Plan

1. **Store**: save, list, read and remove versions.
2. **Turning it on**: the question (in the History view until there are agents), the default `.gitignore`, settings, and the History view with **Save version**, the files that are not included, and **Delete old versions…**.
3. **What changed and undo**, using the existing comparison views.
4. **Data folder**: choosing and moving it. Before the first release with history, so that large histories do not start in the wrong place.

The first agent UI needs steps 1 to 3.

## Decisions

1. **Git projects belong to the user.** Farledge never commits there.
2. **Farledge controls when versions are saved** in projects without Git, after asking once.
3. **All file types up to a size limit** the user can change, 50 MB by default.
4. **Stored in Farledge's data folder**, which the user can choose.
5. **A default `.gitignore`** is added when history is turned on.
6. **Versions are kept until the user deletes them.** The UI says so and shows the space they use.
7. **The UI always says when files are not included.**
8. **The user can save a version by hand.**

## Open questions

1. How can a history follow a project that is moved or renamed?
