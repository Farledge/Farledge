import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  Eye,
  FileCode,
  FileWarning,
  Image as ImageIcon,
  LoaderCircle,
  MessageSquarePlus,
  Minus,
  Plus,
  Save,
} from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readTextFile } from '../../core/ipc/fs'
import { useSettings } from '../../core/hooks/useCordis'
import { formatBytes, shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { FileNotice } from '../shared/FileNotice'
import { buildSvgDataUrl } from './svgPreview'

// CodeMirror stays in its lazy chunk and is only fetched when editing the source.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

type ZoomMode = 'fit' | number

const MIN_ZOOM = 0.05
const MAX_ZOOM = 16

export function SvgViewer({ ctx, tab }: ViewerProps) {
  const settings = useSettings()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [zoom, setZoom] = useState<ZoomMode>('fit')
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [failedDecode, setFailedDecode] = useState(false)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  /** Which file is already shown; refreshes of it keep zoom/natural size. */
  const loadedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const key = `${tab.root}\0${tab.path}`
    const firstLoad = loadedKeyRef.current !== key
    if (firstLoad) {
      setLoading(true)
      setError(null)
      setNotice(null)
      setNatural(null)
      setZoom('fit')
      setFailedDecode(false)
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

  const isEditing = tab.mode === 'edit'
  const draft = tab.dirty ? ctx.tabs.getDraft(tab.id, tab.root) : undefined
  const source = draft ?? tab.content ?? ''
  const dataUrl = useMemo(() => buildSvgDataUrl(source), [source])

  // A new source may become valid again after a failed decode.
  useEffect(() => {
    setFailedDecode(false)
  }, [dataUrl])

  useEffect(() => {
    if (isEditing) return
    const element = viewportRef.current
    if (!element) return
    const update = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [isEditing, failedDecode])

  const fitScale = useMemo(() => {
    if (!natural || viewport.width === 0 || viewport.height === 0) return 1
    const availableWidth = Math.max(viewport.width - 64, 32)
    const availableHeight = Math.max(viewport.height - 64, 32)
    const scale = Math.min(availableWidth / natural.width, availableHeight / natural.height)
    return Math.max(MIN_ZOOM, Math.min(scale, 1))
  }, [natural, viewport])

  const effectiveZoom = zoom === 'fit' ? fitScale : zoom

  const setNumericZoom = (value: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value))
    setZoom(Number(clamped.toFixed(4)))
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Opening SVG…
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
        title="Could not read this SVG"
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
          notice === 'binary' ? 'This file contains binary data' : 'This file is too large to open'
        }
        description={
          notice === 'binary'
            ? 'SVG preview is only available for UTF-8 text. Open it with its default app instead.'
            : 'SVG files are limited to 5 MB in the editor. Open it with its default app instead.'
        }
      />
    )
  }

  const shortcutSave = shortcutLabel('Mod+S')
  const shortcutMode = shortcutLabel('Mod+E')

  if (isEditing) {
    return (
      <div className="flex h-full w-full flex-col bg-app">
        <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileCode size={13} className="shrink-0 text-violet-300" />
            <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
            <span className="shrink-0 text-faint">·</span>
            <span className="shrink-0">SVG Source</span>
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
              title={`Preview SVG (${shortcutMode})`}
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

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <ImageIcon size={13} className="shrink-0 text-violet-300" />
          <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">
            {natural ? `${natural.width} × ${natural.height} px` : '—'}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-lg border border-border bg-app/60 p-0.5">
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Zoom out"
              disabled={!natural || failedDecode}
              onClick={() => setNumericZoom(effectiveZoom / 1.25)}
            >
              <Minus size={13} />
            </button>
            <span className="w-12 text-center text-[11px] text-text/80 tabular-nums">
              {Math.round(effectiveZoom * 100)}%
            </span>
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Zoom in"
              disabled={!natural || failedDecode}
              onClick={() => setNumericZoom(effectiveZoom * 1.25)}
            >
              <Plus size={13} />
            </button>
            <div className="mx-1 h-3.5 w-px bg-border" />
            <button
              type="button"
              title="Fit to window"
              disabled={!natural || failedDecode}
              onClick={() => setZoom('fit')}
              className={
                zoom === 'fit'
                  ? 'rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                  : 'rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
              }
            >
              Fit
            </button>
            <button
              type="button"
              title="Actual size (100%)"
              disabled={!natural || failedDecode}
              onClick={() => setZoom(1)}
              className={
                zoom === 1
                  ? 'rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                  : 'rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
              }
            >
              100%
            </button>
          </div>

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
            title={`Edit SVG source (${shortcutMode})`}
            onClick={() => ctx.tabs.toggleMode(tab.id)}
            className="inline-flex items-center gap-1.5 rounded-md bg-white/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.09] hover:text-text"
          >
            <FileCode size={13} />
            Edit / Source
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        className="checkerboard relative min-h-0 flex-1 overflow-auto"
        onDoubleClick={() => {
          if (natural && !failedDecode) setZoom(zoom === 'fit' ? 1 : 'fit')
        }}
      >
        {failedDecode ? (
          <div className="flex h-full min-h-full w-full items-center justify-center p-8">
            <div className="animate-fade-in flex max-w-md flex-col items-center rounded-xl border border-border bg-panel/85 px-7 py-8 text-center shadow-xl shadow-black/25">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-warning/10 text-warning">
                <FileWarning size={21} strokeWidth={1.7} />
              </div>
              <h2 className="text-[14px] font-medium text-text">Could not preview this SVG</h2>
              <p className="mt-1.5 text-[12px] leading-relaxed text-muted">
                The image could not be decoded. The markup may contain malformed XML or features
                the WebView cannot render. Open the source to fix it.
              </p>
              <button
                type="button"
                onClick={() => ctx.tabs.toggleMode(tab.id)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-text transition-colors hover:bg-white/[0.11]"
              >
                <FileCode size={13} />
                Edit / Source
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-full min-w-full items-center justify-center p-8">
            <img
              src={dataUrl}
              alt={tab.name}
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget
                setFailedDecode(false)
                setNatural({ width: image.naturalWidth, height: image.naturalHeight })
              }}
              onError={() => setFailedDecode(true)}
              className="block max-w-none shrink-0 rounded-sm shadow-2xl shadow-black/50 select-none"
              style={
                natural && !failedDecode
                  ? {
                      width: Math.max(1, Math.round(natural.width * effectiveZoom)),
                      height: Math.max(1, Math.round(natural.height * effectiveZoom)),
                    }
                  : { visibility: 'hidden' }
              }
            />
          </div>
        )}
      </div>
    </div>
  )
}
