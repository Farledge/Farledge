import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { ClipboardCopy, FileCode, FileWarning, LoaderCircle, MessageSquarePlus, Pencil, Save } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readTextFile } from '../../core/ipc/fs'
import { useSettings } from '../../core/hooks/useCordis'
import { formatBytes, languageLabel, shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { usePaneId } from '../../components/PaneContext'
import { FileNotice } from '../shared/FileNotice'

// CodeMirror 6 lives in its own lazy chunk, shared with the Markdown editor.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

export function CodeViewer({ ctx, tab }: ViewerProps) {
  const paneId = usePaneId()
  const settings = useSettings()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  /** Which file the editor has already opened; refreshes of it stay silent. */
  const loadedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const key = `${tab.root}\0${tab.path}`
    const firstLoad = loadedKeyRef.current !== key
    if (firstLoad) {
      setLoading(true)
      setError(null)
      setNotice(null)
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

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Opening file…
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
            : 'This file is too large to open in the editor'
        }
        description={
          notice === 'binary'
            ? 'Text preview is only available for UTF-8 files. Open it with its default app instead.'
            : 'Text files are limited to 5 MB. Open it with its default app instead.'
        }
      />
    )
  }

  const isEditing = tab.mode === 'edit'
  const shortcutSave = shortcutLabel('Mod+S')

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <FileCode size={13} className="shrink-0 text-sky-400" />
          <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0">{languageLabel(tab.extension, tab.name)}</span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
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
          <button
            type="button"
            title={`Copy selection with path (${shortcutLabel('Mod+Shift+Alt+C')})`}
            onClick={() => void ctx.commands.execute('context.copySelection')}
            className="icon-button h-7 w-7"
          >
            <ClipboardCopy size={12.5} />
          </button>
          <span
            className={
              isEditing
                ? 'inline-flex items-center gap-1.5 rounded-md bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent'
                : 'inline-flex items-center gap-1.5 rounded-md bg-white/[0.04] px-2 py-0.5 text-[11px] text-muted'
            }
          >
            <Pencil size={11} />
            {isEditing ? 'Editing' : 'Read-only'}
          </span>
          {isEditing && (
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
          )}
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
            key={`${tab.id}:${tab.mode}`}
            ctx={ctx}
            tab={tab}
            initialContent={tab.content ?? ''}
            readOnly={!isEditing}
            wrap={settings.settings.editor.wordWrap}
          />
        </Suspense>
      </div>
    </div>
  )
}
