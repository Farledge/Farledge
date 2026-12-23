import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  FileWarning,
  LoaderCircle,
  Minus,
  Plus,
} from 'lucide-react'
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { buildMediaUrl, readBinaryBase64 } from '../../core/ipc/fs'
import { formatBytes } from '../../lib/format'
import { FileNotice } from '../shared/FileNotice'
import { describePdfError, errorName, type PdfErrorInfo } from './pdfErrors'

GlobalWorkerOptions.workerSrc = workerUrl

const MIN_ZOOM = 0.1
const MAX_ZOOM = 8

interface PageSize {
  width: number
  height: number
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

interface PdfPageViewProps {
  doc: PDFDocumentProxy
  pageNumber: number
  scale: number
  defaultSize: PageSize
  knownSize?: PageSize
  scrollRootRef: RefObject<HTMLDivElement | null>
  registerPageRef: (pageNumber: number, element: HTMLDivElement | null) => void
  onPageSize: (pageNumber: number, width: number, height: number) => void
}

function PdfPageView({
  doc,
  pageNumber,
  scale,
  defaultSize,
  knownSize,
  scrollRootRef,
  registerPageRef,
  onPageSize,
}: PdfPageViewProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [localSize, setLocalSize] = useState<PageSize | null>(null)
  const [rendering, setRendering] = useState(false)
  const [renderFailed, setRenderFailed] = useState(false)

  useEffect(() => {
    setLocalSize(null)
    setRenderFailed(false)
  }, [doc, pageNumber])

  useEffect(() => {
    const element = wrapperRef.current
    if (!element) return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        if (entry) setVisible(entry.isIntersecting)
      },
      {
        root: scrollRootRef.current,
        rootMargin: '800px 0px',
        threshold: 0,
      },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [scrollRootRef])

  useEffect(() => {
    if (!visible) {
      setRendering(false)
      return
    }
    const canvas = canvasRef.current
    if (!canvas) return
    let cancelled = false
    let renderTask: RenderTask | null = null
    setRendering(true)
    setRenderFailed(false)

    const run = async () => {
      try {
        const page = await doc.getPage(pageNumber)
        if (cancelled) return
        const base = page.getViewport({ scale: 1 })
        if (base.width > 0 && base.height > 0) {
          setLocalSize({ width: base.width, height: base.height })
          onPageSize(pageNumber, base.width, base.height)
        }
        const viewport = page.getViewport({ scale })
        const dpr = Math.max(1, window.devicePixelRatio || 1)
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr))
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr))
        canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`
        canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`
        renderTask = page.render({
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        })
        await renderTask.promise
        renderTask = null
        if (cancelled) return
        setRendering(false)
      } catch (reason) {
        if (cancelled) return
        const name = errorName(reason)
        if (name === 'RenderingCancelledException' || name === 'AbortException') return
        setRendering(false)
        setRenderFailed(true)
      }
    }
    void run()

    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [doc, pageNumber, scale, visible, onPageSize])

  const box = localSize ?? knownSize ?? defaultSize
  const width = Math.max(1, Math.floor(box.width * scale))
  const height = Math.max(1, Math.floor(box.height * scale))

  return (
    <div
      ref={(element) => {
        wrapperRef.current = element
        registerPageRef(pageNumber, element)
      }}
      data-page-number={pageNumber}
      className="relative shrink-0 bg-white shadow-xl shadow-black/40"
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      {visible ? (
        <>
          <canvas
            ref={canvasRef}
            className={
              rendering
                ? 'block h-full w-full opacity-0'
                : 'block h-full w-full opacity-100 transition-opacity duration-150'
            }
          />
          {rendering && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-muted">
              <LoaderCircle size={14} className="animate-spin" />
            </div>
          )}
          {!rendering && renderFailed && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/90 px-4 text-center text-xs text-danger">
              Could not render page {pageNumber}
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}

export function PdfViewer({ tab }: ViewerProps) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<PdfErrorInfo | null>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [defaultSize, setDefaultSize] = useState<PageSize>({ width: 612, height: 792 })
  const [pageSizes, setPageSizes] = useState<Record<number, PageSize>>({})
  const [pageNumber, setPageNumber] = useState(1)
  const [zoom, setZoom] = useState<'fit-width' | number>('fit-width')
  const [viewportWidth, setViewportWidth] = useState(0)
  const [loadGeneration, setLoadGeneration] = useState(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pageRefs = useRef(new Map<number, HTMLDivElement>())

  useEffect(() => {
    let cancelled = false
    let loadingTask: ReturnType<typeof getDocument> | null = null
    setLoading(true)
    setError(null)
    setDoc(null)
    setNumPages(0)
    setPageNumber(1)
    setZoom('fit-width')
    setPageSizes({})
    setLoadGeneration((value) => value + 1)
    pageRefs.current.clear()

    const loadUrl = async () => {
      const task = getDocument({
        url: buildMediaUrl(tab.root, tab.path, tab.externalRevision),
        rangeChunkSize: 65536,
      })
      loadingTask = task
      return task.promise
    }

    const loadFallback = async () => {
      const binary = await readBinaryBase64(tab.root, tab.path)
      const task = getDocument({ data: decodeBase64ToBytes(binary.dataBase64) })
      loadingTask = task
      return task.promise
    }

    const load = async () => {
      let loaded: PDFDocumentProxy
      try {
        try {
          loaded = await loadUrl()
        } catch (primaryError) {
          if (cancelled) return
          const name = errorName(primaryError)
          if (name === 'PasswordException' || name === 'InvalidPDFException') throw primaryError
          // The custom protocol may be unavailable (e.g. dev browser outside Tauri).
          if (loadingTask) {
            void loadingTask.destroy().catch(() => undefined)
            loadingTask = null
          }
          loaded = await loadFallback()
        }
      } catch (reason) {
        if (cancelled) return
        setError(describePdfError(reason))
        setLoading(false)
        return
      }
      if (cancelled) return
      if (loaded.numPages <= 0) {
        setError({
          title: 'This PDF has no pages',
          description: 'The document appears to be empty. Open it with its default app instead.',
        })
        setLoading(false)
        return
      }

      let firstPageSize: PageSize = { width: 612, height: 792 }
      try {
        const firstPage = await loaded.getPage(1)
        if (cancelled) return
        const viewport = firstPage.getViewport({ scale: 1 })
        if (viewport.width > 0 && viewport.height > 0) {
          firstPageSize = { width: viewport.width, height: viewport.height }
        }
      } catch {
        // Keep the US Letter fallback placeholder size.
      }
      if (cancelled) return
      setDefaultSize(firstPageSize)
      setNumPages(loaded.numPages)
      setDoc(loaded)
      setLoading(false)
    }

    void load()

    return () => {
      cancelled = true
      if (loadingTask) void loadingTask.destroy().catch(() => undefined)
    }
  }, [tab.root, tab.path, tab.externalRevision])

  useEffect(() => {
    if (loading || error) return
    const element = scrollRef.current
    if (!element) return
    const update = () => setViewportWidth(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [loading, error, doc])

  useEffect(() => {
    const root = scrollRef.current
    if (!root || !doc) return
    let frame = 0
    const updateCurrentPage = () => {
      frame = 0
      const threshold = root.getBoundingClientRect().top + 80
      let current = 1
      for (let page = 1; page <= numPages; page += 1) {
        const element = pageRefs.current.get(page)
        if (!element) continue
        if (element.getBoundingClientRect().top <= threshold) current = page
        else break
      }
      setPageNumber((previous) => (previous === current ? previous : current))
    }
    const handleScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(updateCurrentPage)
    }
    root.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      root.removeEventListener('scroll', handleScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [doc, numPages, loading])

  const fitScale = useMemo(() => {
    if (defaultSize.width <= 0 || viewportWidth <= 0) return 1
    const available = Math.max(viewportWidth - 48, 120)
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, available / defaultSize.width))
  }, [defaultSize.width, viewportWidth])

  const effectiveScale = zoom === 'fit-width' ? fitScale : zoom

  const setNumericZoom = (value: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value))
    setZoom(Number(clamped.toFixed(4)))
  }

  const registerPageRef = useCallback(
    (page: number, element: HTMLDivElement | null) => {
      if (element) pageRefs.current.set(page, element)
      else pageRefs.current.delete(page)
    },
    [],
  )

  const handlePageSize = useCallback(
    (page: number, width: number, height: number) => {
      setPageSizes((current) => {
        const existing = current[page]
        if (
          existing &&
          Math.abs(existing.width - width) < 0.01 &&
          Math.abs(existing.height - height) < 0.01
        ) {
          return current
        }
        return { ...current, [page]: { width, height } }
      })
    },
    [],
  )

  const scrollToPage = (page: number, behavior: ScrollBehavior) => {
    const element = pageRefs.current.get(page)
    const root = scrollRef.current
    if (!element || !root) return
    const rootRect = root.getBoundingClientRect()
    const elementRect = element.getBoundingClientRect()
    root.scrollTo({
      top: Math.max(0, root.scrollTop + elementRect.top - rootRect.top - 16),
      behavior,
    })
  }

  const goToPage = (requested: number, behavior: ScrollBehavior = 'smooth') => {
    if (numPages <= 0) return
    const next = Math.max(1, Math.min(numPages, Math.trunc(requested)))
    setPageNumber(next)
    scrollToPage(next, behavior)
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Opening PDF…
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
        title={error.title}
        description={error.description}
      />
    )
  }

  if (!doc) return null

  return (
    <div className="flex h-full w-full flex-col bg-app">
      <div className="flex h-10 shrink-0 items-center justify-between gap-4 border-b border-border bg-panel/60 px-4 text-[11.5px] text-muted">
        <div className="flex min-w-0 items-center gap-2.5">
          <FileText size={13} className="shrink-0 text-rose-300" />
          <span className="truncate font-mono text-[11.5px] text-text/85" title={tab.path}>
            {tab.relativePath}
          </span>
          <span className="shrink-0 text-faint">·</span>
          <span className="shrink-0 tabular-nums">{formatBytes(tab.size)}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-lg border border-border bg-app/60 p-0.5">
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Previous page"
              disabled={pageNumber <= 1}
              onClick={() => goToPage(pageNumber - 1)}
            >
              <ChevronLeft size={13} />
            </button>
            <input
              type="number"
              min={1}
              max={numPages}
              value={pageNumber}
              aria-label="Current page"
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10)
                if (!Number.isFinite(parsed)) return
                goToPage(parsed, 'auto')
              }}
              className="h-6 w-11 rounded-md border border-border bg-app/70 px-1 text-center text-[11px] text-text tabular-nums outline-none [appearance:textfield] focus:border-accent/50 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span className="px-1 text-[11px] text-muted tabular-nums">/ {numPages}</span>
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Next page"
              disabled={pageNumber >= numPages}
              onClick={() => goToPage(pageNumber + 1)}
            >
              <ChevronRight size={13} />
            </button>
          </div>

          <div className="flex items-center gap-0.5 rounded-lg border border-border bg-app/60 p-0.5">
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Zoom out"
              onClick={() => setNumericZoom(effectiveScale / 1.25)}
            >
              <Minus size={13} />
            </button>
            <span className="w-12 text-center text-[11px] text-text/80 tabular-nums">
              {Math.round(effectiveScale * 100)}%
            </span>
            <button
              type="button"
              className="icon-button h-6 w-6"
              title="Zoom in"
              onClick={() => setNumericZoom(effectiveScale * 1.25)}
            >
              <Plus size={13} />
            </button>
            <div className="mx-1 h-3.5 w-px bg-border" />
            <button
              type="button"
              title="Fit page width"
              onClick={() => setZoom('fit-width')}
              className={
                zoom === 'fit-width'
                  ? 'rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent'
                  : 'rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text'
              }
            >
              Fit Width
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
      </div>

      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto bg-[#14161a]">
        <div className="flex min-h-full w-max min-w-full flex-col items-center gap-4 p-6">
          {Array.from({ length: numPages }, (_, index) => {
            const page = index + 1
            return (
              <PdfPageView
                key={`${loadGeneration}:${page}`}
                doc={doc}
                pageNumber={page}
                scale={effectiveScale}
                defaultSize={defaultSize}
                knownSize={pageSizes[page]}
                scrollRootRef={scrollRef}
                registerPageRef={registerPageRef}
                onPageSize={handlePageSize}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
