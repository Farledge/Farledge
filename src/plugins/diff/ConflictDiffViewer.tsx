import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { MergeView, unifiedMergeView } from '@codemirror/merge'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  Check,
  Columns2,
  FileWarning,
  GitCompare,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Rows3,
} from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readTextFile } from '../../core/ipc/fs'
import { useTabs } from '../../core/hooks/useCordis'
import type { ConflictDiffMeta } from './index'
import { farledgeEditorExtensions } from '../shared/editorTheme'
import { loadLanguageExtension } from '../shared/languages'
import { FileNotice } from '../shared/FileNotice'

type ConflictMode = 'split' | 'unified'

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function ConflictUnavailable({
  title,
  description,
  onClose,
}: {
  title: string
  description: string
  onClose: () => void
}) {
  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="animate-fade-in flex w-full max-w-sm flex-col items-center rounded-xl border border-border bg-panel/80 px-8 py-9 text-center shadow-xl shadow-black/20">
        <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-xl bg-white/[0.05] text-muted">
          <Check size={20} strokeWidth={1.7} />
        </div>
        <h2 className="text-[14px] font-medium text-text">{title}</h2>
        <p className="mt-1.5 max-w-[300px] text-[12px] leading-relaxed text-muted">
          {description}
        </p>
        <button
          type="button"
          onClick={onClose}
          className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-text transition-colors hover:bg-white/[0.11]"
        >
          Close
        </button>
      </div>
    </div>
  )
}

/**
 * Side-by-side / inline comparison between the current disk contents and the
 * unsaved draft of a file that changed on disk while being edited.
 */
