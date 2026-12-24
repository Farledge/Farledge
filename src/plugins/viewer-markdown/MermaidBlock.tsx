import { useEffect, useId, useRef, useState, type MouseEvent } from 'react'
import {
  Check,
  Code2,
  Copy,
  LoaderCircle,
  Minus,
  Plus,
  TriangleAlert,
  Workflow,
} from 'lucide-react'
import { copyToClipboard } from '../../lib/contextFormat'
import { openExternalUrl } from '../../core/ipc/fs'

type MermaidModule = typeof import('mermaid')['default']

let mermaidPromise: Promise<MermaidModule> | null = null
let renderCounter = 0

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((mod) => {
      const mermaid = mod.default
      mermaid.initialize({
        startOnLoad: false,
        suppressErrorRendering: true,
        securityLevel: 'strict',
        theme: 'dark',
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", sans-serif',
        themeVariables: {
          darkMode: true,
          background: '#0e1014',
          primaryColor: '#1b2434',
          primaryTextColor: '#e6e8ec',
          primaryBorderColor: '#4c76b8',
          secondaryColor: '#161920',
          secondaryTextColor: '#d7dae0',
          secondaryBorderColor: '#2d3340',
          tertiaryColor: '#111317',
          tertiaryTextColor: '#d7dae0',
          lineColor: '#7b8798',
          textColor: '#d7dae0',
          mainBkg: '#161b26',
          nodeBorder: '#3b4b68',
          clusterBkg: '#11141c',
          clusterBorder: '#283042',
          titleColor: '#f1f2f5',
          edgeLabelBackground: '#0e1014',
          actorBkg: '#1b2434',
          actorBorder: '#4c76b8',
          actorTextColor: '#e6e8ec',
          signalColor: '#8b919d',
          signalTextColor: '#e6e8ec',
          labelBoxBkgColor: '#161920',
          labelBoxBorderColor: '#2d3340',
          noteBkgColor: '#1e2430',
          noteTextColor: '#d7dae0',
          noteBorderColor: '#3b4b68',
          fontSize: '13px',
        },
      })
      return mermaid
    }).catch((err) => {
      // Allow retry if a transient dynamic import failure happens.
      mermaidPromise = null
      throw err
    })
  }
  return mermaidPromise
}

const ZOOM_STEPS = [50, 75, 100, 125, 150, 200] as const

interface MermaidBlockProps {
  code: string
}

