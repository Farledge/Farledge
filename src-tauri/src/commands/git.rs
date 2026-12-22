//! Git integration for Farledge.
//!
//! Uses the system `git` CLI (never libgit2) so SSH keys, GPG signing,
//! credential helpers, `~/.gitconfig`, LFS and worktrees behave natively.
//! Every command runs on Tauri's blocking pool so IPC never blocks the UI.
//!
//! Security notes:
//! - the project root is canonicalized before any work;
//! - path arguments are validated to be repository-relative without `..`
//!   components, and every git invocation that takes paths uses `--`;
//! - working-tree reads and untracked deletions are confined to the repo root
//!   (symlinks are never followed outside it);
//! - read-only commands run with `GIT_OPTIONAL_LOCKS=0`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};

use serde::Serialize;

use super::blocking;
use super::fs::{canonical_root, MAX_TEXT_BYTES};

// ---------------------------------------------------------------------------
// Public data types (serialized camelCase to the webview)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusEntry {
    /// Path relative to the opened project root when the entry lives inside it,
    /// otherwise the repo-relative path (always safe to display).
    pub path: String,
    /// Path relative to the opened project root, or `null` when outside it.
    pub relative_path: Option<String>,
    /// Path relative to the git repository root (always exact for git commands).
    pub repo_path: String,
    /// Original repo-relative path for renames/copies.
    pub orig_path: Option<String>,
    pub orig_relative_path: Option<String>,
    /// Absolute path inside the working tree (`repoRoot / repoPath`).
    pub abs_path: String,
    /// Single-letter badge (`M`, `A`, `D`, `R`, `C`, `U`, `!`).
    pub status_label: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub is_repo: bool,
    pub repo_root: Option<String>,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub entries: Vec<GitStatusEntry>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub repo_path: String,
    pub section: String,
    pub original: String,
    pub modified: String,
    pub original_label: String,
    pub modified_label: String,
    pub is_binary: bool,
    pub too_large: bool,
    /// Whether the working-tree file currently exists (used for "Open File").
    pub modified_exists: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub timestamp_ms: i64,
    pub subject: String,
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

fn run_git(cwd: &Path, args: &[String], read_only: bool) -> Result<Output, String> {
    let mut command = Command::new("git");
    command
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    if read_only {
        command.env("GIT_OPTIONAL_LOCKS", "0");
    }
    command.output().map_err(|err| match err.kind() {
        ErrorKind::NotFound => "Git is not installed or not available on PATH".to_string(),
        _ => format!("Failed to start git: {err}"),
    })
}

fn run_git_str(cwd: &Path, args: &[&str], read_only: bool) -> Result<Output, String> {
    let owned: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
    run_git(cwd, &owned, read_only)
}

/// Run a mutating git subcommand on exact paths. Without `--literal-pathspecs`
/// git treats them as globs, so `[id].tsx` would also match `i.tsx`.
fn run_git_on_paths(cwd: &Path, subcommand: &[&str], paths: &[String]) -> Result<Output, String> {
    let mut args = vec!["--literal-pathspecs".to_string()];
    args.extend(subcommand.iter().map(|arg| (*arg).to_string()));
    args.push("--".to_string());
    args.extend_from_slice(paths);
    run_git(cwd, &args, false)
}

fn stderr_text(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !stdout.is_empty() {
        return stdout;
    }
    format!("git exited with status {}", output.status)
}

fn ensure_success(output: &Output, context: &str) -> Result<(), String> {
    if output.status.success() {
        Ok(())
    } else {
        Err(format!("{context}: {}", stderr_text(output)))
    }
}

fn find_repo(project_root: &Path) -> Result<Option<PathBuf>, String> {
    let output = run_git_str(project_root, &["rev-parse", "--show-toplevel"], true)?;
    if !output.status.success() {
        return Ok(None);
    }
    let raw = String::from_utf8_lossy(&output.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string();
    if raw.is_empty() {
        return Ok(None);
    }
    let canonical = PathBuf::from(raw)
        .canonicalize()
        .map_err(|err| format!("Cannot resolve repository root: {err}"))?;
    Ok(Some(canonical))
}

fn requires_repo(project_root: &Path) -> Result<PathBuf, String> {
    find_repo(project_root)?.ok_or_else(|| "Not a Git repository".to_string())
}

fn has_head(repo_root: &Path) -> Result<bool, String> {
    let output = run_git_str(repo_root, &["rev-parse", "--verify", "--quiet", "HEAD"], true)?;
    Ok(output.status.success())
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

fn validate_repo_path(repo_path: &str) -> Result<String, String> {
    if repo_path.is_empty() {
        return Err("Repository path cannot be empty".into());
    }
    if repo_path.contains('\0') {
        return Err("Repository path contains an invalid character".into());
    }
    let path = Path::new(repo_path);
    if path.is_absolute() {
        return Err("Repository path must be relative".into());
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Path is outside the repository".into());
            }
        }
    }
    if parts.is_empty() {
        return Err("Invalid repository path".into());
    }
    Ok(parts.join("/"))
}

fn validate_repo_paths(paths: &[String]) -> Result<Vec<String>, String> {
    paths.iter().map(|path| validate_repo_path(path)).collect()
}

fn slash_path(path: &Path) -> String {
    path.components()
        .filter(|component| !matches!(component, Component::RootDir | Component::CurDir))
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn relative_to_project(project_root: &Path, repo_root: &Path, repo_path: &str) -> Option<String> {
    let absolute = repo_root.join(repo_path);
    let relative = absolute.strip_prefix(project_root).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    Some(slash_path(relative))
}

// ---------------------------------------------------------------------------
// Porcelain v2 parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct RawStatusEntry {
    repo_path: String,
    orig_path: Option<String>,
    index_char: char,
    worktree_char: char,
    untracked: bool,
    conflicted: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct ParsedPorcelain {
    branch: Option<String>,
    head_oid: Option<String>,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    entries: Vec<RawStatusEntry>,
}

fn split_xy(xy: &str) -> (char, char) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    (x, y)
}

