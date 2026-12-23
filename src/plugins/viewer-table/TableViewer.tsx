import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  FileSpreadsheet,
  FileWarning,
  LoaderCircle,
  MessageSquarePlus,
  Pencil,
  Save,
  Search,
  Table2,
} from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readTextFile } from '../../core/ipc/fs'
import { useSettings } from '../../core/hooks/useCordis'
import { formatBytes, shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { FileNotice } from '../shared/FileNotice'
import { parseDelimited } from './parseDelimited'
import {
  buildColumnLabels,
  computeColumnCount,
  filterRows,
  sortRows,
  type TableSort,
} from './tableUtils'

// CodeMirror is only fetched when the user enters Source / Edit mode.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

const INITIAL_VISIBLE_ROWS = 400
const ROW_STEP = 500

export function TableViewer({ ctx, tab }: ViewerProps) {
  const settings = useSettings()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  const [query, setQuery] = useState('')
  const [headerRow, setHeaderRow] = useState(true)
  const [sort, setSort] = useState<TableSort | null>(null)
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ROWS)
  /** Which file has already been opened; refreshes of it keep UI state. */
  const loadedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const key = `${tab.root}\0${tab.path}`
    const firstLoad = loadedKeyRef.current !== key
    if (firstLoad) {
      setLoading(true)
      setError(null)
      setNotice(null)
      setQuery('')
      setHeaderRow(true)
      setSort(null)
      setVisibleCount(INITIAL_VISIBLE_ROWS)
    }
    readTextFile(tab.root, tab.path)
      .then((result) => {
        if (cancelled) return
        loadedKeyRef.current = key
        setError(null)
        if (result.binary) {
          setNotice('binary')
        } else if (result.tooLarge) {
          setNotice('tooLarge')
        } else {
          setNotice(null)
          ctx.tabs.setLoadedContent(tab.id, result, tab.root)
        }
        setLoading(false)
      })
      .catch((reason) => {
        if (cancelled) return
        setError(reason instanceof Error ? reason.message : String(reason))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [ctx, tab.id, tab.root, tab.path, tab.externalRevision])

  const isTsv = (tab.extension ?? '').toLowerCase() === 'tsv' || /\.tsv$/i.test(tab.name)
  const delimiter: ',' | '\t' = isTsv ? '\t' : ','
  const draft = tab.dirty ? ctx.tabs.getDraft(tab.id, tab.root) : undefined
  const source = draft ?? tab.content ?? ''
  const rows = useMemo(() => parseDelimited(source, delimiter), [source, delimiter])

  const columnCount = useMemo(() => computeColumnCount(rows), [rows])
  const dataRows = useMemo(() => (headerRow ? rows.slice(1) : rows), [rows, headerRow])
  const columnLabels = useMemo(
    () => buildColumnLabels(rows, headerRow, columnCount),
    [rows, columnCount, headerRow],
  )

  const processedRows = useMemo(
    () => sortRows(filterRows(dataRows, query), sort),
    [dataRows, query, sort],
  )

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_ROWS)
  }, [query, sort, headerRow, source, tab.id])

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Opening table…
      </div>
    )
  }

  if (error) {
    return (
      <FileNotice
        root={tab.root}
        path={tab.path}
        tone="error"
        icon={<FileWarning size={22} strokeWidth={1.7} />}
        title="Could not read this file"
        description={error}
      />
    )
  }

  if (notice) {
    return (
      <FileNotice
        root={tab.root}
        path={tab.path}
        title={
          notice === 'binary'
            ? 'This file contains binary data'
            : 'This file is too large to preview'
        }
        description={
          notice === 'binary'
            ? 'Table preview is only available for UTF-8 text. Open it with its default app instead.'
            : 'Table preview is limited to files under 5 MB. Open it with its default app instead.'
        }
      />
    )
  }

  const isEditing = tab.mode === 'edit'
  const shortcutSave = shortcutLabel('Mod+S')
  const shortcutMode = shortcutLabel('Mod+E')
  const rowCount = dataRows.length
  const visibleRows = processedRows.slice(0, visibleCount)

  const toggleSort = (column: number) => {
    setSort((current) => {
      if (!current || current.col !== column) return { col: column, dir: 'asc' }
      if (current.dir === 'asc') return { col: column, dir: 'desc' }
      return null
    })
  }

  if (isEditing) {
    return (
      <div className="flex h-full w-full flex-col bg-app">
        <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileSpreadsheet size={13} className="shrink-0 text-emerald-300" />
            <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
            <span className="shrink-0 text-faint">·</span>
            <span className="shrink-0">{isTsv ? 'TSV' : 'CSV'} Source</span>
            <span className="shrink-0 text-faint">·</span>
            <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <CopyRefButton
              title={`Copy reference (@path:L…) (${shortcutLabel('Mod+Shift+C')})`}
              getText={() =>
                formatFileRef(tab.relativePath, ctx.tabs.getSelection(tab.id, tab.root))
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
            <button
              type="button"
              title={`Back to table view (${shortcutMode})`}
              onClick={() => ctx.tabs.toggleMode(tab.id)}
              className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.09] hover:text-text"
            >
              <Table2 size={13} />
              Table
            </button>
            <button
              type="button"
              disabled={!tab.dirty}
              title={`Save (${shortcutSave})`}
              onClick={() => void ctx.tabs.saveTab(tab.id)}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent/15 px-2.5 py-1 text-[11.5px] font-medium text-accent transition-colors enabled:hover:bg-accent/25 disabled:cursor-default disabled:bg-transparent disabled:text-faint"
            >
              <Save size={12.5} />
              Save
            </button>
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
                <LoaderCircle size={14} className="animate-spin" />
                Loading editor…
              </div>
            }
          >
            <CodeEditor
              key={`${tab.id}:edit`}
              ctx={ctx}
              tab={tab}
              initialContent={tab.content ?? ''}
              wrap={settings.settings.editor.wordWrap}
            />
          </Suspense>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-panel/60 px-4 py-2 text-[11.5px] text-muted">
        <div className="flex min-w-0 shrink items-center gap-2.5">
          <FileSpreadsheet size={13} className="shrink-0 text-emerald-300" />
          <span
            className="truncate font-mono text-[11.5px] text-text/85"
            title={tab.path}
          >
            {tab.relativePath}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-md bg-emerald-400/10 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-emerald-300">
            {isTsv ? 'TSV' : 'CSV'}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">
            {rowCount.toLocaleString()} {rowCount === 1 ? 'row' : 'rows'} × {columnCount}{' '}
            {columnCount === 1 ? 'column' : 'columns'}
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search
              size={12}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint"
            />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter rows…"
              aria-label="Filter rows"
              spellCheck={false}
              autoComplete="off"
              className="h-7 w-44 rounded-md border border-border bg-app/70 pr-2 pl-7 text-[11.5px] text-text outline-none placeholder:text-faint focus:border-accent/50"
            />
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={headerRow}
            title="Treat the first row as column headers"
            onClick={() => setHeaderRow((value) => !value)}
            className={
              headerRow
                ? 'inline-flex items-center gap-1.5 rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                : 'inline-flex items-center gap-1.5 rounded-md bg-white/[0.04] px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
            }
          >
            <Table2 size={12} />
            Header row {headerRow ? 'On' : 'Off'}
          </button>
          <CopyRefButton
            title={`Copy reference (@path:L…) (${shortcutLabel('Mod+Shift+C')})`}
            getText={() =>
              formatFileRef(tab.relativePath, ctx.tabs.getSelection(tab.id, tab.root))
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
          <button
            type="button"
            title={`Edit source (${shortcutMode})`}
            onClick={() => ctx.tabs.toggleMode(tab.id)}
            className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.09] hover:text-text"
          >
            <Pencil size={13} />
            Edit
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto bg-app">
        {columnCount === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-xs text-muted">
            This file is empty or contains no rows.
          </div>
        ) : (
          <table className="w-max min-w-full border-separate border-spacing-0 text-left text-[11.5px]">
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky top-0 left-0 z-30 w-12 min-w-12 border-r border-b border-border bg-[#15181e] px-2 py-2 text-right text-[10.5px] font-medium text-faint"
                >
                  #
                </th>
                {columnLabels.map((label, columnIndex) => {
                  const direction = sort?.col === columnIndex ? sort.dir : null
                  const SortIcon =
                    direction === 'asc'
                      ? ArrowUp
                      : direction === 'desc'
                        ? ArrowDown
                        : ChevronsUpDown
                  return (
                    <th
                      key={columnIndex}
                      scope="col"
                      className="sticky top-0 z-20 border-r border-b border-border bg-[#15181e] p-0 text-left font-medium"
                    >
                      <button
                        type="button"
                        title={`Sort by ${label}`}
                        onClick={() => toggleSort(columnIndex)}
                        className={
                          direction
                            ? 'flex w-full items-center justify-between gap-2 px-3 py-2 text-[11px] text-accent transition-colors hover:bg-white/[0.04]'
                            : 'flex w-full items-center justify-between gap-2 px-3 py-2 text-[11px] text-muted transition-colors hover:bg-white/[0.04] hover:text-text'
                        }
                      >
                        <span className="block max-w-[280px] truncate">{label}</span>
                        <SortIcon
                          size={12}
                          className={direction ? 'shrink-0 text-accent' : 'shrink-0 text-faint'}
                        />
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={columnCount + 1}
                    className="px-4 py-10 text-center text-xs text-muted"
                  >
                    {query.trim() ? 'No rows match the filter.' : 'No data rows to display.'}
                  </td>
                </tr>
              ) : (
                visibleRows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="group">
                    <td className="sticky left-0 z-10 w-12 min-w-12 border-r border-b border-border bg-[#0f1115] px-2 py-1.5 text-right font-mono text-[10.5px] text-faint tabular-nums select-none group-hover:bg-[#14171d]">
                      {rowIndex + 1}
                    </td>
                    {columnLabels.map((_, columnIndex) => {
                      const value = row[columnIndex] ?? ''
                      return (
                        <td
                          key={columnIndex}
                          className="selectable border-r border-b border-border/60 bg-app px-3 py-1.5 align-top text-text/85 group-hover:bg-white/[0.025]"
                        >
                          <span
                            className="block max-w-[420px] truncate font-mono text-[11px]"
                            title={value}
                          >
                            {value}
                          </span>
                        </td>
                      )
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      {processedRows.length > visibleRows.length && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-border bg-panel/50 px-4 text-[11px] text-muted">
          <span className="tabular-nums">
            Showing {visibleRows.length.toLocaleString()} of{' '}
            {processedRows.length.toLocaleString()} rows
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setVisibleCount((count) => count + ROW_STEP)}
              className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-text/85 transition-colors hover:bg-white/[0.09]"
            >
              Show more (+{ROW_STEP})
            </button>
            <button
              type="button"
              onClick={() => setVisibleCount(processedRows.length)}
              className="inline-flex items-center rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text"
            >
              Show all
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
