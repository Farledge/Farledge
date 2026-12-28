import type { Context } from 'cordis'
import type { DirEntry } from './ipc/fs'
import { gitStatus, type GitDiffSection } from './ipc/git'
import {
  listenControlCommand,
  sendControlReply,
  type ControlCommandPayload,
  type ControlContextParams,
  type ControlContextSnapshot,
  type ControlContextTab,
  type ControlActiveTab,
  type ControlDiffParams,
  type ControlOpenParams,
  type ControlRevealParams,
} from './ipc/control'
import { basename, isPathWithin, stripTrailingSep } from '../lib/path'
import { openDiffTab } from '../plugins/diff'
import { revealExplorerPath } from '../plugins/explorer/treeCache'

function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : null
}

function relativeFromRoot(candidate: string, root: string): string | null {
  if (!isPathWithin(candidate, root)) return null
  const cleanRoot = stripTrailingSep(root)
  const cleanCandidate = stripTrailingSep(candidate)
  if (cleanCandidate === cleanRoot) return ''
  const sep = cleanRoot.includes('\\') && !cleanRoot.includes('/') ? '\\' : '/'
  const normalizedRoot = cleanRoot.replace(/[\\/]+/g, sep)
  const normalizedCandidate = cleanCandidate.replace(/[\\/]+/g, sep)
  let relative = normalizedCandidate.slice(normalizedRoot.length)
  if (relative.startsWith(sep)) relative = relative.slice(1)
  return relative.split(sep).join('/')
}

function buildContextSnapshot(
  ctx: Context,
  params: ControlContextParams,
): ControlContextSnapshot {
  const workspace = ctx.workspace.getSnapshot()
  const openProjects = workspace.openProjects.map((project) => ({
    root: project.root,
    name: project.name,
  }))
  const tabsSnapshot = ctx.tabs.getSnapshot()
  const activePane = tabsSnapshot.panes.find((pane) => pane.id === tabsSnapshot.activePaneId)
  const activePaneTab = activePane?.tabs.find((tab) => tab.id === activePane.activeTabId)
  const openTabs: ControlContextTab[] = tabsSnapshot.tabs.map((tab) => ({
    id: tab.id,
    root: tab.root,
    path: tab.path,
    relativePath: tab.relativePath,
    name: tab.name,
    extension: tab.extension,
    handlerId: tab.handlerId,
    kind: tab.kind,
    mode:
      activePaneTab && tab.id === activePaneTab.id ? activePaneTab.mode : tab.mode,
    dirty: tab.dirty,
    active: tab.id === tabsSnapshot.activeTabId,
  }))

  const activeBase =
    activePaneTab ?? tabsSnapshot.tabs.find((tab) => tab.id === tabsSnapshot.activeTabId)
  const activeEntry = openTabs.find((tab) => tab.active)
  let activeTab: ControlActiveTab | null = null
  if (activeBase && activeEntry) {
    const selection = ctx.tabs.getSelection(activeBase.id, activeBase.root, activePane?.id)
    activeTab = {
      ...activeEntry,
      selection: selection
        ? {
            startLine: selection.startLine,
            endLine: selection.endLine,
            column: selection.column ?? null,
            hasSelection: selection.hasSelection,
            ...(params.withText ? { text: selection.getText() } : {}),
          }
        : null,
    }
  }

  const activeAnnotations = workspace.activeRoot
    ? ctx.annotations.getForProject(workspace.activeRoot)
    : []
  return {
    activeRoot: workspace.activeRoot,
    openProjects,
    activeTab,
    openTabs,
    annotationCount: activeAnnotations.length,
    ...(params.withAnnotations ? { annotations: activeAnnotations } : {}),
  }
}

