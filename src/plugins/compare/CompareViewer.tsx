import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { ExternalLink, FolderOpen, GitCompareArrows, LoaderCircle, RefreshCw } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import {
  asCheckpointFailure,
  compareWithCheckpoint,
  openCheckpointVersion,
  type Comparison,
} from '../../core/ipc/checkpoints'
import { openExternal } from '../../core/ipc/fs'
import { compareVersions, openHistoryVersion } from '../../core/ipc/history'
import { formatDate } from '../../lib/format'
import { isPathWithin } from '../../lib/path'
import { TextDiff } from '../shared/TextDiff'
import { ImageCompare } from './ImageCompare'
import { Pane, SideLabels, VersionNote } from './Panes'
import { TableCompare } from './TableCompare'
import {
  compareViews,
  isOpenable,
  onlyLineEndingsDiffer,
  textOf,
  versionLabel,
  type CompareView,
} from './versions'
import type { CompareTabMeta } from './index'

// Only needed for Markdown, and large.
const ReadingCompare = lazy(() =>
  import('./ReadingCompare').then((module) => ({ default: module.ReadingCompare })),
)

const VIEW_LABELS: Record<CompareView, string> = {
  reading: 'Reading',
  table: 'Table',
  image: 'Image',
  text: 'Text',
}

const PROSE = new Set(['md', 'mdx', 'markdown', 'txt'])

function Loading() {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
      <LoaderCircle size={14} className="animate-spin" />
      Comparing…
    </div>
  )
}