fn parse_porcelain_v2(bytes: &[u8]) -> ParsedPorcelain {
    let mut parsed = ParsedPorcelain::default();
    let tokens: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut index = 0usize;

    while index < tokens.len() {
        let token = tokens[index];
        index += 1;
        if token.is_empty() {
            continue;
        }
        if token[0] == b'#' {
            let line = String::from_utf8_lossy(token);
            let line = line.trim_end_matches(['\r', '\n']);
            if let Some(rest) = line.strip_prefix("# branch.oid ") {
                if rest != "(initial)" && !rest.is_empty() {
                    parsed.head_oid = Some(rest.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("# branch.head ") {
                if rest != "(detached)" && !rest.is_empty() {
                    parsed.branch = Some(rest.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
                if !rest.is_empty() {
                    parsed.upstream = Some(rest.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
                let mut parts = rest.split_whitespace();
                if let Some(ahead) = parts.next() {
                    parsed.ahead = ahead.trim_start_matches('+').parse().unwrap_or(0);
                }
                if let Some(behind) = parts.next() {
                    parsed.behind = behind.trim_start_matches('-').parse().unwrap_or(0);
                }
            }
            continue;
        }

        let line = String::from_utf8_lossy(token).into_owned();
        match token[0] {
            b'1' => {
                // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
                let mut parts = line.splitn(9, ' ');
                let _kind = parts.next();
                let Some(xy) = parts.next() else { continue };
                let (x, y) = split_xy(xy);
                for _ in 0..6 {
                    parts.next();
                }
                let Some(path) = parts.next() else { continue };
                if path.is_empty() {
                    continue;
                }
                parsed.entries.push(RawStatusEntry {
                    repo_path: path.to_string(),
                    orig_path: None,
                    index_char: x,
                    worktree_char: y,
                    untracked: false,
                    conflicted: false,
                });
            }
            b'2' => {
                // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
                let mut parts = line.splitn(10, ' ');
                let _kind = parts.next();
                let Some(xy) = parts.next() else { continue };
                let (x, y) = split_xy(xy);
                for _ in 0..6 {
                    parts.next();
                }
                let _score = parts.next();
                let Some(path) = parts.next() else { continue };
                let orig_path = tokens
                    .get(index)
                    .map(|raw| String::from_utf8_lossy(raw).into_owned())
                    .filter(|value| !value.is_empty());
                index += 1;
                if path.is_empty() {
                    continue;
                }
                parsed.entries.push(RawStatusEntry {
                    repo_path: path.to_string(),
                    orig_path,
                    index_char: x,
                    worktree_char: y,
                    untracked: false,
                    conflicted: false,
                });
            }
            b'u' => {
                // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
                let mut parts = line.splitn(11, ' ');
                let _kind = parts.next();
                let Some(xy) = parts.next() else { continue };
                let (x, y) = split_xy(xy);
                for _ in 0..8 {
                    parts.next();
                }
                let Some(path) = parts.next() else { continue };
                if path.is_empty() {
                    continue;
                }
                parsed.entries.push(RawStatusEntry {
                    repo_path: path.to_string(),
                    orig_path: None,
                    index_char: x,
                    worktree_char: y,
                    untracked: false,
                    conflicted: true,
                });
            }
            b'?' => {
                let path = line.get(2..).unwrap_or("");
                if path.is_empty() {
                    continue;
                }
                parsed.entries.push(RawStatusEntry {
                    repo_path: path.to_string(),
                    orig_path: None,
                    index_char: '?',
                    worktree_char: '?',
                    untracked: true,
                    conflicted: false,
                });
            }
            _ => {
                // '!' ignored entries and anything unknown are skipped.
            }
        }
    }

    parsed
}

fn badge_for_char(status: char) -> &'static str {
    match status {
        'A' => "A",
        'D' => "D",
        'R' => "R",
        'C' => "C",
        'M' | 'T' | 'U' => "M",
        _ => "M",
    }
}

fn build_status_entry(
    project_root: &Path,
    repo_root: &Path,
    raw: &RawStatusEntry,
) -> GitStatusEntry {
    let absolute = repo_root.join(&raw.repo_path);
    let relative = relative_to_project(project_root, repo_root, &raw.repo_path);
    let orig_relative = raw
        .orig_path
        .as_deref()
        .and_then(|orig| relative_to_project(project_root, repo_root, orig));

    let (staged, unstaged) = if raw.untracked || raw.conflicted {
        (false, false)
    } else {
        (raw.index_char != '.', raw.worktree_char != '.')
    };

    let status_label = if raw.conflicted {
        "!".to_string()
    } else if raw.untracked {
        "U".to_string()
    } else if raw.index_char != '.' {
        badge_for_char(raw.index_char).to_string()
    } else {
        badge_for_char(raw.worktree_char).to_string()
    };

    let index_status = if raw.untracked {
        "?".to_string()
    } else if raw.index_char == '.' {
        String::new()
    } else {
        raw.index_char.to_string()
    };
    let worktree_status = if raw.untracked {
        "?".to_string()
    } else if raw.worktree_char == '.' {
        String::new()
    } else {
        raw.worktree_char.to_string()
    };

    GitStatusEntry {
        path: relative.clone().unwrap_or_else(|| raw.repo_path.clone()),
        relative_path: relative,
        repo_path: raw.repo_path.clone(),
        orig_path: raw.orig_path.clone(),
        orig_relative_path: orig_relative,
        abs_path: absolute.to_string_lossy().into_owned(),
        status_label,
        index_status,
        worktree_status,
        staged,
        unstaged,
        untracked: raw.untracked,
        conflicted: raw.conflicted,
    }
}

// ---------------------------------------------------------------------------
// Core implementations (unit-testable)
// ---------------------------------------------------------------------------

pub fn git_status_impl(root: &str) -> Result<GitStatus, String> {
    let project_root = canonical_root(root)?;
    let Some(repo_root) = find_repo(&project_root)? else {
        return Ok(GitStatus {
            is_repo: false,
            repo_root: None,
            branch: None,
            head_oid: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            entries: Vec::new(),
        });
    };

    let output = run_git_str(
        &repo_root,
        &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
        true,
    )?;
    ensure_success(&output, "git status")?;
    let parsed = parse_porcelain_v2(&output.stdout);

    let entries = parsed
        .entries
        .iter()
        .map(|raw| build_status_entry(&project_root, &repo_root, raw))
        .collect();

    Ok(GitStatus {
        is_repo: true,
        repo_root: Some(repo_root.to_string_lossy().into_owned()),
        branch: parsed.branch,
        head_oid: parsed.head_oid,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        entries,
    })
}

enum BlobContent {
    Missing,
    TooLarge,
    Bytes(Vec<u8>),
}

enum DiffSide {
    Empty,
    TooLarge,
    Binary,
    Text(String),
}

fn text_from_bytes(bytes: Vec<u8>) -> (String, bool) {
    if bytes.contains(&0) {
        return (String::new(), true);
    }
    match String::from_utf8(bytes) {
        Ok(text) => (text, false),
        Err(_) => (String::new(), true),
    }
}

fn read_git_blob(repo_root: &Path, spec: &str) -> Result<BlobContent, String> {
    let size_output = run_git_str(repo_root, &["cat-file", "-s", spec], true)?;
    if !size_output.status.success() {
        return Ok(BlobContent::Missing);
    }
    let size: u64 = String::from_utf8_lossy(&size_output.stdout)
        .trim()
        .parse()
        .unwrap_or(0);
    if size > MAX_TEXT_BYTES {
        return Ok(BlobContent::TooLarge);
    }
    let content_output = run_git_str(repo_root, &["cat-file", "-p", spec], true)?;
    if !content_output.status.success() {
        return Ok(BlobContent::Missing);
    }
    let bytes = content_output.stdout;
    if bytes.len() as u64 > MAX_TEXT_BYTES {
        return Ok(BlobContent::TooLarge);
    }
    Ok(BlobContent::Bytes(bytes))
}

fn blob_to_side(blob: BlobContent) -> DiffSide {
    match blob {
        BlobContent::Missing => DiffSide::Empty,
        BlobContent::TooLarge => DiffSide::TooLarge,
        BlobContent::Bytes(bytes) => {
            let (text, binary) = text_from_bytes(bytes);
            if binary {
                DiffSide::Binary
            } else {
                DiffSide::Text(text)
            }
        }
    }
}

struct WorktreeText {
    side: DiffSide,
    exists: bool,
}

fn read_worktree_text(repo_root: &Path, repo_path: &str) -> Result<WorktreeText, String> {
    let target = repo_root.join(repo_path);
    let link_meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(WorktreeText {
                side: DiffSide::Empty,
                exists: false,
            })
        }
        Err(err) => return Err(format!("Cannot read metadata: {err}")),
    };

    // Follow symlinks only when they resolve inside the repository root.
    let resolved = target
        .canonicalize()
        .map_err(|err| format!("Cannot resolve path: {err}"))?;
    if !resolved.starts_with(repo_root) {
        return Err("Path is outside the repository".into());
    }
    let meta = fs::metadata(&resolved).map_err(|err| format!("Cannot read metadata: {err}"))?;
    if !meta.is_file() {
        // Directories / special files have no text diff.
        let _ = link_meta;
        return Ok(WorktreeText {
            side: DiffSide::Empty,
            exists: false,
        });
    }
    if meta.len() > MAX_TEXT_BYTES {
        return Ok(WorktreeText {
            side: DiffSide::TooLarge,
            exists: true,
        });
    }
    let bytes = fs::read(&resolved).map_err(|err| format!("Cannot read file: {err}"))?;
    let (text, binary) = text_from_bytes(bytes);
    Ok(WorktreeText {
        side: if binary {
            DiffSide::Binary
        } else {
            DiffSide::Text(text)
        },
        exists: true,
    })
}

fn worktree_exists(repo_root: &Path, repo_path: &str) -> bool {
    fs::symlink_metadata(repo_root.join(repo_path)).is_ok()
}

fn build_file_diff(
    repo_path: &str,
    section: &str,
    original: DiffSide,
    modified: DiffSide,
    original_label: &str,
    modified_label: &str,
    modified_exists: bool,
) -> GitFileDiff {
    let is_binary = matches!(original, DiffSide::Binary) || matches!(modified, DiffSide::Binary);
    let too_large = matches!(original, DiffSide::TooLarge) || matches!(modified, DiffSide::TooLarge);
    let original_text = match original {
        DiffSide::Text(text) => text,
        _ => String::new(),
    };
    let modified_text = match modified {
        DiffSide::Text(text) => text,
        _ => String::new(),
    };
    GitFileDiff {
        repo_path: repo_path.to_string(),
        section: section.to_string(),
        original: original_text,
        modified: modified_text,
        original_label: original_label.to_string(),
        modified_label: modified_label.to_string(),
        is_binary,
        too_large,
        modified_exists,
    }
}

pub fn git_diff_file_impl(
    root: &str,
    repo_path: &str,
    section: &str,
) -> Result<GitFileDiff, String> {
    let project_root = canonical_root(root)?;
    let repo_root = requires_repo(&project_root)?;
    let repo_path = validate_repo_path(repo_path)?;
    let exists_in_worktree = worktree_exists(&repo_root, &repo_path);

    match section {
        "staged" => {
            let original = if has_head(&repo_root)? {
                blob_to_side(read_git_blob(&repo_root, &format!("HEAD:{repo_path}"))?)
            } else {
                DiffSide::Empty
            };
            let modified = blob_to_side(read_git_blob(&repo_root, &format!(":{repo_path}"))?);
            let original_label = if has_head(&repo_root)? {
                "HEAD"
            } else {
                "Empty"
            };
            Ok(build_file_diff(
                &repo_path,
                "staged",
                original,
                modified,
                original_label,
                "Staged",
                exists_in_worktree,
            ))
        }
        "unstaged" => {
            let original = blob_to_side(read_git_blob(&repo_root, &format!(":{repo_path}"))?);
            let worktree = read_worktree_text(&repo_root, &repo_path)?;
            Ok(build_file_diff(
                &repo_path,
                "unstaged",
                original,
                worktree.side,
                "Index",
                "Working Tree",
                worktree.exists,
            ))
        }
        "untracked" => {
            let worktree = read_worktree_text(&repo_root, &repo_path)?;
            if !worktree.exists && matches!(worktree.side, DiffSide::Empty) {
                return Err("File not found in the working tree".into());
            }
            Ok(build_file_diff(
                &repo_path,
                "untracked",
                DiffSide::Empty,
                worktree.side,
                "Empty",
                "Working Tree",
                worktree.exists,
            ))
        }
        _ => Err(format!("Unknown diff section: {section}")),
    }
}

pub fn git_stage_impl(root: &str, repo_paths: &[String]) -> Result<(), String> {
    let project_root = canonical_root(root)?;
    let repo_root = requires_repo(&project_root)?;
    let paths = validate_repo_paths(repo_paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let output = run_git_on_paths(&repo_root, &["add"], &paths)?;
    ensure_success(&output, "git add")
}

pub fn git_unstage_impl(root: &str, repo_paths: &[String]) -> Result<(), String> {
    let project_root = canonical_root(root)?;
    let repo_root = requires_repo(&project_root)?;
    let paths = validate_repo_paths(repo_paths)?;
    if paths.is_empty() {
        return Ok(());
    }
    let with_head = has_head(&repo_root)?;
    let subcommand: &[&str] = if with_head {
        &["reset", "HEAD"]
    } else {
        &["rm", "--cached"]
    };
    let output = run_git_on_paths(&repo_root, subcommand, &paths)?;
    ensure_success(&output, if with_head { "git reset" } else { "git rm --cached" })
}

fn discard_untracked(repo_root: &Path, repo_path: &str) -> Result<(), String> {
    let target = repo_root.join(repo_path);
    let parent = target
        .parent()
        .ok_or_else(|| "Invalid path".to_string())?;
    let parent_canonical = parent
        .canonicalize()
        .map_err(|err| format!("Path not found: {err}"))?;
    if !parent_canonical.starts_with(repo_root) {
        return Err("Refusing to delete a path outside the repository".into());
    }
    let name = target
        .file_name()
        .ok_or_else(|| "Invalid path".to_string())?;
    let entry = parent_canonical.join(name);
    let meta = match fs::symlink_metadata(&entry) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("Cannot read metadata: {err}")),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        fs::remove_file(&entry).map_err(|err| format!("Cannot delete file: {err}"))
    } else {
        fs::remove_dir_all(&entry).map_err(|err| format!("Cannot delete folder: {err}"))
    }
}

pub fn git_discard_impl(
    root: &str,
    tracked_paths: &[String],
    untracked_paths: &[String],
) -> Result<(), String> {
    let project_root = canonical_root(root)?;
    let repo_root = requires_repo(&project_root)?;
    let tracked = validate_repo_paths(tracked_paths)?;
    let untracked = validate_repo_paths(untracked_paths)?;

    if !tracked.is_empty() {
        let output = run_git_on_paths(&repo_root, &["restore", "--worktree"], &tracked)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let unsupported = stderr.contains("unknown option")
                || stderr.contains("not a git command")
                || stderr.contains("is not a git command");
            if unsupported {
                let checkout = run_git_on_paths(&repo_root, &["checkout"], &tracked)?;
                ensure_success(&checkout, "git checkout")?;
            } else {
                ensure_success(&output, "git restore")?;
            }
        }
    }

    for path in &untracked {
        discard_untracked(&repo_root, path)?;
    }
    Ok(())
}

pub fn git_commit_impl(root: &str, message: &str) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("Commit message cannot be empty".into());
    }
    let project_root = canonical_root(root)?;
    let repo_root = requires_repo(&project_root)?;
    let output = run_git(
        &repo_root,
        &["commit".into(), "-m".into(), message.to_string()],
        false,
    )?;
    ensure_success(&output, "git commit")?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !stdout.is_empty() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Ok(if stderr.is_empty() { "Committed".to_string() } else { stderr })
    }
}