export function ConflictDiffViewer({ ctx, tab }: ViewerProps) {
  const conflictMeta = tab.meta as ConflictDiffMeta | undefined
  const sourceTabId = conflictMeta?.sourceTabId ?? null
  // Subscribe so the view reacts when the source tab is resolved or closed.
  const tabsSnapshot = useTabs()
  const sourceTab = sourceTabId
    ? (tabsSnapshot.tabs.find((item) => item.id === sourceTabId) ??
      ctx.tabs.getTab(sourceTabId, tab.root))
    : undefined
  const sourceUsable = Boolean(sourceTab && sourceTab.dirty)
  const draftText = sourceTabId
    ? (ctx.tabs.getDraft(sourceTabId, tab.root) ?? sourceTab?.content ?? '')
    : ''

  const [disk, setDisk] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  const [loadTick, setLoadTick] = useState(0)
  const [mode, setMode] = useState<ConflictMode>(
    () => ctx.settings.getSnapshot().settings.diff.defaultMode,
  )
  const [rendering, setRendering] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)

  // Read the live disk side. Refresh re-runs this effect.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    readTextFile(tab.root, tab.path)
      .then((result) => {
        if (cancelled) return
        if (result.binary) {
          setNotice('binary')
          setDisk(null)
        } else if (result.tooLarge) {
          setNotice('tooLarge')
          setDisk(null)
        } else {
          setNotice(null)
          setDisk(result.content)
        }
        setLoading(false)
      })
      .catch((reason) => {
        if (cancelled) return
        setError(errorText(reason))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab.root, tab.path, loadTick])

  const showBody = sourceUsable && disk !== null && !error && !notice

  // Build / destroy the MergeView or unified editor when either side changes.
  useEffect(() => {
    if (!showBody || disk === null) return
    const host = hostRef.current
    if (!host) return

    let cancelled = false
    let merge: MergeView | null = null
    let view: EditorView | null = null
    setRendering(true)
    host.innerHTML = ''

    const run = async () => {
      let language: Extension = []
      try {
        language = await loadLanguageExtension(tab.extension, tab.name)
      } catch (langError) {
        console.warn('[farledge] conflict diff language support failed to load', langError)
      }
      if (cancelled) return
      host.innerHTML = ''
      const readOnly: Extension[] = [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
      ]
      try {
        if (mode === 'split') {
          const base: Extension[] = [
            basicSetup,
            ...farledgeEditorExtensions,
            language,
            ...readOnly,
          ]
          merge = new MergeView({
            a: { doc: disk, extensions: base },
            b: { doc: draftText, extensions: base },
            parent: host,
            orientation: 'a-b',
            gutter: true,
            highlightChanges: true,
          })
        } else {
          view = new EditorView({
            state: EditorState.create({
              doc: draftText,
              extensions: [
                basicSetup,
                ...farledgeEditorExtensions,
                language,
                ...readOnly,
                unifiedMergeView({
                  original: disk,
                  mergeControls: false,
                  highlightChanges: true,
                  gutter: true,
                }),
              ],
            }),
            parent: host,
          })
        }
      } catch (renderError) {
        console.error('[farledge] failed to render conflict diff', renderError)
        if (!cancelled) setError(errorText(renderError))
      } finally {
        if (!cancelled) setRendering(false)
      }
    }

    void run()

    return () => {
      cancelled = true
      merge?.destroy()
      view?.destroy()
      host.innerHTML = ''
    }
  }, [showBody, disk, draftText, mode, tab.extension, tab.name])

  const closeConflictTab = async () => {
    await ctx.tabs.closeTab(tab.id, true, tab.root)
  }

  const closeAndActivateSource = async (sourceId: string) => {
    await ctx.tabs.closeTab(tab.id, true, tab.root)
    if (ctx.tabs.getTab(sourceId, tab.root)) {
      ctx.tabs.setActive(sourceId, tab.root)
    }
  }

  if (!conflictMeta) {
    return (
      <ConflictUnavailable
        title="Nothing to compare"
        description="This conflict tab is missing the source file it belongs to."
        onClose={() => void closeConflictTab()}
      />
    )
  }

  if (!sourceTab) {
    return (
      <ConflictUnavailable
        title="Source tab closed"
        description="The original file tab is no longer open, so there are no unsaved edits to compare."
        onClose={() => void closeConflictTab()}
      />
    )
  }

  if (!sourceTab.dirty) {
    return (
      <ConflictUnavailable
        title="Conflict resolved"
        description="This file no longer has unsaved edits to compare with disk."
        onClose={() => void closeConflictTab()}
      />
    )
  }

  const handleReloadFromDisk = () => {
    ctx.tabs.reloadTab(conflictMeta.sourceTabId, tab.root)
    void closeAndActivateSource(conflictMeta.sourceTabId)
  }

  const handleKeepMine = async () => {
    await ctx.tabs.dismissExternalChange(conflictMeta.sourceTabId, tab.root)
    await closeAndActivateSource(conflictMeta.sourceTabId)
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      {/* Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <GitCompare size={13} className="shrink-0 text-danger" />
          <span className="truncate font-mono text-[11.5px] text-text/85" title={tab.path}>
            {tab.relativePath}
          </span>
          <span className="shrink-0 rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-medium text-danger">
            Conflict
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
            <button
              type="button"
              title="Side by Side comparison"
              onClick={() => setMode('split')}
              className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                mode === 'split'
                  ? 'bg-white/[0.09] text-text'
                  : 'text-muted hover:text-text'
              }`}
            >
              <Columns2 size={11.5} />
              Side by Side
            </button>
            <button
              type="button"
              title="Unified inline comparison"
              onClick={() => setMode('unified')}
              className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                mode === 'unified'
                  ? 'bg-white/[0.09] text-text'
                  : 'text-muted hover:text-text'
              }`}
            >
              <Rows3 size={11.5} />
              Unified
            </button>
          </div>

          <button
            type="button"
            title="Re-read disk contents"
            onClick={() => setLoadTick((tick) => tick + 1)}
            className="icon-button h-7 w-7"
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>

          <button
            type="button"
            title="Discard your edits and reload this file from disk"
            onClick={handleReloadFromDisk}
            className="inline-flex items-center gap-1 rounded-md bg-warning/20 px-2 py-1 text-[11px] font-medium text-warning transition-colors hover:bg-warning/30"
          >
            <RotateCcw size={12} />
            Reload from Disk
          </button>
          <button
            type="button"
            title="Keep your edits and rebase them on the disk contents"
            onClick={() => void handleKeepMine()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-text transition-colors hover:bg-hover"
          >
            <Check size={12} />
            Keep Mine
          </button>
        </div>
      </div>

      {/* Labels */}
      {showBody && disk !== null && (
        <div className="flex shrink-0 border-b border-border bg-panel/30 text-[10.5px] text-faint">
          {mode === 'split' ? (
            <>
              <div className="flex w-1/2 min-w-0 items-center gap-1.5 border-r border-border px-4 py-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning/80" />
                <span className="shrink-0 font-medium text-muted">On Disk</span>
                <span className="truncate font-mono text-faint/80">{tab.relativePath}</span>
              </div>
              <div className="flex w-1/2 min-w-0 items-center gap-1.5 px-4 py-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent/80" />
                <span className="shrink-0 font-medium text-muted">Your Unsaved Edits</span>
                <span className="truncate font-mono text-faint/80">{tab.relativePath}</span>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5 px-4 py-1">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning/80" />
              <span className="shrink-0 font-medium text-muted">On Disk</span>
              <span className="shrink-0 text-faint/60">→</span>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent/80" />
              <span className="shrink-0 font-medium text-muted">Your Unsaved Edits</span>
              <span className="truncate font-mono text-faint/80">{tab.relativePath}</span>
            </div>
          )}
        </div>
      )}

      {/* Body */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {error ? (
          <FileNotice
            root={tab.root}
            path={tab.path}
            tone="error"
            icon={<FileWarning size={22} strokeWidth={1.7} />}
            title="Could not compare this file"
            description={error}
          />
        ) : notice === 'binary' ? (
          <FileNotice
            root={tab.root}
            path={tab.path}
            icon={<FileWarning size={22} strokeWidth={1.7} />}
            title="Binary file — comparison not available"
            description="The file on disk contains binary data, so Farledge cannot show a text comparison. Reload from Disk or Keep Mine to resolve the conflict."
          />
        ) : notice === 'tooLarge' ? (
          <FileNotice
            root={tab.root}
            path={tab.path}
            icon={<FileWarning size={22} strokeWidth={1.7} />}
            title="File is too large to compare"
            description="The file on disk exceeds the 5 MB text preview limit. Reload from Disk or Keep Mine to resolve the conflict."
          />
        ) : disk === null ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <LoaderCircle size={14} className="animate-spin" />
            Reading disk contents…
          </div>
        ) : (
          <div className="relative h-full w-full">
            <div
              ref={hostRef}
              className={`diff-editor-host h-full w-full ${
                mode === 'split' ? 'diff-merge-host' : 'diff-unified-host'
              }`}
            />
            {rendering && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-app/60 text-xs text-muted">
                <LoaderCircle size={14} className="mr-2 animate-spin" />
                Rendering comparison…
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