async function handleOpen(ctx: Context, params: ControlOpenParams): Promise<unknown> {
  const absPath = params.path
  const projectInput = params.project
  if (!absPath || !projectInput) throw new Error('Missing path or project')
  await ctx.workspace.openProject(projectInput)
  const root = ctx.workspace.getSnapshot().activeRoot ?? projectInput
  const relativePath = params.relativePath ?? relativeFromRoot(absPath, root) ?? basename(absPath)
  const name = basename(absPath)
  const entry: DirEntry = {
    name,
    path: absPath,
    relativePath,
    isDir: false,
    // Metadata placeholders; viewers re-read the real file from disk.
    size: 0,
    modifiedMs: null,
    extension: extensionOf(name),
  }
  const tabId = ctx.tabs.openFile(root, entry)
  if (!tabId) throw new Error(`No viewer is available for ${name}`)

  const line =
    typeof params.line === 'number' && Number.isFinite(params.line) ? params.line : undefined
  const endLine =
    typeof params.endLine === 'number' && Number.isFinite(params.endLine)
      ? params.endLine
      : undefined
  if (line !== undefined) {
    const tab = ctx.tabs.getTab(tabId, root)
    // Markdown preview has no line model; Edit mode uses CodeMirror so the jump works.
    if (tab?.handlerId === 'markdown' && tab.mode !== 'edit') {
      ctx.tabs.setMode(tabId, 'edit', root)
    }
    ctx.tabs.revealLine(tabId, line, endLine, root)
  }

  return {
    opened: true,
    path: absPath,
    project: root,
    relativePath,
    tabId,
    ...(line !== undefined ? { line } : {}),
    ...(line !== undefined && endLine !== undefined ? { endLine } : {}),
  }
}

async function handleDiff(ctx: Context, params: ControlDiffParams): Promise<unknown> {
  const absPath = params.path
  const projectInput = params.project
  if (!absPath || !projectInput) throw new Error('Missing path or project')
  const requested = params.section
  const section: GitDiffSection =
    requested === 'staged' || requested === 'untracked' || requested === 'unstaged'
      ? requested
      : 'unstaged'

  await ctx.workspace.openProject(projectInput)
  const root = ctx.workspace.getSnapshot().activeRoot ?? projectInput
  const relativePath = params.relativePath ?? relativeFromRoot(absPath, root) ?? undefined
  const status = await gitStatus(root)
  if (!status.isRepo) throw new Error('Project is not a Git repository')

  const repoRelative = status.repoRoot ? relativeFromRoot(absPath, status.repoRoot) : null
  const repoPath = repoRelative !== null && repoRelative !== '' ? repoRelative : relativePath
  if (!repoPath) throw new Error('Cannot resolve the file path inside the repository')

  const tabId = openDiffTab(
    ctx,
    root,
    { repoPath, relativePath: relativePath ?? null, name: basename(absPath) },
    section,
  )
  return {
    opened: true,
    path: absPath,
    project: root,
    relativePath: relativePath ?? null,
    repoPath,
    section,
    tabId,
  }
}

async function handleReveal(ctx: Context, params: ControlRevealParams): Promise<unknown> {
  const absPath = params.path
  const projectInput = params.project
  if (!absPath || !projectInput) throw new Error('Missing path or project')
  await ctx.workspace.openProject(projectInput)
  const root = ctx.workspace.getSnapshot().activeRoot ?? projectInput
  const relativePath = params.relativePath ?? relativeFromRoot(absPath, root)
  if (relativePath === null || relativePath === undefined) {
    throw new Error('Cannot resolve the file path inside the project')
  }
  ctx.uiSlots.requestSidebarView('explorer')
  ctx.workspace.setProjectExpanded(root, true)
  const { selectedDir } = revealExplorerPath(root, relativePath)
  return {
    revealed: true,
    path: absPath,
    project: root,
    relativePath,
    selectedDir,
  }
}

async function handleControlCommand(
  ctx: Context,
  payload: ControlCommandPayload,
): Promise<void> {
  try {
    let result: unknown
    switch (payload.method) {
      case 'ping':
        result = { pong: true }
        break
      case 'context':
        result = buildContextSnapshot(ctx, payload.params)
        break
      case 'open':
        result = await handleOpen(ctx, payload.params)
        break
      case 'diff':
        result = await handleDiff(ctx, payload.params)
        break
      case 'reveal':
        result = await handleReveal(ctx, payload.params)
        break
      default:
        throw new Error('Unknown control method')
    }
    await sendControlReply(payload.id, true, result)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      await sendControlReply(payload.id, false, undefined, message)
    } catch (replyError) {
      console.error('[farledge] failed to send control error reply', replyError)
    }
  }
}

/**
 * Listen for control commands forwarded from the Rust control socket. Returns
 * a cleanup function to unsubscribe (called on `beforeunload`).
 */
export async function installControlBridge(ctx: Context): Promise<() => void> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return () => undefined
  }
  try {
    const unlisten = await listenControlCommand((payload) => {
      void handleControlCommand(ctx, payload)
    })
    return () => {
      unlisten()
    }
  } catch (error) {
    console.error('[farledge] failed to subscribe to control commands', error)
    return () => undefined
  }
}