function ToggleButton(props: { active: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={props.active}
      onClick={props.onClick}
      className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
        props.active ? 'bg-white/[0.09] text-text' : 'text-muted hover:text-text'
      }`}
    >
      {props.children}
    </button>
  )
}

function OpenButton(props: { disabled?: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-text transition-colors enabled:hover:bg-white/[0.11] disabled:text-faint"
    >
      <ExternalLink size={12.5} />
      {props.children}
    </button>
  )
}

export function CompareViewer({ ctx, tab }: ViewerProps) {
  const { checkpoint, createdMs, path, history } = tab.meta as CompareTabMeta
  const isHistory = history !== undefined
  const laterVersion = history?.after ?? null
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [loadTick, setLoadTick] = useState(0)
  const [chosenView, setChosenView] = useState<CompareView | null>(null)
  const [mode, setMode] = useState(
    () => ctx.settings.getSnapshot().settings.diff.defaultMode,
  )
  const [collapse, setCollapse] = useState(
    () => ctx.settings.getSnapshot().settings.diff.collapseUnchanged,
  )

  useEffect(
    () =>
      ctx.workspace.onChange(({ root, paths }) => {
        // A change to a parent folder can concern this file too.
        if (root === tab.root && paths.some((changed) => isPathWithin(tab.path, changed))) {
          setLoadTick((tick) => tick + 1)
        }
      }),
    [ctx, tab.root, tab.path],
  )

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const loading = isHistory
      ? compareVersions(tab.root, checkpoint, laterVersion, path)
      : compareWithCheckpoint(tab.root, checkpoint, path)
    loading
      .then((result) => {
        if (cancelled) return
        setError(null)
        // The same object keeps the scroll position when nothing changed.
        setComparison((current) =>
          JSON.stringify(current) === JSON.stringify(result) ? current : result,
        )
      })
      .catch((reason) => {
        if (!cancelled) setError(asCheckpointFailure(reason).message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab.root, checkpoint, path, isHistory, laterVersion, loadTick])

  const views = useMemo(
    () => (comparison ? compareViews(comparison, tab.extension) : []),
    [comparison, tab.extension],
  )
  const view = chosenView && views.includes(chosenView) ? chosenView : (views[0] ?? null)
  const after = comparison?.after
  const canOpen = !laterVersion && !!after && after.type !== 'missing' && after.type !== 'folder'

  const openFile = () =>
    ctx.tabs.openFile(tab.root, {
      name: tab.name,
      path: tab.path,
      relativePath: tab.relativePath,
      isDir: false,
      size: after && 'size' in after ? after.size : 0,
      modifiedMs: null,
      extension: tab.extension,
    })

  const openInApp = async (open: () => Promise<void>) => {
    setOpening(true)
    setOpenError(null)
    try {
      await open()
    } catch (reason) {
      setOpenError(asCheckpointFailure(reason).message)
    } finally {
      setOpening(false)
    }
  }
  const openEarlier = () =>
    void openInApp(() =>
      (isHistory ? openHistoryVersion : openCheckpointVersion)(
        tab.root,
        checkpoint,
        path,
        versionLabel(createdMs),
      ),
    )
  const openLater = () =>
    void openInApp(() =>
      laterVersion
        ? openHistoryVersion(
            tab.root,
            laterVersion,
            path,
            versionLabel(history?.afterMs ?? null),
          )
        : openExternal(tab.root, tab.path),
    )
  const canOpenEarlier = !!comparison && isOpenable(comparison.before)

  const notice = !comparison
    ? null
    : comparison.isSame
      ? 'The contents of both versions are the same.'
      : onlyLineEndingsDiffer(comparison)
        ? 'Only the line endings are different. The text is the same.'
        : null
  const isSplit = view !== 'table' && !(view === 'text' && mode === 'unified')

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-panel/60 px-4 py-1 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <GitCompareArrows size={13} className="shrink-0 text-accent" />
          <span className="truncate text-text/85" title={tab.path}>
            {tab.relativePath}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {view === 'text' && (
            <>
              <button
                type="button"
                aria-pressed={collapse}
                title="Hide long unchanged sections"
                onClick={() => setCollapse(!collapse)}
                className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                  collapse
                    ? 'bg-accent-soft text-accent'
                    : 'text-muted hover:bg-hover hover:text-text'
                }`}
              >
                Collapse
              </button>
              <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
                <ToggleButton active={mode === 'split'} onClick={() => setMode('split')}>
                  Side by Side
                </ToggleButton>
                <ToggleButton active={mode === 'unified'} onClick={() => setMode('unified')}>
                  Unified
                </ToggleButton>
              </div>
            </>
          )}
          {views.length > 1 && (
            <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
              {views.map((item) => (
                <ToggleButton
                  key={item}
                  active={item === view}
                  onClick={() => setChosenView(item)}
                >
                  {VIEW_LABELS[item]}
                </ToggleButton>
              ))}
            </div>
          )}
          {view !== null && canOpenEarlier && (
            <button
              type="button"
              title="Open the earlier version with its default app, as a read-only copy"
              disabled={opening}
              onClick={openEarlier}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-text disabled:text-faint"
            >
              <ExternalLink size={12} />
              Open earlier version
            </button>
          )}
          <button
            type="button"
            title="Compare again"
            aria-label="Compare again"
            onClick={() => setLoadTick((tick) => tick + 1)}
            className="icon-button h-7 w-7"
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>
          {!laterVersion && (
            <button
              type="button"
              title={canOpen ? 'Open the current file' : 'There is no current file to open'}
              aria-label="Open the current file"
              disabled={!canOpen}
              onClick={openFile}
              className="icon-button h-7 w-7 disabled:opacity-40"
            >
              <FolderOpen size={13} />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="selectable shrink-0 border-b border-danger/20 bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger"
        >
          Could not compare: {error}
        </div>
      )}
      {openError && (
        <div
          role="alert"
          className="selectable shrink-0 border-b border-danger/20 bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger"
        >
          {openError}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="shrink-0 border-b border-border bg-white/[0.035] px-4 py-1.5 text-[11.5px] text-text/90"
        >
          {notice}
        </div>
      )}
      {comparison && isSplit && (
        <SideLabels
          before={`${isHistory ? 'Version' : 'Checkpoint'} · ${formatDate(createdMs)}`}
          after={laterVersion ? `Version · ${formatDate(history?.afterMs)}` : 'Now'}
        />
      )}

      <div className="min-h-0 flex-1">
        {!comparison ? (
          error ? null : (
            <Loading />
          )
        ) : view === 'reading' ? (
          <Suspense fallback={<Loading />}>
            <ReadingCompare comparison={comparison} />
          </Suspense>
        ) : view === 'table' ? (
          <TableCompare comparison={comparison} extension={tab.extension} />
        ) : view === 'image' ? (
          <ImageCompare comparison={comparison} />
        ) : view === 'text' ? (
          <TextDiff
            original={textOf(comparison.before)}
            modified={textOf(comparison.after)}
            extension={tab.extension}
            name={tab.name}
            mode={mode}
            collapse={collapse}
            wrap={PROSE.has(tab.extension ?? '')}
            onError={(reason) =>
              setError(reason instanceof Error ? reason.message : String(reason))
            }
          />
        ) : (
          <div className="grid h-full grid-cols-2">
            <Pane side="before">
              <VersionNote
                version={comparison.before}
                side="before"
                action={
                  canOpenEarlier && (
                    <OpenButton disabled={opening} onClick={openEarlier}>
                      Open earlier version
                    </OpenButton>
                  )
                }
              />
            </Pane>
            <Pane side="after">
              <VersionNote
                version={comparison.after}
                side="after"
                action={
                  isOpenable(comparison.after) && (
                    <OpenButton disabled={opening} onClick={openLater}>
                      {laterVersion ? 'Open later version' : 'Open current version'}
                    </OpenButton>
                  )
                }
              />
            </Pane>
          </div>
        )}
      </div>
    </div>
  )
}
