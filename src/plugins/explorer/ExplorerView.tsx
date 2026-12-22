import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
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
import { createEntry, deleteEntry, listDir, renameEntry } from '../../core/ipc/fs'
import { useCordis, useGit, useTabs, useWorkspace } from '../../core/hooks/useCordis'
import { confirmAction } from '../../core/dialog'
import { dirname } from '../../lib/format'
import { isPathWithin } from '../../lib/path'
import { fileIconSpec } from '../../components/FileIcon'
import { GitBadge } from '../../components/GitBadge'

interface DirState {
  entries: DirEntry[]
  loading: boolean
  error: string | null
  loaded: boolean
}

const EMPTY_DIR: DirState = { entries: [], loading: false, error: null, loaded: false }

/** Per-project tree cache kept alive while a project remains open in this window. */
interface ProjectTreeCache {
  expanded: Set<string>
  dirs: Record<string, DirState>
  selectedDir: string | null
  tokens: Map<string, number>
  staleDirs: Set<string>
}

const projectTrees = new Map<string, ProjectTreeCache>()

function ensureTreeCache(root: string): ProjectTreeCache {
  let cache = projectTrees.get(root)
  if (!cache) {
    cache = {
      expanded: new Set([root]),
      dirs: {},
      selectedDir: root,
      tokens: new Map(),
      staleDirs: new Set(),
    }
    projectTrees.set(root, cache)
  }
  return cache
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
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
      className="flex h-[26px] items-center gap-1 pr-2"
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
        className="h-[22px] min-w-0 flex-1 rounded-[5px] border border-accent/60 bg-app px-1.5 text-[12px] text-text outline-none placeholder:text-faint focus:ring-1 focus:ring-accent/30"
      />
    </div>
  )
}

