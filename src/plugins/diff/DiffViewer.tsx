import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { MergeView, unifiedMergeView } from '@codemirror/merge'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  Columns2,
  FileWarning,
  FolderOpen,
  GitCompare,
  ListCollapse,
  LoaderCircle,
  MessageSquarePlus,
  RefreshCw,
  Rows3,
  TriangleAlert,
} from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { gitDiffFile, type GitDiffSection, type GitFileDiff } from '../../core/ipc/git'
import { useGit } from '../../core/hooks/useCordis'
import { diffSectionLabel, type DiffTabMeta } from './index'
import { basename, shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { usePaneId } from '../../components/PaneContext'
import { joinPath } from '../../lib/path'
import { farledgeEditorExtensions } from '../shared/editorTheme'
import { loadLanguageExtension } from '../shared/languages'
import { selectionFromView } from '../shared/selection'
import { FileNotice } from '../shared/FileNotice'

type DiffMode = 'split' | 'unified'

const SECTION_TONE: Record<GitDiffSection, string> = {
  staged: 'bg-accent/15 text-accent',
  unstaged: 'bg-warning/15 text-warning',
  untracked: 'bg-sky-400/15 text-sky-300',
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function sameDiff(a: GitFileDiff, b: GitFileDiff): boolean {
  return (Object.keys(b) as (keyof GitFileDiff)[]).every((key) => a[key] === b[key])
}

export function DiffViewer({ ctx, tab }: ViewerProps) {
  const paneId = usePaneId()
  const git = useGit()
  const diffMeta = tab.meta as DiffTabMeta | undefined
  const section: GitDiffSection = diffMeta?.section ?? 'unstaged'
  const repoPath = diffMeta?.repoPath ?? ''
  const displayPath = diffMeta?.relativePath ?? diffMeta?.repoPath ?? tab.relativePath
  const absolutePath = diffMeta?.relativePath
    ? joinPath(tab.root, diffMeta.relativePath)
    : diffMeta
      ? joinPath(tab.root, diffMeta.repoPath)
      : tab.path

  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadTick, setLoadTick] = useState(0)
  const [mode, setMode] = useState<DiffMode>(
    () => ctx.settings.getSnapshot().settings.diff.defaultMode,
  )
  const [collapse, setCollapse] = useState<boolean>(
    () => ctx.settings.getSnapshot().settings.diff.collapseUnchanged,
  )
  const [rendering, setRendering] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  /** The diff editor (a, b, or unified) that most recently had focus. */
  const activeEditorRef = useRef<EditorView | null>(null)

  useEffect(() => {
    ctx.tabs.setSelectionProvider(
      tab.id,
      () => {
        const view = activeEditorRef.current
        return view ? selectionFromView(view) : null
      },
      tab.root,
      paneId,
    )
    return () => {
      activeEditorRef.current = null
      ctx.tabs.setSelectionProvider(tab.id, null, tab.root, paneId)
    }
  }, [ctx, tab.id, tab.root, paneId])

  // Fetch the diff whenever the tab / section / watcher-driven status changes.
  useEffect(() => {
    if (!diffMeta) {
      setError('This tab has no diff metadata')
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    gitDiffFile(tab.root, repoPath, section)
      .then((result) => {
        if (cancelled) return
        // Status refreshes often leave this file untouched; keeping the same object
        // avoids rebuilding the editor and losing the scroll position.
        setDiff((current) => (current && sameDiff(current, result) ? current : result))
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.root, repoPath, section, loadTick, git.lastUpdatedAt])

  const showBody = diff !== null && !diff.isBinary && !diff.tooLarge

  // Build / destroy CodeMirror MergeView or unified editor when inputs change.
  useEffect(() => {
    if (!showBody || !diff) return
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
        console.warn('[farledge] diff language support failed to load', langError)
      }
      if (cancelled) return
      host.innerHTML = ''
      const readOnly: Extension[] = [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
      ]
      const trackFocus = EditorView.updateListener.of((update) => {
        if (update.focusChanged && update.view.hasFocus) {
          activeEditorRef.current = update.view
        }
      })
      const collapseConfig = collapse ? { margin: 3, minSize: 4 } : undefined
      try {
        if (mode === 'split') {
          const base: Extension[] = [
            basicSetup,
            ...farledgeEditorExtensions,
            language,
            ...readOnly,
            trackFocus,
          ]
          merge = new MergeView({
            a: { doc: diff.original, extensions: base },
            b: { doc: diff.modified, extensions: base },
            parent: host,
            orientation: 'a-b',
            gutter: true,
            highlightChanges: true,
            collapseUnchanged: collapseConfig,
          })
          activeEditorRef.current = merge.b
        } else {
          view = new EditorView({
            state: EditorState.create({
              doc: diff.modified,
              extensions: [
                basicSetup,
                ...farledgeEditorExtensions,
                language,
                ...readOnly,
                trackFocus,
                unifiedMergeView({
                  original: diff.original,
                  mergeControls: false,
                  highlightChanges: true,
                  gutter: true,
                  collapseUnchanged: collapseConfig,
                }),
              ],
            }),
            parent: host,
          })
          activeEditorRef.current = view
        }
      } catch (renderError) {
        console.error('[farledge] failed to render diff', renderError)
        if (!cancelled) setError(errorText(renderError))
      } finally {
        if (!cancelled) setRendering(false)
      }
    }

    void run()

    return () => {
      cancelled = true
      if (
        activeEditorRef.current === merge?.a ||
        activeEditorRef.current === merge?.b ||
        activeEditorRef.current === view
      ) {
        activeEditorRef.current = null
      }
      merge?.destroy()
      view?.destroy()
      host.innerHTML = ''
    }
  }, [showBody, diff, mode, collapse, tab.extension, tab.name])

  const openFileTab = () => {
    if (!diffMeta?.relativePath) return
    const relative = diffMeta.relativePath
    const absolute = joinPath(tab.root, relative)
    const name = basename(relative)
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : null
    ctx.tabs.openFile(tab.root, {
      name,
      path: absolute,
      relativePath: relative,
      isDir: false,
      size: diff?.modified.length ?? 0,
      modifiedMs: null,
      extension,
    })
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      {/* Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <GitCompare size={13} className="shrink-0 text-accent" />
          <span className="truncate font-mono text-[11.5px] text-text/85" title={displayPath}>
            {displayPath}
          </span>
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${SECTION_TONE[section]}`}
          >
            {diffSectionLabel(section)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <CopyRefButton
            title={`Copy reference (@path:L…) (${shortcutLabel('Mod+Shift+C')})`}
            getText={() =>
              formatFileRef(tab.relativePath, ctx.tabs.getSelection(tab.id, tab.root, paneId))
            }
            onCopied={(ok, text) =>
              ctx.tabs.showNotice(ok ? `Copied ${text}` : 'Could not copy to clipboard')
            }
          />
          <button
            type="button"
            title={`Add review note (${shortcutLabel('Mod+Shift+M')})`}
            aria-label="Add review note"
            onClick={() => void ctx.commands.execute('review.addAnnotation')}
            className="icon-button h-7 w-7"
          >
            <MessageSquarePlus size={13} />
          </button>
          <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
            <button
              type="button"
              title="Side by Side diff"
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
              title="Unified inline diff"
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
            title="Collapse long unchanged sections"
            aria-pressed={collapse}
            onClick={() => setCollapse((value) => !value)}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              collapse
                ? 'bg-accent-soft text-accent'
                : 'text-muted hover:bg-hover hover:text-text'
            }`}
          >
            <ListCollapse size={12} />
            Collapse
          </button>

          <button
            type="button"
            title="Refresh diff"
            onClick={() => setLoadTick((tick) => tick + 1)}
            className="icon-button h-7 w-7"
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>

          {diffMeta?.relativePath && (
            <button
              type="button"
              title={
                diff?.modifiedExists
                  ? 'Open this file in a normal editor tab'
                  : 'File no longer exists in the working tree'
              }
              disabled={!diff?.modifiedExists}
              onClick={openFileTab}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-text disabled:cursor-default disabled:text-faint/50"
            >
              <FolderOpen size={12} />
              Open File
            </button>
          )}
        </div>
      </div>

      {/* Fetch error while an older diff is still visible */}
      {error && diff && (
        <div className="shrink-0 border-b border-danger/20 bg-danger/10 px-4 py-1.5 text-[11px] text-danger">
          Could not refresh diff: {error}
        </div>
      )}

      {/* Labels */}
      {diff && !diff.isBinary && !diff.tooLarge && (
        <div className="flex shrink-0 border-b border-border bg-panel/30 text-[10.5px] text-faint">
          {mode === 'split' ? (
            <>
              <div className="flex w-1/2 min-w-0 items-center gap-1.5 border-r border-border px-4 py-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger/80" />
                <span className="shrink-0 font-medium text-muted">{diff.originalLabel}</span>
                <span className="truncate font-mono text-faint/80">{displayPath}</span>
              </div>
              <div className="flex w-1/2 min-w-0 items-center gap-1.5 px-4 py-1">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success/80" />
                <span className="shrink-0 font-medium text-muted">{diff.modifiedLabel}</span>
                <span className="truncate font-mono text-faint/80">{displayPath}</span>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5 px-4 py-1">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger/80" />
              <span className="shrink-0 font-medium text-muted">{diff.originalLabel}</span>
              <span className="shrink-0 text-faint/60">→</span>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success/80" />
              <span className="shrink-0 font-medium text-muted">{diff.modifiedLabel}</span>
              <span className="truncate font-mono text-faint/80">{displayPath}</span>
            </div>
          )}
        </div>
      )}

      {/* Body */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!diff && loading && (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
            <LoaderCircle size={14} className="animate-spin" />
            Loading diff…
          </div>
        )}

        {!diff && error && (
          <div className="flex h-full items-center justify-center p-8">
            <div className="animate-fade-in flex w-full max-w-md flex-col items-center rounded-xl border border-border bg-panel/80 px-8 py-9 text-center shadow-xl shadow-black/20">
              <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-xl bg-danger/10 text-danger">
                <TriangleAlert size={20} strokeWidth={1.7} />
              </div>
              <h2 className="text-[14px] font-medium text-text">Could not load this diff</h2>
              <p className="mt-1.5 max-w-[320px] break-words text-[12px] leading-relaxed text-muted">
                {error}
              </p>
              <button
                type="button"
                onClick={() => setLoadTick((tick) => tick + 1)}
                className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-text transition-colors hover:bg-white/[0.11]"
              >
                <RefreshCw size={12.5} />
                Try again
              </button>
            </div>
          </div>
        )}

        {diff?.isBinary && (
          <FileNotice
            root={tab.root}
            path={absolutePath}
            icon={<FileWarning size={22} strokeWidth={1.7} />}
            title="Binary file — diff not available"
            description="This file contains binary data, so Farledge cannot show a text diff. Open it with its default app, or stage and commit it from Source Control."
          />
        )}

        {diff?.tooLarge && (
          <FileNotice
            root={tab.root}
            path={absolutePath}
            icon={<FileWarning size={22} strokeWidth={1.7} />}
            title="Diff is too large to display"
            description="One side of this change exceeds the 5 MB text preview limit. Open the file with its default app instead."
          />
        )}

        {showBody && diff && (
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
                Rendering diff…
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
