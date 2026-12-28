import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import type { DirEntry } from '../../core/ipc/fs'
import {
  copyEntry,
  createEntry,
  importEntries,
  listDir,
  openExternal,
  readClipboardFiles,
  renameEntry,
  revealInFolder,
  trashEntry,
  writeClipboardFiles,
} from '../../core/ipc/fs'
import { useCordis, useGit, useSettings, useTabs, useWorkspace } from '../../core/hooks/useCordis'
import { confirmAction } from '../../core/dialog'
import { explorerRowHeightFromUi } from '../../core/services/settings'
import { basename, dirname, isMacPlatform } from '../../lib/format'
import { copyToClipboard, formatFileRef } from '../../lib/contextFormat'
import { isPathWithin } from '../../lib/path'
import { CopyRefButton } from '../../components/CopyRefButton'
import { fileIconSpec } from '../../components/FileIcon'
import { GitBadge } from '../../components/GitBadge'
import {
  EMPTY_DIR,
  ensureTreeCache,
  markAllStale,
  projectTrees,
  takeReloadable,
  treeNotifier,
  type DirState,
} from './treeCache'
import { buildTreeRows, type CreateTarget, type RenameTarget, type TreeRow } from './treeRows'
import {
  dragDropPositionToCssPoint,
  formatImportNotice,
  isSameDropTarget,
  resolveDropTargetFromElement,
  type DropTarget,
} from './treeDropTarget'
import {
  EMPTY_SELECTION,
  getOrderedSelectedPaths,
  hasSelectedPath,
  pruneSelectionUnder,
  selectRange,
  selectSingle,
  toggleSelection,
  type TreeSelection,
} from './treeSelection'
import { TreeContextMenu } from './TreeContextMenuPanel'
import {
  filterOutNestedPaths,
  toRelativeProjectPath,
  type ExplorerClipboardItem,
  type TreeContextMenuActionId,
  type TreeContextMenuState,
  type TreeContextMenuTarget,
} from './treeContextMenu'
import { VirtualRows } from './VirtualRows'

/** Last dotfile visibility the tree cache was loaded with (module-level so it survives unmount). */
let lastAppliedShowHidden: boolean | null = null

/** Copied tree items survive sidebar switches/unmounts for the life of the window. */
let lastClipboard: ExplorerClipboardItem[] = []

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function clipboardModifierPressed(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const isMac = isMacPlatform()
  const mod = isMac ? event.metaKey : event.ctrlKey
  const other = isMac ? event.ctrlKey : event.metaKey
  return mod && !other && !event.shiftKey && !event.altKey
}

function isInputRow(row: TreeRow): boolean {
  return row.kind === 'create' || row.kind === 'rename'
}

interface InlineNameInputProps {
  depth: number
  kind: 'file' | 'dir'
  initialValue: string
  placeholder: string
  onSubmit: (name: string) => Promise<boolean>
  onCancel: () => void
}

function InlineNameInput({
  depth,
  kind,
  initialValue,
  placeholder,
  onSubmit,
  onCancel,
}: InlineNameInputProps) {
  const [value, setValue] = useState(initialValue)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const settledRef = useRef(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    const dot = initialValue.lastIndexOf('.')
    if (initialValue && dot > 0) {
      input.setSelectionRange(0, dot)
    } else {
      input.select()
    }
    // Only when the editor mounts / switches target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const commit = async () => {
    if (busy || settledRef.current) return
    const name = value.trim()
    if (!name || name === initialValue) {
      settledRef.current = true
      onCancel()
      return
    }
    settledRef.current = true
    setBusy(true)
    const ok = await onSubmit(name)
    setBusy(false)
    if (!ok) {
      settledRef.current = false
      const input = inputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void commit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      settledRef.current = true
      onCancel()
    }
    event.stopPropagation()
  }

  const spec = fileIconSpec(
    kind === 'dir' ? 'folder' : value || placeholder,
    kind === 'dir'
      ? null
      : value.includes('.')
        ? (value.split('.').pop()?.toLowerCase() ?? null)
        : null,
    kind === 'dir',
  )
  const Icon = spec.Icon

  return (
    <div
      className="flex h-full items-center gap-1 pr-2"
      style={{ paddingLeft: 10 + depth * 12 + 20 }}
    >
      <Icon size={14} strokeWidth={1.7} className={`shrink-0 ${spec.className}`} />
      <input
        ref={inputRef}
        value={value}
        disabled={busy}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => {
          if (!busy) void commit()
        }}
        onKeyDown={handleKeyDown}
        className="h-[calc(100%-4px)] min-w-0 flex-1 rounded-[5px] border border-accent/60 bg-app px-1.5 text-[calc(12px*var(--ui-scale,1))] text-text outline-none placeholder:text-faint focus:ring-1 focus:ring-accent/30"
      />
    </div>
  )
}