export function ExplorerView() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const tabs = useTabs()
  const git = useGit()
  const openProjects = workspace.openProjects
  const activeRoot = workspace.activeRoot

  const [, setTreeVersion] = useState(0)
  const bump = useCallback(() => setTreeVersion((v) => v + 1), [])

  const [showHidden, setShowHidden] = useState<boolean>(() => {
    try {
      return globalThis.localStorage?.getItem('farledge.explorer.showHidden') === '1'
    } catch {
      return false
    }
  })
  const [creating, setCreating] = useState<{
    projectRoot: string
    parentDir: string
    isDir: boolean
  } | null>(null)
  const [renaming, setRenaming] = useState<{ projectRoot: string; path: string } | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const activeRootRef = useRef<string | null>(activeRoot)
  const showHiddenRef = useRef(showHidden)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  activeRootRef.current = activeRoot
  showHiddenRef.current = showHidden

  const loadDir = useCallback(
    async (projectRoot: string, dir: string) => {
      const cache = ensureTreeCache(projectRoot)
      const token = (cache.tokens.get(dir) ?? 0) + 1
      cache.tokens.set(dir, token)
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
      } catch (reason) {
        const live = projectTrees.get(projectRoot)
        if (!live || live.tokens.get(dir) !== token) return
        const current = live.dirs[dir] ?? EMPTY_DIR
        live.dirs = {
          ...live.dirs,
          [dir]: { ...current, loading: false, error: errorText(reason), loaded: true },
        }
        bump()
      }
    },
    [bump],
  )

  const flushStaleForProject = useCallback(
    (projectRoot: string) => {
      const cache = projectTrees.get(projectRoot)
      if (!cache || cache.staleDirs.size === 0) return
      const pending = [...cache.staleDirs]
      cache.staleDirs.clear()
      for (const dir of pending) {
        if (dir === projectRoot || cache.expanded.has(dir)) {
          void loadDir(projectRoot, dir)
        }
      }
    },
    [loadDir],
  )

  // Ensure every open project has a tree cache and initial root load when expanded.
  useEffect(() => {
    let mutated = false
    for (const project of openProjects) {
      const cache = ensureTreeCache(project.root)
      if (cache.expanded.has(project.root) && !cache.dirs[project.root]?.loaded && !cache.dirs[project.root]?.loading) {
        void loadDir(project.root, project.root)
        mutated = true
      }
    }
    if (mutated) bump()
  }, [openProjects, loadDir, bump])

  // Flush stale dirs when switching back to a project.
  useEffect(() => {
    if (!activeRoot) return
    const cache = projectTrees.get(activeRoot)
    if (cache && cache.expanded.has(activeRoot)) {
      flushStaleForProject(activeRoot)
    }
  }, [activeRoot, flushStaleForProject])

  // Refresh affected expanded directories; background/collapsed projects stay lazy.
  useEffect(() => {
    const pendingByRoot = new Map<string, Set<string>>()
    const timers = new Map<string, number>()

    const flush = (targetRoot: string) => {
      timers.delete(targetRoot)
      const pending = pendingByRoot.get(targetRoot)
      pendingByRoot.delete(targetRoot)
      const cache = projectTrees.get(targetRoot)
      if (!cache || !pending) return
      const watchedDirs = new Set<string>([targetRoot, ...cache.expanded])
      const targets = new Set<string>()
      for (const changed of pending) {
        const parent = dirname(changed)
        for (const dir of watchedDirs) {
          if (changed === dir || parent === dir) targets.add(dir)
        }
      }
      const isActiveAndOpen =
        activeRootRef.current === targetRoot && cache.expanded.has(targetRoot)
      for (const dir of targets) {
        if (dir !== targetRoot && !cache.expanded.has(dir)) continue
        if (isActiveAndOpen) {
          void loadDir(targetRoot, dir)
        } else {
          cache.staleDirs.add(dir)
        }
      }
    }

    const offChange = ctx.workspace.onChange((payload) => {
      const targetRoot = payload.root
      if (!projectTrees.has(targetRoot)) return
      let pending = pendingByRoot.get(targetRoot)
      if (!pending) {
        pending = new Set()
        pendingByRoot.set(targetRoot, pending)
      }
      for (const path of payload.paths) pending.add(path)
      const previous = timers.get(targetRoot)
      if (previous !== undefined) window.clearTimeout(previous)
      timers.set(targetRoot, window.setTimeout(() => flush(targetRoot), 90))
    })

    const offClose = ctx.workspace.onProjectClose((closedRoot) => {
      projectTrees.delete(closedRoot)
      const timer = timers.get(closedRoot)
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timers.delete(closedRoot)
      }
      pendingByRoot.delete(closedRoot)
      setCreating((current) => (current?.projectRoot === closedRoot ? null : current))
      setRenaming((current) => (current?.projectRoot === closedRoot ? null : current))
      bump()
    })

    return () => {
      offChange()
      offClose()
      for (const timer of timers.values()) window.clearTimeout(timer)
    }
  }, [ctx, loadDir, bump])

  if (openProjects.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-faint">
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
    if (!cache.expanded.has(dir)) {
      cache.expanded.add(dir)
      if (!cache.dirs[dir]?.loaded) void loadDir(projectRoot, dir)
      else flushStaleForProject(projectRoot)
      bump()
    }
  }

  const handleProjectHeaderClick = (projectRoot: string) => {
    const cache = ensureTreeCache(projectRoot)
    if (activeRoot !== projectRoot) {
      ctx.workspace.switchProject(projectRoot)
      if (!cache.expanded.has(projectRoot)) {
        cache.expanded.add(projectRoot)
        if (!cache.dirs[projectRoot]?.loaded) void loadDir(projectRoot, projectRoot)
        else flushStaleForProject(projectRoot)
      }
      bump()
      return
    }
    if (cache.expanded.has(projectRoot)) {
      cache.expanded.delete(projectRoot)
    } else {
      cache.expanded.add(projectRoot)
      if (!cache.dirs[projectRoot]?.loaded) void loadDir(projectRoot, projectRoot)
      else flushStaleForProject(projectRoot)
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
    cache.staleDirs.clear()
    const targets = new Set<string>([activeRoot, ...cache.expanded])
    for (const dir of targets) {
      if (dir === activeRoot || cache.expanded.has(dir)) {
        void loadDir(activeRoot, dir)
      }
    }
  }

  const toggleHidden = () => {
    const next = !showHidden
    setShowHidden(next)
    showHiddenRef.current = next
    try {
      globalThis.localStorage?.setItem('farledge.explorer.showHidden', next ? '1' : '0')
    } catch {
      // ignore storage failures
    }
    for (const [cacheRoot, cache] of projectTrees) {
      const targets = new Set<string>([cacheRoot, ...cache.expanded])
      for (const dir of targets) {
        if (dir !== cacheRoot && !cache.expanded.has(dir)) continue
        if (cacheRoot === activeRoot) {
          void loadDir(cacheRoot, dir)
        } else {
          cache.staleDirs.add(dir)
        }
      }
    }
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
    const affectedDirty =
      activeRoot === projectRoot &&
      tabs.tabs.some((tab) => tab.dirty && isPathWithin(tab.path, oldPath))
    if (
      affectedDirty &&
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

  const handleDelete = async (projectRoot: string, entry: DirEntry) => {
    const isTree = entry.isDir
    const message = isTree
      ? `Delete folder "${entry.name}" and everything inside it? This cannot be undone.`
      : `Delete "${entry.name}"? This cannot be undone.`
    if (!(await confirmAction(message, { title: 'Delete', danger: true }))) return
    const affectedDirty =
      activeRoot === projectRoot &&
      tabs.tabs.some((tab) => tab.dirty && isPathWithin(tab.path, entry.path))
    if (
      affectedDirty &&
      !(await confirmAction('Open tabs inside this item have unsaved changes. Delete anyway?', {
        title: 'Delete',
        danger: true,
        okLabel: 'Delete Anyway',
      }))
    ) {
      return
    }
    try {
      await deleteEntry(projectRoot, entry.path)
      await ctx.tabs.closeTabsUnder(entry.path, true, projectRoot)
      setActionError(null)
      setRenaming((current) =>
        current && current.projectRoot === projectRoot && current.path === entry.path
          ? null
          : current,
      )

      const cache = projectTrees.get(projectRoot)
      if (cache) {
        for (const dir of [...cache.expanded]) {
          if (isPathWithin(dir, entry.path)) cache.expanded.delete(dir)
        }
        const nextDirs: Record<string, DirState> = {}
        for (const [key, value] of Object.entries(cache.dirs)) {
          if (isPathWithin(key, entry.path)) continue
          nextDirs[key] = value
        }
        cache.dirs = nextDirs
        for (const key of [...cache.tokens.keys()]) {
          if (isPathWithin(key, entry.path)) cache.tokens.delete(key)
        }
        for (const key of [...cache.staleDirs]) {
          if (isPathWithin(key, entry.path)) cache.staleDirs.delete(key)
        }
        if (cache.selectedDir && isPathWithin(cache.selectedDir, entry.path)) {
          cache.selectedDir = dirname(entry.path)
        }
        bump()
      }
      void loadDir(projectRoot, dirname(entry.path))
    } catch (reason) {
      setActionError(errorText(reason))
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

  const renderDir = (projectRoot: string, dir: string, depth: number): ReactNode => {
    const cache = ensureTreeCache(projectRoot)
    const state = cache.dirs[dir] ?? EMPTY_DIR
    const isRoot = dir === projectRoot
    const isProjectActive = projectRoot === activeRoot
    const nodes: ReactNode[] = []

    if (creating && creating.projectRoot === projectRoot && creating.parentDir === dir) {
      nodes.push(
        <InlineNameInput
          key={`create:${projectRoot}:${dir}:${creating.isDir ? 'dir' : 'file'}`}
          depth={depth}
          kind={creating.isDir ? 'dir' : 'file'}
          initialValue=""
          placeholder={creating.isDir ? 'folder-name' : 'file-name'}
          onSubmit={handleCreate}
          onCancel={() => setCreating(null)}
        />,
      )
    }

    if (state.error && state.entries.length === 0) {
      nodes.push(
        <div
          key={`error:${dir}`}
          className="flex items-center justify-between gap-2 py-1 pr-2 text-[11.5px] text-danger/90"
          style={{ paddingLeft: 10 + depth * 12 + 20 }}
        >
          <span className="truncate" title={state.error}>
            {isRoot ? `Cannot read folder: ${state.error}` : 'Cannot read folder'}
          </span>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-hover hover:text-text"
            onClick={() => void loadDir(projectRoot, dir)}
          >
            Retry
          </button>
        </div>,
      )
    }

    if (!state.loaded && state.loading) {
      nodes.push(
        <div
          key={`loading:${dir}`}
          className="py-1 text-[11.5px] text-faint"
          style={{ paddingLeft: 10 + depth * 12 + 20 }}
        >
          Loading…
        </div>,
      )
    } else if (
      state.loaded &&
      !state.loading &&
      state.entries.length === 0 &&
      !(creating?.projectRoot === projectRoot && creating.parentDir === dir)
    ) {
      nodes.push(
        <div
          key={`empty:${dir}`}
          className="py-1 text-[11.5px] text-faint/80 italic"
          style={{ paddingLeft: 10 + depth * 12 + 20 }}
        >
          {isRoot ? 'This folder is empty' : 'Empty'}
        </div>,
      )
    }

    for (const entry of state.entries) {
      if (renaming && renaming.projectRoot === projectRoot && renaming.path === entry.path) {
        nodes.push(
          <InlineNameInput
            key={`rename:${entry.path}`}
            depth={depth}
            kind={entry.isDir ? 'dir' : 'file'}
            initialValue={entry.name}
            placeholder={entry.name}
            onSubmit={handleRename}
            onCancel={() => setRenaming(null)}
          />,
        )
        continue
      }

      const open = entry.isDir && cache.expanded.has(entry.path)
      const spec = fileIconSpec(entry.name, entry.extension, entry.isDir, open)
      const Icon = spec.Icon
      const isActiveFile = isProjectActive && !entry.isDir && entry.path === activeTabPath
      const openTab =
        isProjectActive && !entry.isDir
          ? tabs.tabs.find((tab) => tab.kind === 'file' && tab.path === entry.path)
          : undefined
      const badge = isProjectActive && !entry.isDir ? git.badges.get(entry.relativePath) : undefined

      nodes.push(
        <div
          key={entry.path}
          role="button"
          tabIndex={0}
          title={badge ? `${entry.relativePath} · ${badge.label}` : entry.relativePath}
          onClick={() => (entry.isDir ? toggleDir(projectRoot, entry) : openFile(projectRoot, entry))}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (entry.isDir) toggleDir(projectRoot, entry)
              else openFile(projectRoot, entry)
            }
          }}
          className={`group mx-1.5 flex h-[26px] cursor-default items-center gap-1 rounded-md pr-1 text-[12.5px] outline-none transition-colors ${
            isActiveFile
              ? 'bg-accent-soft text-text'
              : 'text-text/85 hover:bg-hover hover:text-text focus-visible:bg-hover'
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
              title={`Delete ${entry.name}`}
              className="icon-button h-5 w-5 hover:bg-danger/15 hover:text-danger"
              onClick={(event) => {
                event.stopPropagation()
                void handleDelete(projectRoot, entry)
              }}
            >
              <Trash2 size={11} />
            </button>
          </span>
        </div>,
      )

      if (entry.isDir && open) {
        nodes.push(
          <div key={`children:${entry.path}`}>{renderDir(projectRoot, entry.path, depth + 1)}</div>,
        )
      }
    }

    if (state.error && state.entries.length > 0) {
      nodes.push(
        <div
          key={`stale-error:${dir}`}
          className="py-1 pr-2 text-[11px] text-danger/80"
          style={{ paddingLeft: 10 + depth * 12 + 20 }}
        >
          Refresh failed: {state.error}
        </div>,
      )
    }

    return <>{nodes}</>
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
        <div className="mx-2 mt-2 flex items-start gap-1.5 rounded-md border border-danger/25 bg-danger/10 px-2 py-1.5 text-[11px] leading-snug text-danger">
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

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1">
        {openProjects.map((project, index) => {
          const cache = ensureTreeCache(project.root)
          const isActive = project.root === activeRoot
          const isExpanded = cache.expanded.has(project.root)
          const dirty = tabs.dirtyCounts.get(project.root) ?? 0
          const gitChanges = git.changeCounts.get(project.root) ?? 0
          const FolderIcon = isExpanded ? FolderOpen : Folder

          return (
            <section
              key={project.root}
              className={index > 0 ? 'mt-1 border-t border-border/70 pt-1' : ''}
            >
              <div
                role="button"
                tabIndex={0}
                data-project-root={project.root}
                aria-expanded={isExpanded}
                title={project.root}
                onClick={() => handleProjectHeaderClick(project.root)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    handleProjectHeaderClick(project.root)
                  }
                }}
                className={`group relative mx-1 flex h-[28px] cursor-default items-center gap-1 rounded-md pr-1 pl-1.5 text-[12px] outline-none transition-colors ${
                  isActive
                    ? 'bg-white/[0.045] text-text'
                    : 'text-muted hover:bg-hover hover:text-text focus-visible:bg-hover'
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
                      className="rounded-full bg-white/[0.06] px-1.5 py-px text-[9.5px] font-medium text-muted tabular-nums"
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

              {isExpanded && <div className="pt-0.5 pb-1">{renderDir(project.root, project.root, 1)}</div>}
            </section>
          )
        })}
      </div>
    </div>
  )
}
