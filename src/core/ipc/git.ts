import { invoke } from '@tauri-apps/api/core'

export type GitDiffSection = 'staged' | 'unstaged' | 'untracked'

export interface GitStatusEntry {
  /** Project-root-relative when inside the opened root, else the repo-relative path. */
  path: string
  relativePath: string | null
  /** Repo-root-relative path; always exact for git commands. */
  repoPath: string
  origPath: string | null
  origRelativePath: string | null
  absPath: string
  statusLabel: string
  indexStatus: string
  worktreeStatus: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
}

export interface GitStatus {
  isRepo: boolean
  repoRoot: string | null
  branch: string | null
  headOid: string | null
  upstream: string | null
  ahead: number
  behind: number
  entries: GitStatusEntry[]
}

export interface GitFileDiff {
  repoPath: string
  section: GitDiffSection
  original: string
  modified: string
  originalLabel: string
  modifiedLabel: string
  isBinary: boolean
  tooLarge: boolean
  modifiedExists: boolean
}

export interface GitCommitSummary {
  hash: string
  shortHash: string
  author: string
  timestampMs: number
  subject: string
}

export function gitStatus(root: string): Promise<GitStatus> {
  return invoke<GitStatus>('git_status', { root })
}

export function gitDiffFile(
  root: string,
  repoPath: string,
  section: GitDiffSection,
): Promise<GitFileDiff> {
  return invoke<GitFileDiff>('git_diff_file', { root, repoPath, section })
}

export function gitStage(root: string, repoPaths: string[]): Promise<void> {
  return invoke<void>('git_stage', { root, repoPaths })
}

export function gitUnstage(root: string, repoPaths: string[]): Promise<void> {
  return invoke<void>('git_unstage', { root, repoPaths })
}

export function gitDiscard(
  root: string,
  trackedPaths: string[],
  untrackedPaths: string[],
): Promise<void> {
  return invoke<void>('git_discard', { root, trackedPaths, untrackedPaths })
}

export function gitCommit(root: string, message: string): Promise<string> {
  return invoke<string>('git_commit', { root, message })
}

export function gitLog(root: string, limit = 40): Promise<GitCommitSummary[]> {
  return invoke<GitCommitSummary[]>('git_log', { root, limit })
}