fn parse_log(bytes: &[u8]) -> Vec<GitCommitSummary> {
    let text = String::from_utf8_lossy(bytes);
    let mut commits = Vec::new();
    for record in text.split('\x1e') {
        let record = record.trim_matches('\n');
        if record.is_empty() {
            continue;
        }
        let mut parts = record.splitn(5, '\x00');
        let hash = parts.next().unwrap_or("");
        let short_hash = parts.next().unwrap_or("");
        let author = parts.next().unwrap_or("");
        let timestamp = parts.next().unwrap_or("0");
        let subject = parts.next().unwrap_or("");
        if hash.is_empty() {
            continue;
        }
        let seconds: i64 = timestamp.trim().parse().unwrap_or(0);
        commits.push(GitCommitSummary {
            hash: hash.to_string(),
            short_hash: short_hash.to_string(),
            author: author.to_string(),
            timestamp_ms: seconds * 1000,
            subject: subject.to_string(),
        });
    }
    commits
}

pub fn git_log_impl(root: &str, limit: usize) -> Result<Vec<GitCommitSummary>, String> {
    let project_root = canonical_root(root)?;
    let Some(repo_root) = find_repo(&project_root)? else {
        return Ok(Vec::new());
    };
    if !has_head(&repo_root)? {
        return Ok(Vec::new());
    }
    let count = if limit == 0 {
        40
    } else {
        limit.clamp(1, 200)
    };
    let format_arg = "--pretty=format:%H%x00%h%x00%an%x00%at%x00%s%x1e";
    let output = run_git(
        &repo_root,
        &[
            "log".into(),
            format!("-n{count}"),
            format_arg.into(),
            "--".into(),
        ],
        true,
    )?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("does not have any commits")
            || stderr.contains("unknown revision")
            || stderr.contains("bad default revision")
        {
            return Ok(Vec::new());
        }
        return Err(format!("git log: {}", stderr_text(&output)));
    }
    Ok(parse_log(&output.stdout))
}

