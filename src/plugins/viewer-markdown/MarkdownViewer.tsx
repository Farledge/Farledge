import { lazy, Suspense, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Eye, FileWarning, LoaderCircle, MessageSquarePlus, Pencil, Save } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { openExternalUrl, readTextFile } from '../../core/ipc/fs'
import { FileNotice } from '../shared/FileNotice'
import { shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'

// CodeMirror is only fetched when the user enters Edit mode.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

export function MarkdownViewer({ ctx, tab }: ViewerProps) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  /** Which file the preview has already opened; refreshes of it stay silent. */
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

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          if (!href) return
          if (href.startsWith('#')) {
            const target = document.getElementById(decodeURIComponent(href.slice(1)))
            target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            return
          }
          if (/^(https?:|mailto:)/i.test(href)) {
            void openExternalUrl(href).catch((reason) => console.error(reason))
          }
        }
        return (
          <a href={href} onClick={handleClick} title={href}>
            {children}
          </a>
        )
      },
    }),
    [],
  )

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Opening Markdown…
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
        title={notice === 'binary' ? 'This file looks binary' : 'This file is too large to preview'}
        description={
          notice === 'binary'
            ? 'Markdown preview is only available for UTF-8 text. Open the file with its default app instead.'
            : 'Markdown preview is limited to files under 5 MB. Open the file with its default app instead.'
        }
      />
    )
  }

  const isEditing = tab.mode === 'edit'
  const draft = tab.dirty ? ctx.tabs.getDraft(tab.id) : undefined
  const source = draft ?? tab.content ?? ''
  const shortcutSave = shortcutLabel('Mod+S')
  const shortcutMode = shortcutLabel('Mod+E')

  return (
    <div className="relative flex h-full w-full flex-col bg-app">
      <div className="pointer-events-none absolute top-0 right-0 left-0 z-10 flex justify-end p-3">
        <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-panel/85 p-1 shadow-lg shadow-black/20 backdrop-blur-md">
          <CopyRefButton
            className="icon-button h-6 w-6"
            iconSize={12.5}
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
            className="icon-button h-6 w-6"
          >
            <MessageSquarePlus size={12.5} />
          </button>
          <button
            type="button"
            title={`Switch to ${isEditing ? 'Read' : 'Edit'} mode (${shortcutMode})`}
            onClick={() => ctx.tabs.toggleMode(tab.id)}
            className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.06] hover:text-text"
          >
            {isEditing ? <Eye size={13} /> : <Pencil size={13} />}
            {isEditing ? 'Read' : 'Edit'}
          </button>
          {isEditing && (
            <button
              type="button"
              disabled={!tab.dirty}
              title={`Save (${shortcutSave})`}
              onClick={() => void ctx.tabs.saveTab(tab.id)}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent/15 px-2.5 py-1 text-[11.5px] font-medium text-accent transition-colors enabled:hover:bg-accent/25 disabled:cursor-default disabled:bg-transparent disabled:text-faint"
            >
              <Save size={13} />
              Save
            </button>
          )}
        </div>
      </div>

      {isEditing ? (
        <div className="min-h-0 flex-1 pt-0">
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
              wrap
            />
          </Suspense>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <article className="markdown-body animate-fade-in selectable pt-12">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
              {source}
            </ReactMarkdown>
          </article>
        </div>
      )}
    </div>
  )
}
