import { useEffect, useMemo, useRef, useState } from 'react'
import { FileWarning, Image as ImageIcon, LoaderCircle, Minus, Plus } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { readBinaryBase64 } from '../../core/ipc/fs'
import { formatBytes } from '../../lib/format'
import { FileNotice } from '../shared/FileNotice'

type ZoomMode = 'fit' | number

const MIN_ZOOM = 0.05
const MAX_ZOOM = 16

export function ImageViewer({ tab }: ViewerProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [fileSize, setFileSize] = useState<number>(tab.size)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [zoom, setZoom] = useState<ZoomMode>('fit')
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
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
      setDataUrl(null)
      setNatural(null)
      setZoom('fit')
    }
    readBinaryBase64(tab.root, tab.path)
      .then((result) => {
        if (cancelled) return
        loadedKeyRef.current = key
        setError(null)
        setDataUrl(`data:${result.mime};base64,${result.dataBase64}`)
        setFileSize(result.size)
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
  }, [tab.root, tab.path, tab.externalRevision])

  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const update = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [dataUrl !== null])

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
        Loading image…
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
        title="Could not load this image"
        description={error}
      />
    )
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <ImageIcon size={13} className="shrink-0 text-violet-300" />
          <span className="truncate font-mono text-[11.5px] text-text/85">{tab.relativePath}</span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">
            {natural ? `${natural.width} × ${natural.height} px` : '—'}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(fileSize)}</span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-app/60 p-0.5">
          <button
            type="button"
            className="icon-button h-6 w-6"
            title="Zoom out"
            disabled={!natural}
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
            disabled={!natural}
            onClick={() => setNumericZoom(effectiveZoom * 1.25)}
          >
            <Plus size={13} />
          </button>
          <div className="mx-1 h-3.5 w-px bg-border" />
          <button
            type="button"
            title="Fit to window"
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
      </div>

      <div
        ref={viewportRef}
        className="checkerboard relative min-h-0 flex-1 overflow-auto"
        onDoubleClick={() => setZoom(zoom === 'fit' ? 1 : 'fit')}
      >
        {dataUrl && (
          <div className="flex min-h-full min-w-full items-center justify-center p-8">
            <img
              src={dataUrl}
              alt={tab.name}
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget
                setNatural({ width: image.naturalWidth, height: image.naturalHeight })
              }}
              className="block max-w-none shrink-0 rounded-sm shadow-2xl shadow-black/50 select-none"
              style={
                natural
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