export function ExplorerView() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const tabs = useTabs()
  const git = useGit()
  const settings = useSettings().settings
  const openProjects = workspace.openProjects
  const activeRoot = workspace.activeRoot
  const expandedRoots = workspace.expandedRoots
  const expandedRootSet = useMemo(() => new Set(expandedRoots), [expandedRoots])
  const showHidden = settings.explorer.showHiddenFiles
  const rowHeight = explorerRowHeightFromUi(settings.ui.fontSize)

  const [, setTreeVersion] = useState(0)
  const bump = useCallback(() => setTreeVersion((v) => v + 1), [])

  const [creating, setCreating] = useState<CreateTarget | null>(null)
  const [renaming, setRenaming] = useState<RenameTarget | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<TreeContextMenuState | null>(null)
  const [clipboard, setClipboard] = useState<ExplorerClipboardItem[]>(lastClipboard)
  const [selection, setSelection] = useState<TreeSelection>(EMPTY_SELECTION)
  const [systemHasFiles, setSystemHasFiles] = useState(false)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)

  const activeRootRef = useRef<string | null>(activeRoot)
  const showHiddenRef = useRef(showHidden)
  const contextMenuRef = useRef<TreeContextMenuState | null>(null)
  const menuTokenRef = useRef(0)
  const dropTargetRef = useRef<DropTarget | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const importPathsRef = useRef<
    (
      sourcePaths: string[],
      destProjectRoot: string,
      destDir: string,
      verb: 'Pasted' | 'Imported',
    ) => Promise<void>
  >(async () => undefined)
  // State rather than a ref: the rows inside need it once it is attached.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)

  activeRootRef.current = activeRoot
  showHiddenRef.current = showHidden
  contextMenuRef.current = contextMenu
  dropTargetRef.current = dropTarget

  const loadDir = useCallback(
    async (projectRoot: string, dir: string) => {
      const cache = ensureTreeCache(projectRoot)
      const token = (cache.tokens.get(dir) ?? 0) + 1
      cache.tokens.set(dir, token)
      cache.staleDirs.delete(dir)
      const prev = cache.dirs[dir] ?? EMPTY_DIR
      cache.dirs = { ...cache.dirs, [dir]: { ...prev, loading: true, error: null } }
      bump()
      try {
        const entries = await listDir(projectRoot, dir, showHiddenRef.current)
        const live = projectTrees.get(projectRoot)
        if (!live || live.tokens.get(dir) !== token) return
        const current = live.dirs[dir] ?? EMPTY_DIR
        live.dirs = {
          ...live.dirs,
          [dir]: { ...current, entries, loading: false, error: null, loaded: true },
        }
        bump()
        treeNotifier.emit()
      } catch (reason) {
        const live = projectTrees.get(projectRoot)
        if (!live || live.tokens.get(dir) !== token) return
        const current = live.dirs[dir] ?? EMPTY_DIR
        live.dirs = {
          ...live.dirs,
          [dir]: { ...current, loading: false, error: errorText(reason), loaded: true },
        }
        bump()
        treeNotifier.emit()
      }
    },
    [bump],
  )

  const flushStaleForProject = useCallback(
    (projectRoot: string) => {
      for (const dir of takeReloadable(projectRoot)) void loadDir(projectRoot, dir)
    },
    [loadDir],
  )

  const reloadDirTree = useCallback(
    (projectRoot: string, targetDir: string) => {
      setActionError(null)
      const dir = isPathWithin(targetDir, projectRoot) ? targetDir : projectRoot
      const cache = ensureTreeCache(projectRoot)
      // Cached folders under this target are now out of date; collapsed ones
      // stay marked stale and are reloaded when expanded again.
      for (const key of Object.keys(cache.dirs)) {
        if (isPathWithin(key, dir)) cache.staleDirs.add(key)
      }
      const targets = new Set<string>([dir])
      for (const expanded of cache.expanded) {
        if (isPathWithin(expanded, dir)) targets.add(expanded)
      }
      for (const target of targets) void loadDir(projectRoot, target)
    },
    [loadDir],
  )

  const reloadFileNode = useCallback(
    (projectRoot: string, filePath: string) => {
      setActionError(null)
      void loadDir(projectRoot, dirname(filePath))
    },
    [loadDir],
  )

  const updateClipboard = useCallback((next: ExplorerClipboardItem[]) => {
    lastClipboard = next
    setClipboard(next)
  }, [])

  const closeContextMenu = useCallback(() => {
    menuTokenRef.current += 1
    setSystemHasFiles(false)
    setContextMenu(null)
  }, [])

  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scrollerRef.current = node
    setScroller(node)
  }, [])

  // Keep each project's root expansion synced with WorkspaceService and load
  // any newly expanded project roots.
  useEffect(() => {
    let mutated = false
    for (const project of openProjects) {
      const cache = ensureTreeCache(project.root)
      const shouldExpand = expandedRootSet.has(project.root)
      const isExpanded = cache.expanded.has(project.root)
      if (shouldExpand !== isExpanded) {
        if (shouldExpand) cache.expanded.add(project.root)
        else cache.expanded.delete(project.root)
        mutated = true
      }
      if (shouldExpand) {
        if (!cache.dirs[project.root]?.loaded && !cache.dirs[project.root]?.loading) {
          void loadDir(project.root, project.root)
          mutated = true
        } else {
          flushStaleForProject(project.root)
        }
      }
    }
    if (mutated) bump()
  }, [openProjects, expandedRootSet, loadDir, flushStaleForProject, bump])

  // Reload whenever dotfile visibility changes (Explorer toolbar, Settings modal
  // or another window). Skip the initial mount run to avoid double-fetching.
  useEffect(() => {
    const previous = lastAppliedShowHidden
    lastAppliedShowHidden = showHidden
    if (previous === null || previous === showHidden) return
    for (const [cacheRoot, cache] of projectTrees) {
      markAllStale(cache)
      flushStaleForProject(cacheRoot)
    }
  }, [showHidden, flushStaleForProject])

  // Reload whatever changed: while mounted, and what piled up while another
  // sidebar was showing.
  useEffect(() => {
    const flushAll = () => {
      for (const root of [...projectTrees.keys()]) flushStaleForProject(root)
    }
    flushAll()
    return treeNotifier.subscribe(flushAll)
  }, [flushStaleForProject])

  useEffect(() => {
    const offClose = ctx.workspace.onProjectClose((closedRoot) => {
      setCreating((current) => (current?.projectRoot === closedRoot ? null : current))
      setRenaming((current) => (current?.projectRoot === closedRoot ? null : current))
      setSelection((current) =>
        current.projectRoot === closedRoot ? EMPTY_SELECTION : current,
      )
      if (contextMenuRef.current?.target.projectRoot === closedRoot) closeContextMenu()
      if (lastClipboard.some((item) => item.projectRoot === closedRoot)) {
        updateClipboard([])
      }
      bump()
    })

    return () => {
      offClose()
    }
  }, [ctx, bump, updateClipboard, closeContextMenu])

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | undefined
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === 'leave') {
          dropTargetRef.current = null
          setDropTarget(null)
          return
        }
        const point = dragDropPositionToCssPoint(
          payload.position,
          window.devicePixelRatio || 1,
          isMacPlatform(),
        )
        const target = resolveDropTargetFromElement(
          document.elementFromPoint(point.x, point.y),
          scrollerRef.current,
          activeRootRef.current,
        )
        if (payload.type === 'enter' || payload.type === 'over') {
          if (!isSameDropTarget(dropTargetRef.current, target)) {
            dropTargetRef.current = target
            setDropTarget(target)
          }
          return
        }
        const dropTargetNow = target ?? dropTargetRef.current
        dropTargetRef.current = null
        setDropTarget(null)
        if (!dropTargetNow || payload.paths.length === 0) return
        void importPathsRef.current(
          payload.paths,
          dropTargetNow.projectRoot,
          dropTargetNow.dir,
          'Imported',
        )
      })
      .then((stop) => {
        if (cancelled) stop()
        else unlisten = stop
      })
      .catch((error) => {
        console.warn('[farledge] failed to listen for drag and drop', error)
      })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  if (openProjects.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-[calc(12px*var(--ui-scale,1))] text-faint">
        No project open
      </div>
    )
  }

  const activeTabPath = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)?.path ?? null

  const activateProject = (projectRoot: string) => {
    if (activeRootRef.current !== projectRoot) {
      ctx.workspace.switchProject(projectRoot)
    }
  }

  const ensureExpanded = (projectRoot: string, dir: string) => {
    const cache = ensureTreeCache(projectRoot)
    if (dir === projectRoot) {
      ctx.workspace.setProjectExpanded(projectRoot, true)
    }
    if (!cache.expanded.has(dir)) {
      cache.expanded.add(dir)
      if (!cache.dirs[dir]?.loaded) void loadDir(projectRoot, dir)
      else flushStaleForProject(projectRoot)
      bump()
    }
  }

  const expandProjectRoot = (projectRoot: string, cache = ensureTreeCache(projectRoot)) => {
    if (!cache.expanded.has(projectRoot)) {
      cache.expanded.add(projectRoot)
      if (!cache.dirs[projectRoot]?.loaded) void loadDir(projectRoot, projectRoot)
      else flushStaleForProject(projectRoot)
    }
  }

  const handleProjectHeaderClick = (projectRoot: string) => {
    const cache = ensureTreeCache(projectRoot)
    if (activeRoot !== projectRoot) {
      ctx.workspace.switchProject(projectRoot)
      ctx.workspace.setProjectExpanded(projectRoot, true)
      expandProjectRoot(projectRoot, cache)
      bump()
      return
    }
    const nextExpanded = !expandedRootSet.has(projectRoot)
    ctx.workspace.setProjectExpanded(projectRoot, nextExpanded)
    if (nextExpanded) {
      expandProjectRoot(projectRoot, cache)
    } else {
      cache.expanded.delete(projectRoot)
    }
    bump()
  }

  const toggleDir = (projectRoot: string, entry: DirEntry) => {
    activateProject(projectRoot)
    const cache = ensureTreeCache(projectRoot)
    cache.selectedDir = entry.path
    if (cache.expanded.has(entry.path)) {
      cache.expanded.delete(entry.path)
    } else {
      cache.expanded.add(entry.path)
      if (!cache.dirs[entry.path]?.loaded) void loadDir(projectRoot, entry.path)
      else if (cache.staleDirs.delete(entry.path)) void loadDir(projectRoot, entry.path)
    }
    bump()
  }

  const refreshActive = () => {
    setActionError(null)
    if (!activeRoot) return
    const cache = ensureTreeCache(activeRoot)
    // Collapsed directories are re-read when they are expanded again.
    markAllStale(cache)
    const targets = new Set<string>([activeRoot, ...cache.expanded])
    for (const dir of targets) {
      void loadDir(activeRoot, dir)
    }
  }

  const toggleHidden = () => {
    ctx.settings.update({ explorer: { showHiddenFiles: !showHidden } })
  }

  const startCreate = (projectRoot: string, isDir: boolean, explicitParent?: string) => {
    activateProject(projectRoot)
    const cache = ensureTreeCache(projectRoot)
    const candidate = explicitParent ?? cache.selectedDir ?? projectRoot
    const target = isPathWithin(candidate, projectRoot) ? candidate : projectRoot
    setRenaming(null)
    setActionError(null)
    ensureExpanded(projectRoot, projectRoot)
    ensureExpanded(projectRoot, target)
    setCreating({ projectRoot, parentDir: target, isDir })
  }

  const visibleEntryPaths = (projectRoot: string): string[] => {
    const cache = ensureTreeCache(projectRoot)
    const paths: string[] = []
    for (const row of buildTreeRows(cache, projectRoot, creating, renaming)) {
      if (row.kind === 'entry') paths.push(row.entry.path)
    }
    return paths
  }

  const entryMetaMap = (
    projectRoot: string,
  ): Map<string, Pick<DirEntry, 'path' | 'name' | 'isDir'>> => {
    const cache = ensureTreeCache(projectRoot)
    const map = new Map<string, Pick<DirEntry, 'path' | 'name' | 'isDir'>>()
    for (const state of Object.values(cache.dirs)) {
      for (const entry of state.entries) {
        map.set(entry.path, { path: entry.path, name: entry.name, isDir: entry.isDir })
      }
    }
    return map
  }

  const selectedItemsForCopy = (projectRoot: string) => {
    const paths = getOrderedSelectedPaths(selection, projectRoot, visibleEntryPaths(projectRoot))
    const metas = entryMetaMap(projectRoot)
    const cache = ensureTreeCache(projectRoot)
    return paths.map(
      (path) =>
        metas.get(path) ?? {
          path,
          name: basename(path),
          isDir: Boolean(cache.dirs[path]),
        },
    )
  }

  const orderedTargetPaths = (target: TreeContextMenuTarget): string[] => {
    if (target.kind === 'project') return [target.dir]
    const targetPath = target.kind === 'file' ? target.entry.path : target.dir
    if (
      hasSelectedPath(selection, target.projectRoot, targetPath) &&
      selection.paths.length > 1
    ) {
      return getOrderedSelectedPaths(
        selection,
        target.projectRoot,
        visibleEntryPaths(target.projectRoot),
      )
    }
    return [targetPath]
  }

  const openContextMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    target: TreeContextMenuTarget,
  ) => {
    event.preventDefault()
    event.stopPropagation()
    if (target.kind !== 'project') {
      const targetPath = target.kind === 'file' ? target.entry.path : target.dir
      if (!hasSelectedPath(selection, target.projectRoot, targetPath)) {
        setSelection(selectSingle(target.projectRoot, targetPath))
      }
    }
    menuTokenRef.current += 1
    const token = menuTokenRef.current
    setSystemHasFiles(false)
    setContextMenu({ target, x: event.clientX, y: event.clientY })
    void readClipboardFiles()
      .then((paths) => {
        if (menuTokenRef.current === token && paths.length > 0) setSystemHasFiles(true)
      })
      .catch(() => undefined)
  }

  const handleCopyItems = (
    projectRoot: string,
    items: Pick<DirEntry, 'path' | 'name' | 'isDir'>[],
  ) => {
    if (items.length === 0) return
    updateClipboard(
      items.map((item) => ({
        projectRoot,
        path: item.path,
        name: item.name,
        isDir: item.isDir,
      })),
    )
    void writeClipboardFiles(
      projectRoot,
      items.map((item) => item.path),
    ).catch((err) => {
      console.warn('[farledge] failed to write system clipboard', err)
    })
    ctx.tabs.showNotice(
      items.length === 1 ? `Copied "${items[0]?.name ?? ''}"` : `Copied ${items.length} items`,
    )
  }

  const importPaths = async (
    sourcePaths: string[],
    destProjectRoot: string,
    destDir: string,
    verb: 'Pasted' | 'Imported',
  ) => {
    if (sourcePaths.length === 0) return
    try {
      const entries = await importEntries(sourcePaths, destProjectRoot, destDir)
      if (entries.length > 0) {
        setActionError(null)
        activateProject(destProjectRoot)
        ensureExpanded(destProjectRoot, destProjectRoot)
        ensureExpanded(destProjectRoot, destDir)
        ctx.tabs.showNotice(formatImportNotice(verb, entries))
      }
    } catch (reason) {
      setActionError(errorText(reason))
    } finally {
      void loadDir(destProjectRoot, destDir)
    }
  }
  importPathsRef.current = importPaths

  const handlePaste = async (destProjectRoot: string, destDir: string) => {
    const externalPaths = await readClipboardFiles().catch(() => [])
    if (externalPaths.length > 0) {
      await importPaths(externalPaths, destProjectRoot, destDir, 'Pasted')
      return
    }
    if (clipboard.length === 0) return
    const created: DirEntry[] = []
    try {
      for (const item of clipboard) {
        const entry = await copyEntry(
          item.projectRoot,
          item.path,
          destProjectRoot,
          destDir,
        )
        created.push(entry)
      }
      if (created.length > 0) {
        setActionError(null)
        activateProject(destProjectRoot)
        ensureExpanded(destProjectRoot, destProjectRoot)
        ensureExpanded(destProjectRoot, destDir)
        ctx.tabs.showNotice(formatImportNotice('Pasted', created))
      }
    } catch (reason) {
      setActionError(errorText(reason))
    } finally {
      void loadDir(destProjectRoot, destDir)
    }
  }

  const handleContextMenuAction = (
    actionId: TreeContextMenuActionId,
    target: TreeContextMenuTarget,
  ) => {
    if (actionId === 'open-external') {
      if (target.kind !== 'file') return
      void openExternal(target.projectRoot, target.entry.path).catch((reason) =>
        setActionError(errorText(reason)),
      )
      return
    }
    if (actionId === 'reveal') {
      const targetPath = target.kind === 'file' ? target.entry.path : target.dir
      void revealInFolder(target.projectRoot, targetPath).catch((reason) =>
        setActionError(errorText(reason)),
      )
      return
    }
    if (actionId === 'copy-path' || actionId === 'copy-relative-path') {
      const paths = orderedTargetPaths(target)
      const copiedPaths =
        actionId === 'copy-relative-path'
          ? paths.map((path) => toRelativeProjectPath(target.projectRoot, path))
          : paths
      void copyToClipboard(copiedPaths.join('\n')).then((ok) => {
        ctx.tabs.showNotice(
          !ok
            ? 'Could not copy to clipboard'
            : copiedPaths.length === 1
              ? 'Copied path'
              : `Copied ${copiedPaths.length} paths`,
        )
      })
      return
    }
    if (actionId === 'rename') {
      if (target.kind === 'project') return
      const targetPath = target.kind === 'file' ? target.entry.path : target.dir
      setCreating(null)
      setActionError(null)
      setRenaming({ projectRoot: target.projectRoot, path: targetPath })
      return
    }
    if (actionId === 'trash') {
      if (target.kind === 'project') return
      const targetPath = target.kind === 'file' ? target.entry.path : target.dir
      const items =
        hasSelectedPath(selection, target.projectRoot, targetPath) &&
        selection.paths.length > 1
          ? selectedItemsForCopy(target.projectRoot)
          : target.kind === 'file'
            ? [target.entry]
            : [{ path: target.dir, name: basename(target.dir), isDir: true }]
      void handleTrashItems(target.projectRoot, items)
      return
    }
    if (actionId === 'copy') {
      if (target.kind === 'project') return
      const targetPath = target.kind === 'file' ? target.entry.path : target.dir
      if (
        hasSelectedPath(selection, target.projectRoot, targetPath) &&
        selection.paths.length > 1
      ) {
        handleCopyItems(target.projectRoot, selectedItemsForCopy(target.projectRoot))
      } else if (target.kind === 'file') {
        handleCopyItems(target.projectRoot, [target.entry])
      } else {
        handleCopyItems(target.projectRoot, [
          { path: target.dir, name: basename(target.dir), isDir: true },
        ])
      }
      return
    }
    if (actionId === 'paste') {
      const destDir = target.kind === 'file' ? dirname(target.entry.path) : target.dir
      void handlePaste(target.projectRoot, destDir)
      return
    }
    if (actionId === 'new-file') {
      if (target.kind !== 'file') startCreate(target.projectRoot, false, target.dir)
      return
    }
    if (actionId === 'new-folder') {
      if (target.kind !== 'file') startCreate(target.projectRoot, true, target.dir)
      return
    }
    if (target.kind === 'file') {
      reloadFileNode(target.projectRoot, target.entry.path)
    } else {
      reloadDirTree(target.projectRoot, target.dir)
    }
  }

  const handleCreate = async (name: string): Promise<boolean> => {
    if (!creating) return false
    const { projectRoot, parentDir, isDir } = creating
    try {
      const entry = await createEntry(projectRoot, parentDir, name, isDir)
      setCreating(null)
      setActionError(null)
      void loadDir(projectRoot, parentDir)
      if (!entry.isDir) {
        activateProject(projectRoot)
        ctx.tabs.openFile(projectRoot, entry)
      }
      return true
    } catch (reason) {
      setActionError(errorText(reason))
      return false
    }
  }

  const handleRename = async (newName: string): Promise<boolean> => {
    if (!renaming) return false
    const { projectRoot, path: oldPath } = renaming
    if (
      ctx.tabs.hasDirtyTabsUnder(oldPath, projectRoot) &&
      !(await confirmAction('Renaming will close open tabs with unsaved changes. Continue?', {
        title: 'Rename',
        okLabel: 'Continue',
      }))
    ) {
      return false
    }
    try {
      const entry = await renameEntry(projectRoot, oldPath, newName)
      await ctx.tabs.closeTabsUnder(oldPath, true, projectRoot)
      setRenaming(null)
      setActionError(null)
      setSelection((current) =>
        pruneSelectionUnder(current, projectRoot, oldPath, isPathWithin),
      )

      const cache = projectTrees.get(projectRoot)
      if (cache) {
        const wasExpanded = cache.expanded.has(oldPath)
        for (const dir of [...cache.expanded]) {
          if (isPathWithin(dir, oldPath)) cache.expanded.delete(dir)
        }
        if (wasExpanded && entry.isDir) cache.expanded.add(entry.path)

        const nextDirs: Record<string, DirState> = {}
        for (const [key, value] of Object.entries(cache.dirs)) {
          if (isPathWithin(key, oldPath)) continue
          nextDirs[key] = value
        }
        if (wasExpanded && entry.isDir) nextDirs[entry.path] = EMPTY_DIR
        cache.dirs = nextDirs

        for (const key of [...cache.tokens.keys()]) {
          if (isPathWithin(key, oldPath)) cache.tokens.delete(key)
        }
        for (const key of [...cache.staleDirs]) {
          if (isPathWithin(key, oldPath)) cache.staleDirs.delete(key)
        }
        if (cache.selectedDir && isPathWithin(cache.selectedDir, oldPath)) {
          cache.selectedDir = entry.isDir ? entry.path : dirname(oldPath)
        }
        bump()
        void loadDir(projectRoot, dirname(oldPath))
        if (wasExpanded && entry.isDir) void loadDir(projectRoot, entry.path)
      }
      return true
    } catch (reason) {
      setActionError(errorText(reason))
      return false
    }
  }

  const handleTrashItems = async (
    projectRoot: string,
    items: Pick<DirEntry, 'path' | 'name' | 'isDir'>[],
  ) => {
    const byPath = new Map(items.map((item) => [item.path, item] as const))
    const topLevel = filterOutNestedPaths(
      items.map((item) => item.path),
      isPathWithin,
    )
      .map((path) => byPath.get(path))
      .filter((item): item is Pick<DirEntry, 'path' | 'name' | 'isDir'> => Boolean(item))
    const first = topLevel[0]
    if (!first) return

    const isMac = isMacPlatform()
    const message = isMac
      ? topLevel.length === 1
        ? `Move "${first.name}" to Trash?`
        : `Move ${topLevel.length} items to Trash?`
      : topLevel.length === 1
        ? first.isDir
          ? `Delete folder "${first.name}" and everything inside it? This cannot be undone.`
          : `Delete "${first.name}"? This cannot be undone.`
        : `Delete ${topLevel.length} items? This cannot be undone.`
    const confirmed = await confirmAction(
      message,
      isMac
        ? { title: 'Move to Trash', okLabel: 'Move to Trash', danger: false }
        : { title: 'Delete', danger: true },
    )
    if (!confirmed) return

    if (topLevel.some((item) => ctx.tabs.hasDirtyTabsUnder(item.path, projectRoot))) {
      const ok = await confirmAction(
        'Open tabs inside the selected items have unsaved changes. Delete anyway?',
        {
          title: isMac ? 'Move to Trash' : 'Delete',
          danger: true,
          okLabel: isMac ? 'Move Anyway' : 'Delete Anyway',
        },
      )
      if (!ok) return
    }

    const parentsToReload = new Set<string>()
    const succeeded: Pick<DirEntry, 'path' | 'name' | 'isDir'>[] = []
    let failed = false
    for (const item of topLevel) {
      try {
        await trashEntry(projectRoot, item.path)
        await ctx.tabs.closeTabsUnder(item.path, true, projectRoot)
      } catch (reason) {
        failed = true
        setActionError(errorText(reason))
        continue
      }
      succeeded.push(item)
      parentsToReload.add(dirname(item.path))
      setSelection((current) =>
        pruneSelectionUnder(current, projectRoot, item.path, isPathWithin),
      )
      setRenaming((current) =>
        current &&
        current.projectRoot === projectRoot &&
        isPathWithin(current.path, item.path)
          ? null
          : current,
      )
      const cache = projectTrees.get(projectRoot)
      if (cache) {
        for (const dir of [...cache.expanded]) {
          if (isPathWithin(dir, item.path)) cache.expanded.delete(dir)
        }
        const nextDirs: Record<string, DirState> = {}
        for (const [key, value] of Object.entries(cache.dirs)) {
          if (isPathWithin(key, item.path)) continue
          nextDirs[key] = value
        }
        cache.dirs = nextDirs
        for (const key of [...cache.tokens.keys()]) {
          if (isPathWithin(key, item.path)) cache.tokens.delete(key)
        }
        for (const key of [...cache.staleDirs]) {
          if (isPathWithin(key, item.path)) cache.staleDirs.delete(key)
        }
        if (cache.selectedDir && isPathWithin(cache.selectedDir, item.path)) {
          cache.selectedDir = dirname(item.path)
        }
      }
    }

    for (const dir of parentsToReload) void loadDir(projectRoot, dir)
    bump()
    if (succeeded.length > 0) {
      if (!failed) setActionError(null)
      const done = succeeded[0]
      if (done) {
        ctx.tabs.showNotice(
          isMac
            ? succeeded.length === 1
              ? `Moved "${done.name}" to Trash`
              : `Moved ${succeeded.length} items to Trash`
            : succeeded.length === 1
              ? `Deleted "${done.name}"`
              : `Deleted ${succeeded.length} items`,
        )
      }
    }
  }

  const handleCloseProject = async (projectRoot: string, name: string) => {
    const dirty = tabs.dirtyCounts.get(projectRoot) ?? 0
    if (dirty > 0) {
      const ok = await confirmAction(
        `Close "${name}" and discard ${dirty} unsaved change${dirty === 1 ? '' : 's'}?`,
        { title: 'Close Project', danger: true, okLabel: 'Discard & Close' },
      )
      if (!ok) return
    }
    try {
      await ctx.workspace.closeProject(projectRoot)
    } catch (error) {
      console.error('[farledge] failed to close project', error)
    }
  }

  const openFile = (projectRoot: string, entry: DirEntry) => {
    activateProject(projectRoot)
    const cache = ensureTreeCache(projectRoot)
    cache.selectedDir = dirname(entry.path)
    setActionError(null)
    ctx.tabs.openFile(projectRoot, entry)
  }

  const handleEntryClick = (
    projectRoot: string,
    entry: DirEntry,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => {
    const isToggleMod = isMacPlatform()
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey
    if (event.shiftKey && !event.altKey) {
      event.preventDefault()
      activateProject(projectRoot)
      const cache = ensureTreeCache(projectRoot)
      cache.selectedDir = entry.isDir ? entry.path : dirname(entry.path)
      setSelection((current) =>
        selectRange(current, projectRoot, entry.path, visibleEntryPaths(projectRoot)),
      )
      return
    }
    if (isToggleMod && !event.altKey) {
      event.preventDefault()
      activateProject(projectRoot)
      const cache = ensureTreeCache(projectRoot)
      cache.selectedDir = entry.isDir ? entry.path : dirname(entry.path)
      setSelection((current) => toggleSelection(current, projectRoot, entry.path))
      return
    }
    setSelection(selectSingle(projectRoot, entry.path))
    if (entry.isDir) toggleDir(projectRoot, entry)
    else openFile(projectRoot, entry)
  }

  const renderEntry = (
    projectRoot: string,
    { entry, depth, open }: Extract<TreeRow, { kind: 'entry' }>,
  ): ReactNode => {
    const isProjectActive = projectRoot === activeRoot
    const spec = fileIconSpec(entry.name, entry.extension, entry.isDir, open)
    const Icon = spec.Icon
    const isActiveFile = isProjectActive && !entry.isDir && entry.path === activeTabPath
    const openTab =
      isProjectActive && !entry.isDir
        ? tabs.tabs.find((tab) => tab.kind === 'file' && tab.path === entry.path)
        : undefined
    const badge = isProjectActive && !entry.isDir ? git.badges.get(entry.relativePath) : undefined
    const isDropTarget =
      entry.isDir &&
      dropTarget?.projectRoot === projectRoot &&
      dropTarget.dir === entry.path
    const isSelected = hasSelectedPath(selection, projectRoot, entry.path)
    const isMultiSelected = isSelected && selection.paths.length > 1
    const rowToneClass = isSelected
      ? `bg-accent-soft text-text${isMultiSelected ? ' ring-1 ring-inset ring-accent/40' : ''}`
      : isActiveFile
        ? 'bg-white/[0.05] text-text'
        : 'text-text/85 hover:bg-hover hover:text-text focus-visible:bg-hover'

    return (
      <div
        role="button"
        tabIndex={0}
        data-drop-project={projectRoot}
        data-drop-dir={entry.isDir ? entry.path : dirname(entry.path)}
        title={badge ? `${entry.relativePath} · ${badge.label}` : entry.relativePath}
        onClick={(event) => handleEntryClick(projectRoot, entry, event)}
        onContextMenu={(event) =>
          openContextMenu(
            event,
            entry.isDir
              ? { kind: 'dir', projectRoot, dir: entry.path }
              : { kind: 'file', projectRoot, entry },
          )
        }
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            if (entry.isDir) toggleDir(projectRoot, entry)
            else openFile(projectRoot, entry)
            return
          }
          if (event.target !== event.currentTarget) return
          const isMac = isMacPlatform()
          if (
            event.key === 'F2' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault()
            event.stopPropagation()
            setCreating(null)
            setActionError(null)
            setRenaming({ projectRoot, path: entry.path })
            return
          }
          const isTrashKey = isMac
            ? event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey &&
              event.key === 'Backspace'
            : !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey &&
              event.key === 'Delete'
          if (isTrashKey) {
            event.preventDefault()
            event.stopPropagation()
            const items =
              hasSelectedPath(selection, projectRoot, entry.path) &&
              selection.paths.length > 1
                ? selectedItemsForCopy(projectRoot)
                : [entry]
            void handleTrashItems(projectRoot, items)
            return
          }
          if (!clipboardModifierPressed(event)) return
          const key = event.key.toLowerCase()
          if (key === 'c') {
            event.preventDefault()
            event.stopPropagation()
            if (
              hasSelectedPath(selection, projectRoot, entry.path) &&
              selection.paths.length > 1
            ) {
              handleCopyItems(projectRoot, selectedItemsForCopy(projectRoot))
            } else {
              handleCopyItems(projectRoot, [entry])
            }
          } else if (key === 'v') {
            event.preventDefault()
            event.stopPropagation()
            void handlePaste(projectRoot, entry.isDir ? entry.path : dirname(entry.path))
          }
        }}
        className={`group mx-1.5 flex h-full cursor-default items-center gap-1 rounded-md pr-1 text-[calc(12.5px*var(--ui-scale,1))] outline-none transition-colors ${rowToneClass} ${
          isDropTarget ? 'ring-1 ring-inset ring-accent bg-accent-soft/60' : ''
        }`}
        style={{ paddingLeft: 8 + depth * 12 }}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          {entry.isDir && (
            <ChevronRight
              size={12}
              strokeWidth={2}
              className={`text-faint transition-transform duration-100 ${open ? 'rotate-90' : ''}`}
            />
          )}
        </span>
        <Icon size={14} strokeWidth={1.7} className={`shrink-0 ${spec.className}`} />
        <span
          className={`min-w-0 flex-1 truncate ${
            badge?.conflicted
              ? 'text-danger'
              : badge?.untracked
                ? 'text-sky-200/90'
                : badge
                  ? 'text-text'
                  : ''
          }`}
        >
          {entry.name}
        </span>

        {openTab?.dirty && (
          <span
            className="mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
            title="Unsaved changes"
          />
        )}

        {badge && (
          <span className="mr-0.5 flex shrink-0 items-center group-hover:hidden group-focus-within:hidden">
            <GitBadge code={badge.code} label={badge.label} />
          </span>
        )}

        <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
          <CopyRefButton
            text={formatFileRef(entry.relativePath)}
            title={`Copy reference (${formatFileRef(entry.relativePath)})`}
            className="icon-button h-5 w-5"
            iconSize={11}
            onCopied={(ok, text) =>
              ctx.tabs.showNotice(ok ? `Copied ${text}` : 'Could not copy to clipboard')
            }
          />
          <button
            type="button"
            title={`Rename ${entry.name}`}
            className="icon-button h-5 w-5"
            onClick={(event) => {
              event.stopPropagation()
              setCreating(null)
              setActionError(null)
              setRenaming({ projectRoot, path: entry.path })
            }}
          >
            <Pencil size={11} />
          </button>
          <button
            type="button"
            title={isMacPlatform() ? `Move ${entry.name} to Trash` : `Delete ${entry.name}`}
            className="icon-button h-5 w-5 hover:bg-danger/15 hover:text-danger"
            onClick={(event) => {
              event.stopPropagation()
              void handleTrashItems(projectRoot, [entry])
            }}
          >
            <Trash2 size={11} />
          </button>
        </span>
      </div>
    )
  }

  const renderRow = (projectRoot: string, row: TreeRow): ReactNode => {
    const indent = { paddingLeft: 10 + row.depth * 12 + 20 }
    switch (row.kind) {
      case 'entry':
        return renderEntry(projectRoot, row)
      case 'create':
        return (
          <InlineNameInput
            depth={row.depth}
            kind={row.isDir ? 'dir' : 'file'}
            initialValue=""
            placeholder={row.isDir ? 'folder-name' : 'file-name'}
            onSubmit={handleCreate}
            onCancel={() => setCreating(null)}
          />
        )
      case 'rename':
        return (
          <InlineNameInput
            depth={row.depth}
            kind={row.entry.isDir ? 'dir' : 'file'}
            initialValue={row.entry.name}
            placeholder={row.entry.name}
            onSubmit={handleRename}
            onCancel={() => setRenaming(null)}
          />
        )
      case 'loading':
        return (
          <div className="flex h-full items-center text-[calc(11.5px*var(--ui-scale,1))] text-faint" style={indent}>
            Loading…
          </div>
        )
      case 'empty':
        return (
          <div className="flex h-full items-center text-[calc(11.5px*var(--ui-scale,1))] text-faint/80 italic" style={indent}>
            {row.isRoot ? 'This folder is empty' : 'Empty'}
          </div>
        )
      case 'error':
        return (
          <div
            className="flex h-full items-center justify-between gap-2 pr-2 text-[calc(11.5px*var(--ui-scale,1))] text-danger/90"
            style={indent}
          >
            <span className="truncate" title={row.message}>
              {row.isRoot ? `Cannot read folder: ${row.message}` : 'Cannot read folder'}
            </span>
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[calc(11px*var(--ui-scale,1))] text-muted hover:bg-hover hover:text-text"
              onClick={() => void loadDir(projectRoot, row.dir)}
            >
              Retry
            </button>
          </div>
        )
      case 'refreshFailed':
        return (
          <div className="flex h-full items-center pr-2 text-[calc(11px*var(--ui-scale,1))] text-danger/80" style={indent}>
            <span className="truncate" title={row.message}>
              Refresh failed: {row.message}
            </span>
          </div>
        )
    }
  }

  const activeCache = activeRoot ? projectTrees.get(activeRoot) : undefined
  const activeSelectedDir = activeCache?.selectedDir ?? activeRoot
  const activeTargetLabel = (() => {
    if (!activeRoot || !activeSelectedDir || activeSelectedDir === activeRoot) {
      return 'project root'
    }
    if (isPathWithin(activeSelectedDir, activeRoot)) {
      return activeSelectedDir.slice(activeRoot.length + 1)
    }
    return 'project root'
  })()

  const contextMenuCopyCount = (() => {
    if (!contextMenu || contextMenu.target.kind === 'project') return 1
    const targetPath =
      contextMenu.target.kind === 'file'
        ? contextMenu.target.entry.path
        : contextMenu.target.dir
    return hasSelectedPath(selection, contextMenu.target.projectRoot, targetPath)
      ? selection.paths.length
      : 1
  })()

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border px-2">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!activeRoot}
            className="icon-button h-7 w-7 disabled:opacity-40"
            title={`New file in ${activeTargetLabel}`}
            onClick={() => activeRoot && startCreate(activeRoot, false)}
          >
            <FilePlus2 size={14} />
          </button>
          <button
            type="button"
            disabled={!activeRoot}
            className="icon-button h-7 w-7 disabled:opacity-40"
            title={`New folder in ${activeTargetLabel}`}
            onClick={() => activeRoot && startCreate(activeRoot, true)}
          >
            <FolderPlus size={14} />
          </button>
          <button
            type="button"
            disabled={!activeRoot}
            className="icon-button h-7 w-7 disabled:opacity-40"
            title="Refresh active project"
            onClick={refreshActive}
          >
            <RefreshCw
              size={13.5}
              className={activeRoot && activeCache?.dirs[activeRoot]?.loading ? 'animate-spin' : ''}
            />
          </button>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            className={`icon-button h-7 w-7 ${showHidden ? 'bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent' : ''}`}
            title={showHidden ? 'Hide dotfiles' : 'Show dotfiles'}
            onClick={toggleHidden}
          >
            {showHidden ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
        </div>
      </div>

      {actionError && (
        <div className="mx-2 mt-2 flex items-start gap-1.5 rounded-md border border-danger/25 bg-danger/10 px-2 py-1.5 text-[calc(11px*var(--ui-scale,1))] leading-snug text-danger">
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <button
            type="button"
            className="shrink-0 rounded p-0.5 hover:bg-danger/15"
            title="Dismiss"
            onClick={() => setActionError(null)}
          >
            <X size={11} />
          </button>
        </div>
      )}

      <div ref={attachScroller} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1">
        {openProjects.map((project, index) => {
          const cache = ensureTreeCache(project.root)
          const isActive = project.root === activeRoot
          const isExpanded = expandedRootSet.has(project.root)
          const dirty = tabs.dirtyCounts.get(project.root) ?? 0
          const gitChanges = git.changeCounts.get(project.root) ?? 0
          const FolderIcon = isExpanded ? FolderOpen : Folder
          const isProjectDropTarget =
            dropTarget?.projectRoot === project.root && dropTarget.dir === project.root

          return (
            <section
              key={project.root}
              data-drop-project={project.root}
              data-drop-dir={project.root}
              className={index > 0 ? 'mt-1 border-t border-border/70 pt-1' : ''}
            >
              <div
                role="button"
                tabIndex={0}
                data-project-root={project.root}
                aria-expanded={isExpanded}
                title={project.root}
                onClick={() => {
                  setSelection(EMPTY_SELECTION)
                  handleProjectHeaderClick(project.root)
                }}
                onContextMenu={(event) =>
                  openContextMenu(event, {
                    kind: 'project',
                    projectRoot: project.root,
                    dir: project.root,
                  })
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    handleProjectHeaderClick(project.root)
                    return
                  }
                  if (
                    event.target !== event.currentTarget ||
                    !clipboardModifierPressed(event) ||
                    event.key.toLowerCase() !== 'v'
                  ) {
                    return
                  }
                  event.preventDefault()
                  event.stopPropagation()
                  void handlePaste(project.root, project.root)
                }}
                className={`group relative mx-1 flex h-[28px] cursor-default items-center gap-1 rounded-md pr-1 pl-1.5 text-[calc(12px*var(--ui-scale,1))] outline-none transition-colors ${
                  isActive
                    ? 'bg-white/[0.045] text-text'
                    : 'text-muted hover:bg-hover hover:text-text focus-visible:bg-hover'
                } ${
                  isProjectDropTarget ? 'ring-1 ring-inset ring-accent bg-accent-soft/60' : ''
                }`}
              >
                {isActive && (
                  <span className="pointer-events-none absolute top-1 bottom-1 left-0 w-[2px] rounded-full bg-accent/85" />
                )}
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                  <ChevronRight
                    size={12}
                    strokeWidth={2}
                    className={`text-faint transition-transform duration-100 ${
                      isExpanded ? 'rotate-90' : ''
                    }`}
                  />
                </span>
                <FolderIcon
                  size={13.5}
                  strokeWidth={1.8}
                  className={`shrink-0 ${isActive ? 'text-sky-300/90' : 'text-faint'}`}
                />
                <span className="min-w-0 flex-1 truncate font-semibold tracking-tight">
                  {project.name}
                </span>

                <span className="flex shrink-0 items-center gap-1.5 pr-1 group-hover:hidden group-focus-within:hidden">
                  {dirty > 0 && (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-warning"
                      title={`${dirty} unsaved ${dirty === 1 ? 'file' : 'files'}`}
                    />
                  )}
                  {gitChanges > 0 && (
                    <span
                      className="rounded-full bg-white/[0.06] px-1.5 py-px text-[calc(9.5px*var(--ui-scale,1))] font-medium text-muted tabular-nums"
                      title={`${gitChanges} Git ${gitChanges === 1 ? 'change' : 'changes'}`}
                    >
                      {gitChanges}
                    </span>
                  )}
                </span>

                <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
                  <button
                    type="button"
                    title={`New file in ${project.name}`}
                    className="icon-button h-5 w-5"
                    onClick={(event) => {
                      event.stopPropagation()
                      startCreate(project.root, false, project.root)
                    }}
                  >
                    <FilePlus2 size={11} />
                  </button>
                  <button
                    type="button"
                    title={`Open "${project.name}" in a new window`}
                    className="icon-button h-5 w-5"
                    onClick={(event) => {
                      event.stopPropagation()
                      void ctx.workspace.openInNewWindow(project.root).catch((error) => {
                        console.error('[farledge] failed to open new window', error)
                      })
                    }}
                  >
                    <ExternalLink size={10.5} />
                  </button>
                  <button
                    type="button"
                    title={`Close "${project.name}"`}
                    className="icon-button h-5 w-5 hover:bg-danger/15 hover:text-danger"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleCloseProject(project.root, project.name)
                    }}
                  >
                    <X size={11} />
                  </button>
                </span>
              </div>

              {isExpanded && (
                <div className="pt-0.5 pb-1">
                  <VirtualRows
                    rows={buildTreeRows(cache, project.root, creating, renaming)}
                    scroller={scroller}
                    renderRow={(row) => renderRow(project.root, row)}
                    isPinned={isInputRow}
                    rowHeight={rowHeight}
                  />
                </div>
              )}
            </section>
          )
        })}
      </div>

      {contextMenu && (
        <TreeContextMenu
          target={contextMenu.target}
          x={contextMenu.x}
          y={contextMenu.y}
          canPaste={clipboard.length > 0 || systemHasFiles}
          copyCount={contextMenuCopyCount}
          isMac={isMacPlatform()}
          scroller={scroller}
          onAction={handleContextMenuAction}
          onClose={closeContextMenu}
        />
      )}
    </div>
  )
}