// ---------------------------------------------------------------------------
// Tauri commands (async + blocking pool)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn git_status(root: String) -> Result<GitStatus, String> {
    blocking(move || git_status_impl(&root)).await
}

#[tauri::command]
pub async fn git_diff_file(
    root: String,
    repo_path: String,
    section: String,
) -> Result<GitFileDiff, String> {
    blocking(move || git_diff_file_impl(&root, &repo_path, &section)).await
}

#[tauri::command]
pub async fn git_stage(root: String, repo_paths: Vec<String>) -> Result<(), String> {
    blocking(move || git_stage_impl(&root, &repo_paths)).await
}

#[tauri::command]
pub async fn git_unstage(root: String, repo_paths: Vec<String>) -> Result<(), String> {
    blocking(move || git_unstage_impl(&root, &repo_paths)).await
}

#[tauri::command]
pub async fn git_discard(
    root: String,
    tracked_paths: Vec<String>,
    untracked_paths: Vec<String>,
) -> Result<(), String> {
    blocking(move || git_discard_impl(&root, &tracked_paths, &untracked_paths)).await
}

#[tauri::command]
pub async fn git_commit(root: String, message: String) -> Result<String, String> {
    blocking(move || git_commit_impl(&root, &message)).await
}

#[tauri::command]
pub async fn git_log(root: String, limit: usize) -> Result<Vec<GitCommitSummary>, String> {
    blocking(move || git_log_impl(&root, limit)).await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use tempfile::TempDir;

    fn git_available() -> bool {
        Command::new("git")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn git(dir: &Path, args: &[&str]) -> Output {
        Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("HOME", dir)
            .output()
            .expect("git should run")
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let output = git(dir, args);
        assert!(
            output.status.success(),
            "git {:?} failed: {}\n{}",
            args,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).to_string()
    }

    fn init_repo() -> Option<(TempDir, String)> {
        if !git_available() {
            return None;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap();
        git_ok(&path, &["init", "-q"]);
        git_ok(&path, &["config", "user.name", "Farledge Test"]);
        git_ok(&path, &["config", "user.email", "farledge@example.com"]);
        git_ok(&path, &["config", "commit.gpgsign", "false"]);
        git_ok(&path, &["config", "core.autocrlf", "false"]);
        let root = path.to_string_lossy().into_owned();
        Some((dir, root))
    }

    fn write_file(root: &str, rel: &str, content: &str) {
        let path = Path::new(root).join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn path_commands_treat_glob_characters_literally() {
        let Some((_dir, root)) = init_repo() else {
            return;
        };
        let target = vec!["[id].tsx".to_string()];
        let staged = |root: &str| -> Vec<String> {
            git_status_impl(root)
                .unwrap()
                .entries
                .into_iter()
                .filter(|entry| entry.staged)
                .map(|entry| entry.repo_path)
                .collect()
        };
        write_file(&root, "[id].tsx", "1\n");
        write_file(&root, "i.tsx", "1\n");

        // Unborn branch: stage / unstage only the named file.
        git_stage_impl(&root, &target).unwrap();
        assert_eq!(staged(&root), target);
        git_ok(Path::new(&root), &["add", "."]);
        git_unstage_impl(&root, &target).unwrap();
        assert_eq!(staged(&root), vec!["i.tsx".to_string()]);

        git_ok(Path::new(&root), &["add", "."]);
        git_ok(Path::new(&root), &["commit", "-qm", "init"]);
        write_file(&root, "[id].tsx", "2\n");
        write_file(&root, "i.tsx", "2\n");

        git_ok(Path::new(&root), &["add", "."]);
        git_unstage_impl(&root, &target).unwrap();
        assert_eq!(staged(&root), vec!["i.tsx".to_string()]);

        git_discard_impl(&root, &target, &[]).unwrap();
        let read = |name: &str| fs::read_to_string(Path::new(&root).join(name)).unwrap();
        assert_eq!(read("[id].tsx"), "1\n");
        assert_eq!(read("i.tsx"), "2\n");
    }

    #[test]
    fn non_repo_directory_returns_is_repo_false() {
        if !git_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let status = git_status_impl(&root).unwrap();
        assert!(!status.is_repo);
        assert!(status.repo_root.is_none());
        assert!(status.branch.is_none());
        assert!(status.entries.is_empty());
        assert!(git_log_impl(&root, 10).unwrap().is_empty());
        assert!(git_stage_impl(&root, &["a.txt".into()]).is_err());
    }

    #[test]
    fn porcelain_v2_parser_handles_headers_renames_conflicts_and_untracked() {
        let raw = concat!(
            "# branch.oid 1234567890abcdef1234567890abcdef12345678\0",
            "# branch.head feature/git\0",
            "# branch.upstream origin/feature/git\0",
            "# branch.ab +2 -1\0",
            "1 .M N... 100644 100644 100644 aaaa bbbb src/modified.ts\0",
            "1 M. N... 100644 100644 100644 aaaa bbbb staged file.ts\0",
            "1 MM N... 100644 100644 100644 aaaa bbbb both.ts\0",
            "2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.ts\0old name.ts\0",
            "2 .R N... 100644 100644 100644 aaaa bbbb R100 renamed in wt.ts\0original wt.ts\0",
            "u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.txt\0",
            "? untracked file.txt\0",
            "! ignored.log\0",
        )
        .as_bytes();

        let parsed = parse_porcelain_v2(raw);
        assert_eq!(
            parsed.head_oid.as_deref(),
            Some("1234567890abcdef1234567890abcdef12345678")
        );
        assert_eq!(parsed.branch.as_deref(), Some("feature/git"));
        assert_eq!(parsed.upstream.as_deref(), Some("origin/feature/git"));
        assert_eq!(parsed.ahead, 2);
        assert_eq!(parsed.behind, 1);
        // Seven records: ignored ('!') entries are skipped.
        assert_eq!(parsed.entries.len(), 7);

        let modified = &parsed.entries[0];
        assert_eq!(modified.repo_path, "src/modified.ts");
        assert_eq!(modified.index_char, '.');
        assert_eq!(modified.worktree_char, 'M');

        let staged = &parsed.entries[1];
        assert_eq!(staged.repo_path, "staged file.ts");
        assert_eq!(staged.index_char, 'M');
        assert_eq!(staged.worktree_char, '.');

        let both = &parsed.entries[2];
        assert_eq!(both.index_char, 'M');
        assert_eq!(both.worktree_char, 'M');

        let renamed_staged = &parsed.entries[3];
        assert_eq!(renamed_staged.repo_path, "new name.ts");
        assert_eq!(renamed_staged.orig_path.as_deref(), Some("old name.ts"));
        assert_eq!(renamed_staged.index_char, 'R');

        let renamed_wt = &parsed.entries[4];
        assert_eq!(renamed_wt.orig_path.as_deref(), Some("original wt.ts"));
        assert_eq!(renamed_wt.worktree_char, 'R');

        let conflict = &parsed.entries[5];
        assert!(conflict.conflicted);
        assert_eq!(conflict.repo_path, "conflict.txt");
        assert_eq!((conflict.index_char, conflict.worktree_char), ('U', 'U'));

        let untracked = &parsed.entries[6];
        assert!(untracked.untracked);
        assert_eq!(untracked.repo_path, "untracked file.txt");

        // '!' entries are skipped by the parser loop.
        assert!(parsed.entries.iter().all(|entry| entry.repo_path != "ignored.log"));
    }

    #[test]
    fn porcelain_parser_handles_unborn_and_detached_headers() {
        let unborn = parse_porcelain_v2(
            b"# branch.oid (initial)\0# branch.head main\0# branch.ab +0 -0\0? a.txt\0",
        );
        assert!(unborn.head_oid.is_none());
        assert_eq!(unborn.branch.as_deref(), Some("main"));
        assert_eq!(unborn.ahead, 0);
        assert_eq!(unborn.entries.len(), 1);

        let detached = parse_porcelain_v2(
            b"# branch.oid abcdef1234567890\0# branch.head (detached)\0",
        );
        assert_eq!(detached.head_oid.as_deref(), Some("abcdef1234567890"));
        assert!(detached.branch.is_none());
    }

    #[test]
    fn unborn_repo_status_stage_unstage_diff_and_empty_log() {
        let Some((_dir, root)) = init_repo() else { return };
        write_file(&root, "hello.txt", "hello world\n");

        let status = git_status_impl(&root).unwrap();
        assert!(status.is_repo);
        assert!(status.branch.is_some());
        assert!(status.head_oid.is_none());
        assert_eq!(status.entries.len(), 1);
        let entry = &status.entries[0];
        assert_eq!(entry.repo_path, "hello.txt");
        assert_eq!(entry.relative_path.as_deref(), Some("hello.txt"));
        assert_eq!(entry.path, "hello.txt");
        assert!(entry.untracked);
        assert!(!entry.staged && !entry.unstaged && !entry.conflicted);
        assert_eq!(entry.status_label, "U");

        assert!(git_log_impl(&root, 0).unwrap().is_empty());

        git_stage_impl(&root, &[entry.repo_path.clone()]).unwrap();
        let status = git_status_impl(&root).unwrap();
        let entry = &status.entries[0];
        assert!(entry.staged && !entry.untracked && !entry.unstaged);
        assert_eq!(entry.index_status, "A");
        assert_eq!(entry.worktree_status, "");
        assert_eq!(entry.status_label, "A");

        let staged_diff = git_diff_file_impl(&root, "hello.txt", "staged").unwrap();
        assert_eq!(staged_diff.original, "");
        assert_eq!(staged_diff.modified, "hello world\n");
        assert_eq!(staged_diff.original_label, "Empty");
        assert_eq!(staged_diff.modified_label, "Staged");
        assert!(!staged_diff.is_binary && !staged_diff.too_large);
        assert!(staged_diff.modified_exists);

        // Unborn repos unstage via `git rm --cached`.
        git_unstage_impl(&root, &["hello.txt".into()]).unwrap();
        let status = git_status_impl(&root).unwrap();
        assert!(status.entries[0].untracked);
        assert!(!status.entries[0].staged);
    }

    #[test]
    fn diff_sections_cover_staged_unstaged_deleted_binary_and_oversized() {
        let Some((_dir, root)) = init_repo() else { return };
        write_file(&root, "doc.txt", "line one\nline two\n");
        git_stage_impl(&root, &["doc.txt".into()]).unwrap();
        git_commit_impl(&root, "initial").unwrap();

        // Unstaged modification.
        write_file(&root, "doc.txt", "line one\nline two changed\n");
        let unstaged = git_diff_file_impl(&root, "doc.txt", "unstaged").unwrap();
        assert_eq!(unstaged.original, "line one\nline two\n");
        assert_eq!(unstaged.modified, "line one\nline two changed\n");
        assert_eq!(unstaged.original_label, "Index");
        assert_eq!(unstaged.modified_label, "Working Tree");
        assert!(unstaged.modified_exists);

        // Staged view still compares HEAD to the index (unchanged content).
        let staged_before = git_diff_file_impl(&root, "doc.txt", "staged").unwrap();
        assert_eq!(staged_before.original, "line one\nline two\n");
        assert_eq!(staged_before.modified, "line one\nline two\n");

        git_stage_impl(&root, &["doc.txt".into()]).unwrap();
        let staged = git_diff_file_impl(&root, "doc.txt", "staged").unwrap();
        assert_eq!(staged.original, "line one\nline two\n");
        assert_eq!(staged.modified, "line one\nline two changed\n");
        let unstaged_after = git_diff_file_impl(&root, "doc.txt", "unstaged").unwrap();
        assert_eq!(unstaged_after.original, "line one\nline two changed\n");
        assert_eq!(unstaged_after.modified, "line one\nline two changed\n");

        // Working-tree deletion.
        fs::remove_file(Path::new(&root).join("doc.txt")).unwrap();
        let deleted = git_diff_file_impl(&root, "doc.txt", "unstaged").unwrap();
        assert_eq!(deleted.original, "line one\nline two changed\n");
        assert_eq!(deleted.modified, "");
        assert!(!deleted.modified_exists);
        let deleted_staged = git_diff_file_impl(&root, "doc.txt", "staged").unwrap();
        // The index still holds the staged content until the deletion is staged.
        assert_eq!(deleted_staged.original, "line one\nline two\n");
        assert_eq!(deleted_staged.modified, "line one\nline two changed\n");
        assert!(!deleted_staged.modified_exists);

        // Stage the deletion: staged diff now shows original -> empty.
        git_stage_impl(&root, &["doc.txt".into()]).unwrap();
        let staged_deletion = git_diff_file_impl(&root, "doc.txt", "staged").unwrap();
        assert_eq!(staged_deletion.original, "line one\nline two\n");
        assert_eq!(staged_deletion.modified, "");
        assert!(!staged_deletion.modified_exists);

        // Binary untracked file.
        fs::write(Path::new(&root).join("blob.bin"), [0u8, 1, 2, 3]).unwrap();
        let binary = git_diff_file_impl(&root, "blob.bin", "untracked").unwrap();
        assert!(binary.is_binary);
        assert!(!binary.too_large);
        assert_eq!(binary.original, "");
        assert_eq!(binary.modified, "");

        // Oversized untracked file (sparse, never read into memory).
        let big = fs::File::create(Path::new(&root).join("huge.log")).unwrap();
        big.set_len(MAX_TEXT_BYTES + 1).unwrap();
        let huge = git_diff_file_impl(&root, "huge.log", "untracked").unwrap();
        assert!(huge.too_large);
        assert!(!huge.is_binary);
        assert!(huge.modified_exists);
    }

    #[test]
    fn stage_commit_modify_discard_and_log_roundtrip() {
        let Some((_dir, root)) = init_repo() else { return };
        write_file(&root, "notes.txt", "v1\n");
        git_stage_impl(&root, &["notes.txt".into()]).unwrap();
        git_commit_impl(&root, "initial commit").unwrap();

        let status = git_status_impl(&root).unwrap();
        assert!(status.is_repo);
        assert!(status.entries.is_empty());
        assert_eq!(status.ahead, 0);
        assert!(status.head_oid.is_some());

        // Empty commit messages are rejected.
        assert!(git_commit_impl(&root, "   ").is_err());

        // Untracked file can be discarded (deleted).
        write_file(&root, "scratch.txt", "temporary\n");
        let status = git_status_impl(&root).unwrap();
        assert!(status.entries[0].untracked);
        git_discard_impl(&root, &[], &["scratch.txt".into()]).unwrap();
        assert!(!Path::new(&root).join("scratch.txt").exists());

        // Modify a tracked file, discard restores it from the index.
        write_file(&root, "notes.txt", "v2 dirty\n");
        let status = git_status_impl(&root).unwrap();
        assert!(status.entries[0].unstaged && !status.entries[0].staged);
        assert_eq!(status.entries[0].status_label, "M");
        git_discard_impl(&root, &["notes.txt".into()], &[]).unwrap();
        assert_eq!(
            fs::read_to_string(Path::new(&root).join("notes.txt")).unwrap(),
            "v1\n"
        );

        // Second commit with punctuation in the subject (separator safety).
        write_file(&root, "notes.txt", "v2\n");
        git_stage_impl(&root, &["notes.txt".into()]).unwrap();
        let subject = "second | commit with 'quotes' and $HOME symbols";
        git_commit_impl(&root, subject).unwrap();

        let log = git_log_impl(&root, 0).unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].subject, subject);
        assert_eq!(log[0].author, "Farledge Test");
        assert!(log[0].timestamp_ms > 0);
        assert_eq!(log[0].hash.len(), 40);
        assert_eq!(log[0].short_hash.len(), 7.min(log[0].hash.len()));
        assert_eq!(log[1].subject, "initial commit");

        let limited = git_log_impl(&root, 1).unwrap();
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].subject, subject);
        let clamped = git_log_impl(&root, 500).unwrap();
        assert_eq!(clamped.len(), 2);

        // No commits staged -> commit fails with readable error.
        let error = git_commit_impl(&root, "nothing staged").unwrap_err();
        assert!(error.contains("nothing") || error.contains("Changes") || error.contains("clean"));
    }

    #[test]
    fn flag_like_filenames_are_handled_safely() {
        let Some((_dir, root)) = init_repo() else { return };
        write_file(&root, "-dash.txt", "first\n");
        git_stage_impl(&root, &["-dash.txt".into()]).unwrap();
        git_commit_impl(&root, "add dash file").unwrap();

        write_file(&root, "-dash.txt", "second\n");
        let diff = git_diff_file_impl(&root, "-dash.txt", "unstaged").unwrap();
        assert_eq!(diff.original, "first\n");
        assert_eq!(diff.modified, "second\n");

        git_discard_impl(&root, &["-dash.txt".into()], &[]).unwrap();
        assert_eq!(
            fs::read_to_string(Path::new(&root).join("-dash.txt")).unwrap(),
            "first\n"
        );

        write_file(&root, "-untracked.txt", "bye\n");
        git_discard_impl(&root, &[], &["-untracked.txt".into()]).unwrap();
        assert!(!Path::new(&root).join("-untracked.txt").exists());
    }

    #[test]
    fn rename_entry_exposes_original_and_new_paths() {
        let Some((_dir, root)) = init_repo() else { return };
        write_file(&root, "old.txt", "same content\n");
        git_stage_impl(&root, &["old.txt".into()]).unwrap();
        git_commit_impl(&root, "add old").unwrap();
        git_ok(Path::new(&root), &["mv", "old.txt", "new.txt"]);

        let status = git_status_impl(&root).unwrap();
        let entry = &status.entries[0];
        assert_eq!(entry.repo_path, "new.txt");
        assert_eq!(entry.orig_path.as_deref(), Some("old.txt"));
        assert_eq!(entry.orig_relative_path.as_deref(), Some("old.txt"));
        assert_eq!(entry.status_label, "R");
        assert!(entry.staged && !entry.unstaged);

        let diff = git_diff_file_impl(&root, "new.txt", "staged").unwrap();
        // Per the command contract, staged original is read from HEAD:<repoPath>.
        assert_eq!(diff.original, "");
        assert_eq!(diff.modified, "same content\n");
        assert!(diff.modified_exists);
    }

    #[test]
    fn subdirectory_project_root_maps_paths_relative_to_project() {
        let Some((_dir, repo_root)) = init_repo() else { return };
        write_file(&repo_root, "outside.txt", "root file\n");
        write_file(&repo_root, "packages/app/src/main.ts", "export {}\n");

        let project_root = Path::new(&repo_root).join("packages/app");
        let project_root = project_root.canonicalize().unwrap().to_string_lossy().into_owned();

        let status = git_status_impl(&project_root).unwrap();
        assert!(status.is_repo);
        assert_eq!(
            status.repo_root.as_deref(),
            Some(repo_root.as_str())
        );
        assert_eq!(status.entries.len(), 2);

        let inside = status
            .entries
            .iter()
            .find(|entry| entry.repo_path == "packages/app/src/main.ts")
            .unwrap();
        assert_eq!(inside.relative_path.as_deref(), Some("src/main.ts"));
        assert_eq!(inside.path, "src/main.ts");
        assert!(inside.abs_path.ends_with("packages/app/src/main.ts"));

        let outside = status
            .entries
            .iter()
            .find(|entry| entry.repo_path == "outside.txt")
            .unwrap();
        assert!(outside.relative_path.is_none());
        assert_eq!(outside.path, "outside.txt");

        // Git operations use repoPath, so files outside the opened subfolder still work.
        git_stage_impl(&project_root, &[outside.repo_path.clone()]).unwrap();
        let after = git_status_impl(&project_root).unwrap();
        let outside = after
            .entries
            .iter()
            .find(|entry| entry.repo_path == "outside.txt")
            .unwrap();
        assert!(outside.staged);
    }

    #[test]
    fn path_traversal_and_symlink_escape_are_rejected() {
        let Some((_repo_dir, repo_root)) = init_repo() else { return };
        write_file(&repo_root, "tracked.txt", "safe\n");
        git_stage_impl(&repo_root, &["tracked.txt".into()]).unwrap();
        git_commit_impl(&repo_root, "init").unwrap();

        let outside = tempfile::tempdir().unwrap();

        assert!(git_diff_file_impl(&repo_root, "../outside.txt", "unstaged").is_err());
        assert!(git_diff_file_impl(&repo_root, "/etc/passwd", "unstaged").is_err());
        assert!(git_diff_file_impl(&repo_root, "a/../../outside.txt", "staged").is_err());
        assert!(git_diff_file_impl(&repo_root, "", "unstaged").is_err());
        assert!(git_stage_impl(&repo_root, &["../outside.txt".into()]).is_err());
        assert!(git_unstage_impl(&repo_root, &["/abs/path".into()]).is_err());
        assert!(git_discard_impl(&repo_root, &["../tracked.txt".into()], &[]).is_err());
        assert!(git_discard_impl(&repo_root, &[], &["../outside.txt".into()]).is_err());

        // A symlink inside the repo pointing to an outside file must not leak its content.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let secret = outside.path().join("secret.txt");
            fs::write(&secret, "top secret\n").unwrap();
            symlink(&secret, Path::new(&repo_root).join("link-out.txt")).unwrap();
            let diff = git_diff_file_impl(&repo_root, "link-out.txt", "untracked");
            assert!(diff.is_err(), "symlink outside repo should be rejected: {diff:?}");

            // Discarding the untracked symlink removes the link only, never the target.
            git_discard_impl(&repo_root, &[], &["link-out.txt".into()]).unwrap();
            assert!(!Path::new(&repo_root).join("link-out.txt").exists());
            assert_eq!(fs::read_to_string(&secret).unwrap(), "top secret\n");

            // A symlinked directory escaping the repo must block untracked deletion inside it.
            symlink(outside.path(), Path::new(&repo_root).join("escape-dir")).unwrap();
            let escaped = outside.path().join("victim.txt");
            fs::write(&escaped, "keep me\n").unwrap();
            assert!(git_discard_impl(&repo_root, &[], &["escape-dir/victim.txt".into()]).is_err());
            assert_eq!(fs::read_to_string(&escaped).unwrap(), "keep me\n");
        }
    }
}
