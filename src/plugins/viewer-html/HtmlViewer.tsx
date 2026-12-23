import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import {
  Eye,
  FileWarning,
  Globe,
  LoaderCircle,
  MessageSquarePlus,
  Monitor,
  Pencil,
  RotateCw,
  Save,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Tablet,
} from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readTextFile } from '../../core/ipc/fs'
import { useSettings } from '../../core/hooks/useCordis'
import { formatBytes, shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { FileNotice } from '../shared/FileNotice'
import { getHtmlIframeKey, getHtmlSandbox } from './htmlPreview'

// CodeMirror is only fetched when the user enters Source / Edit mode.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

const VIEWPORTS = [
  { id: 'full', label: 'Full', width: null, Icon: Monitor },
  { id: 'tablet', label: 'Tablet 768', width: 768, Icon: Tablet },
  { id: 'mobile', label: 'Mobile 390', width: 390, Icon: Smartphone },
] as const

type ViewportPreset = (typeof VIEWPORTS)[number]['id']

export function HtmlViewer({ ctx, tab }: ViewerProps) {
  const settings = useSettings()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  const [viewport, setViewport] = useState<ViewportPreset>('full')
  const [allowScripts, setAllowScripts] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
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
      setViewport('full')
      setAllowScripts(true)
      setReloadKey(0)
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
        Opening HTML…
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
            ? 'HTML preview is only available for UTF-8 text. Open it with its default app instead.'
            : 'HTML preview is limited to files under 5 MB. Open it with its default app instead.'
        }
      />
    )
  }

  const isEditing = tab.mode === 'edit'
  const shortcutSave = shortcutLabel('Mod+S')
  const shortcutMode = shortcutLabel('Mod+E')
  const draft = tab.dirty ? ctx.tabs.getDraft(tab.id, tab.root) : undefined
  const source = draft ?? tab.content ?? ''

  if (isEditing) {
    return (
      <div className="flex h-full w-full flex-col bg-app">
        <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
          <div className="flex min-w-0 items-center gap-2.5">
            <Globe size={13} className="shrink-0 text-orange-300" />
            <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
            <span className="shrink-0 text-faint">·</span>
            <span className="shrink-0">HTML Source</span>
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
              title={`Preview HTML (${shortcutMode})`}
              onClick={() => ctx.tabs.toggleMode(tab.id)}
              className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.09] hover:text-text"
            >
              <Eye size={13} />
              Preview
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

  const activeViewport = VIEWPORTS.find((item) => item.id === viewport) ?? VIEWPORTS[0]

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-panel/60 px-4 py-2 text-[11.5px] text-muted">
        <div className="flex min-w-0 shrink items-center gap-2.5">
          <Globe size={13} className="shrink-0 text-orange-300" />
          <span className="truncate font-mono text-[11.5px] text-text/85" title={tab.path}>
            {tab.relativePath}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-md bg-orange-400/10 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-orange-300">
            HTML
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-lg border border-border bg-app/60 p-0.5">
            {VIEWPORTS.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                title={`Preview width: ${label}`}
                onClick={() => setViewport(id)}
                className={
                  viewport === id
                    ? 'inline-flex items-center gap-1 rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                    : 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
                }
              >
                <Icon size={11} />
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={allowScripts}
            title={
              allowScripts
                ? 'Scripts are allowed in the sandboxed preview'
                : 'Scripts are blocked in the sandboxed preview'
            }
            onClick={() => setAllowScripts((value) => !value)}
            className={
              allowScripts
                ? 'inline-flex items-center gap-1.5 rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                : 'inline-flex items-center gap-1.5 rounded-md bg-white/[0.04] px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
            }
          >
            {allowScripts ? <ShieldCheck size={12} /> : <ShieldOff size={12} />}
            Scripts {allowScripts ? 'On' : 'Off'}
          </button>

          <button
            type="button"
            title="Reload preview"
            aria-label="Reload preview"
            onClick={() => setReloadKey((value) => value + 1)}
            className="icon-button h-7 w-7"
          >
            <RotateCw size={12.5} />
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
            title={`Edit HTML source (${shortcutMode})`}
            onClick={() => ctx.tabs.toggleMode(tab.id)}
            className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.09] hover:text-text"
          >
            <Pencil size={13} />
            Edit
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-[#0a0b0e]">
        <div
          className={
            activeViewport.width === null
              ? 'flex h-full w-full min-h-0 flex-col bg-white'
              : 'flex h-full min-h-0 shrink-0 flex-col bg-white shadow-2xl shadow-black/50'
          }
          style={
            activeViewport.width === null
              ? undefined
              : { width: `${activeViewport.width}px`, maxWidth: '100%' }
          }
        >
          <iframe
            key={getHtmlIframeKey(tab.id, allowScripts, reloadKey)}
            srcDoc={source}
            title={`${tab.name} preview`}
            referrerPolicy="no-referrer"
            sandbox={getHtmlSandbox(allowScripts)}
            className="h-full w-full min-h-0 flex-1 border-0 bg-white"
          />
        </div>
      </div>
    </div>
  )
}