export function MermaidBlock({ code }: MermaidBlockProps) {
  const reactId = useId()
  const baseId = reactId.replace(/[^a-zA-Z0-9_-]/g, '')
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'diagram' | 'source'>('diagram')
  const [zoom, setZoom] = useState<number>(100)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    setZoom(100)
  }, [code])

  const handleSvgClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element | null
    const anchor = target?.closest('a')
    if (!anchor) return
    // Never let links inside rendered diagrams navigate the app WebView away.
    event.preventDefault()
    const href =
      anchor.getAttribute('href') ??
      anchor.getAttribute('xlink:href') ??
      anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
    if (href && /^(https?:|mailto:)/i.test(href)) {
      void openExternalUrl(href).catch((reason) => console.error(reason))
    }
  }

  useEffect(() => {
    let cancelled = false
    const trimmed = code.trim()
    if (!trimmed) {
      setSvg(null)
      setError('Empty Mermaid block')
      setLoading(false)
      return
    }

    setLoading(true)
    setError(null)
    renderCounter += 1
    const renderId = `farledge-mermaid-${baseId}-${renderCounter}`

    loadMermaid()
      .then((mermaid) => mermaid.render(renderId, trimmed))
      .then(({ svg: rendered }) => {
        if (cancelled) return
        setSvg(rendered)
        setError(null)
        setLoading(false)
      })
      .catch((reason) => {
        // Mermaid sometimes leaves a detached error container in document.body.
        document.getElementById(`d${renderId}`)?.remove()
        if (cancelled) return
        setSvg(null)
        setError(reason instanceof Error ? reason.message : String(reason))
        setLoading(false)
      })

    return () => {
      cancelled = true
      document.getElementById(`d${renderId}`)?.remove()
    }
  }, [code, baseId])

  const handleCopy = async () => {
    const ok = await copyToClipboard(code)
    if (!ok) return
    setCopied(true)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false)
      copyTimerRef.current = null
    }, 1500)
  }

  const zoomIndex = ZOOM_STEPS.indexOf(zoom as (typeof ZOOM_STEPS)[number])
  const canZoomOut = zoom > ZOOM_STEPS[0]
  const canZoomIn = zoom < ZOOM_STEPS[ZOOM_STEPS.length - 1]

  const stepZoom = (delta: -1 | 1) => {
    if (zoomIndex === -1) {
      setZoom(100)
      return
    }
    const next = Math.min(ZOOM_STEPS.length - 1, Math.max(0, zoomIndex + delta))
    setZoom(ZOOM_STEPS[next])
  }

  return (
    <div className="mermaid-card my-5 overflow-hidden rounded-[10px] border border-border bg-[#0e1014]">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-panel/70 px-3 py-1.5 text-[11px] select-none">
        <div className="flex items-center gap-1.5 text-muted">
          <Workflow size={12.5} className="text-accent/85" />
          <span className="font-medium text-text/90">Mermaid</span>
          {error && (
            <span className="ml-1 inline-flex items-center gap-1 rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-medium text-danger">
              <TriangleAlert size={10} />
              Syntax error
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {view === 'diagram' && svg && !error && (
            <div className="mr-1 flex items-center gap-0.5 rounded-md border border-border bg-app/70 px-0.5 py-0.5">
              <button
                type="button"
                className="icon-button h-5 w-5 disabled:opacity-35"
                title="Zoom out"
                aria-label="Zoom out diagram"
                disabled={!canZoomOut}
                onClick={() => stepZoom(-1)}
              >
                <Minus size={11} />
              </button>
              <button
                type="button"
                className="min-w-[38px] rounded px-1 text-center text-[10.5px] tabular-nums text-muted transition-colors hover:text-text"
                title="Reset zoom"
                onClick={() => setZoom(100)}
              >
                {zoom}%
              </button>
              <button
                type="button"
                className="icon-button h-5 w-5 disabled:opacity-35"
                title="Zoom in"
                aria-label="Zoom in diagram"
                disabled={!canZoomIn}
                onClick={() => stepZoom(1)}
              >
                <Plus size={11} />
              </button>
            </div>
          )}

          <div className="flex items-center rounded-md border border-border bg-app/70 p-0.5">
            <button
              type="button"
              onClick={() => setView('diagram')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] transition-colors ${
                view === 'diagram'
                  ? 'bg-active text-text'
                  : 'text-muted hover:text-text'
              }`}
            >
              <Workflow size={10.5} />
              Diagram
            </button>
            <button
              type="button"
              onClick={() => setView('source')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] transition-colors ${
                view === 'source'
                  ? 'bg-active text-text'
                  : 'text-muted hover:text-text'
              }`}
            >
              <Code2 size={10.5} />
              Source
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopy()}
            title="Copy Mermaid source"
            aria-label="Copy Mermaid source"
            className="icon-button ml-0.5 h-6 w-6"
          >
            {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
          </button>
        </div>
      </div>

      {view === 'source' ? (
        <pre className="mermaid-source m-0! rounded-none! border-0! bg-transparent! p-4!">
          <code>{code}</code>
        </pre>
      ) : loading ? (
        <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-muted">
          <LoaderCircle size={13} className="animate-spin" />
          Rendering diagram…
        </div>
      ) : error ? (
        <div className="space-y-3 p-4">
          <div className="flex items-start gap-2 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[11.5px] leading-relaxed text-danger">
            <TriangleAlert size={13} className="mt-0.5 shrink-0" />
            <span className="selectable break-words">{error}</span>
          </div>
          <pre className="mermaid-source m-0! rounded-lg! border-border! bg-app/70! p-3!">
            <code>{code}</code>
          </pre>
        </div>
      ) : svg ? (
        <div className="mermaid-viewport overflow-auto px-4 py-5">
          <div
            className={`mermaid-svg mx-auto flex justify-center${zoom !== 100 ? ' is-zoomed' : ''}`}
            style={zoom === 100 ? undefined : { zoom: zoom / 100 }}
            onClick={handleSvgClick}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      ) : null}
    </div>
  )
}
