import {
  isValidElement,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type ComponentProps,
} from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { FileWarning, ListTree, LoaderCircle, MessageSquarePlus, X } from 'lucide-react'
import type { ViewerProps } from '../../core/services/fileHandlers'
import { openExternalUrl, readTextFile } from '../../core/ipc/fs'
import { FileNotice } from '../shared/FileNotice'
import { shortcutLabel } from '../../lib/format'
import { formatFileRef } from '../../lib/contextFormat'
import { CopyRefButton } from '../../components/CopyRefButton'
import { usePaneId } from '../../components/PaneContext'
import { useLiveDraft } from '../shared/useLiveDraft'
import { MermaidBlock } from './MermaidBlock'
import {
  extractToc,
  findActiveHeadingId,
  getMinHeadingLevel,
  rehypeHeadingIds,
  splitYamlFrontmatter,
} from './toc'

// CodeMirror is only fetched when the user enters Edit mode.
const CodeEditor = lazy(() =>
  import('../shared/CodeEditor').then((module) => ({ default: module.CodeEditor })),
)

const TOC_OPEN_KEY = 'farledge.markdown.tocOpen'
const MERMAID_LANG_RE = /(?:^|\s)language-mermaid(?:\s|$)/

function readStoredTocOpen(): boolean {
  try {
    return globalThis.localStorage?.getItem(TOC_OPEN_KEY) === '1'
  } catch {
    return false
  }
}

function extractMermaidCode(children: ReactNode): string | null {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    return null
  }
  const className = children.props.className ?? ''
  if (!MERMAID_LANG_RE.test(className)) return null
  const raw = children.props.children
  if (typeof raw === 'string') return raw.replace(/\n$/, '')
  if (Array.isArray(raw) && raw.every((part) => typeof part === 'string')) {
    return raw.join('').replace(/\n$/, '')
  }
  return null
}

function findScopedElementById(container: HTMLElement | null, id: string): HTMLElement | null {
  if (!container || !id) return null
  const nodes = container.querySelectorAll<HTMLElement>('[id]')
  for (const node of nodes) {
    if (node.id === id) return node
  }
  return null
}

export function MarkdownViewer({ ctx, tab }: ViewerProps) {
  const paneId = usePaneId()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<'binary' | 'tooLarge' | null>(null)
  const [tocOpen, setTocOpen] = useState<boolean>(readStoredTocOpen)
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null)
  /** Which file the preview has already opened; refreshes of it stay silent. */
  const loadedKeyRef = useRef<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const manualActiveRef = useRef<{ id: string; until: number } | null>(null)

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

  const isEditing = tab.mode === 'edit'
  const draft = useLiveDraft(ctx, tab, !isEditing)
  const source = draft ?? tab.content ?? ''

  const { frontmatter, body: markdownBody } = useMemo(
    () => (isEditing ? { frontmatter: null, body: source } : splitYamlFrontmatter(source)),
    [isEditing, source],
  )
  const toc = useMemo(
    () => (isEditing ? [] : extractToc(source)),
    [isEditing, source],
  )
  const minLevel = useMemo(() => getMinHeadingLevel(toc), [toc])

  const toggleToc = useCallback(() => {
    setTocOpen((prev) => {
      const next = !prev
      try {
        globalThis.localStorage?.setItem(TOC_OPEN_KEY, next ? '1' : '0')
      } catch {
        // ignore storage errors
      }
      return next
    })
  }, [])

  const scrollToTarget = useCallback((rawId: string) => {
    const target = findScopedElementById(scrollRef.current, rawId)
    if (!target) return
    manualActiveRef.current = { id: rawId, until: Date.now() + 800 }
    setActiveHeadingId(rawId)
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  // Keep active heading synchronized with scroll position when the outline is visible.
  useEffect(() => {
    if (isEditing || loading || notice || error || toc.length === 0) {
      manualActiveRef.current = null
      setActiveHeadingId(null)
      return
    }
    const container = scrollRef.current
    if (!container) return

    let frame = 0
    const clearManual = () => {
      manualActiveRef.current = null
    }
    const updateActive = () => {
      frame = 0
      const manual = manualActiveRef.current
      if (manual && Date.now() < manual.until) {
        setActiveHeadingId(manual.id)
        return
      }
      manualActiveRef.current = null
      const containerTop = container.getBoundingClientRect().top
      const positions: { id: string; top: number }[] = []
      const headings = container.querySelectorAll<HTMLElement>(
        'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]',
      )
      for (const el of headings) {
        positions.push({ id: el.id, top: el.getBoundingClientRect().top - containerTop })
      }
      setActiveHeadingId(findActiveHeadingId(positions, 96))
    }

    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(updateActive)
    }

    updateActive()
    container.addEventListener('scroll', onScroll, { passive: true })
    container.addEventListener('wheel', clearManual, { passive: true })
    container.addEventListener('pointerdown', clearManual, { passive: true })
    container.addEventListener('keydown', clearManual, { passive: true })
    window.addEventListener('resize', onScroll, { passive: true })
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      container.removeEventListener('scroll', onScroll)
      container.removeEventListener('wheel', clearManual)
      container.removeEventListener('pointerdown', clearManual)
      container.removeEventListener('keydown', clearManual)
      window.removeEventListener('resize', onScroll)
    }
  }, [isEditing, loading, notice, error, toc, tocOpen])

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          if (!href) return
          if (href.startsWith('#')) {
            let decoded = href.slice(1)
            try {
              decoded = decodeURIComponent(decoded)
            } catch {
              // keep raw fragment if malformed percent encoding
            }
            scrollToTarget(decoded)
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
      pre({ children }) {
        const mermaidCode = extractMermaidCode(children)
        if (mermaidCode !== null) {
          return <MermaidBlock code={mermaidCode} />
        }
        return <pre>{children}</pre>
      },
    }),
    [scrollToTarget],
  )

  const rehypePlugins = useMemo(
    (): NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']> => [
      rehypeHeadingIds,
      [rehypeKatex, { throwOnError: false, strict: false, errorColor: '#f07178' }],
    ],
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

  const showOutlineToggle = !isEditing && toc.length > 0
  const showOutlinePanel = showOutlineToggle && tocOpen

  const toolbar = (
    <div className="pointer-events-none absolute top-0 right-0 left-0 z-10 flex justify-end p-3">
      <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-panel/85 p-1 shadow-lg shadow-black/20 backdrop-blur-md">
        {showOutlineToggle && (
          <button
            type="button"
            title={tocOpen ? 'Hide outline' : 'Show outline'}
            aria-label={tocOpen ? 'Hide outline' : 'Show outline'}
            aria-pressed={tocOpen}
            onClick={toggleToc}
            className={`icon-button h-6 w-6 ${tocOpen ? 'bg-active text-accent' : ''}`}
          >
            <ListTree size={12.5} />
          </button>
        )}
        <CopyRefButton
          className="icon-button h-6 w-6"
          iconSize={12.5}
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
          className="icon-button h-6 w-6"
        >
          <MessageSquarePlus size={12.5} />
        </button>
      </div>
    </div>
  )

  return (
    <div className="relative flex h-full w-full flex-col bg-app">
      {isEditing ? (
        <>
          {toolbar}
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
        </>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="relative flex min-w-0 flex-1 flex-col">
            {toolbar}
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
              <article className="markdown-body animate-fade-in selectable pt-12">
                {frontmatter !== null && (
                  <details className="mb-6 rounded-lg border border-border bg-panel/50 px-3 py-2 text-[12px] text-muted">
                    <summary className="cursor-pointer font-medium text-muted select-none">
                      Frontmatter
                    </summary>
                    <pre className="mt-2! mb-0! border-border! bg-app/70! p-3!">
                      <code>{frontmatter}</code>
                    </pre>
                  </details>
                )}
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={rehypePlugins}
                  components={components}
                >
                  {markdownBody}
                </ReactMarkdown>
              </article>
            </div>
          </div>

          {showOutlinePanel && (
            <aside
              aria-label="Document outline"
              className="flex w-[240px] shrink-0 flex-col border-l border-border bg-panel/55 select-none"
            >
              <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-[10.5px] font-semibold tracking-[0.06em] text-muted uppercase">
                    Outline
                  </span>
                  <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] tabular-nums text-faint">
                    {toc.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={toggleToc}
                  title="Hide outline"
                  aria-label="Hide outline"
                  className="icon-button h-5 w-5"
                >
                  <X size={12} />
                </button>
              </div>
              <nav className="min-h-0 flex-1 overflow-y-auto py-1.5">
                {toc.map((heading) => {
                  const depth = Math.max(0, heading.level - minLevel)
                  const isActive = heading.id === activeHeadingId
                  return (
                    <button
                      key={heading.id}
                      type="button"
                      onClick={() => scrollToTarget(heading.id)}
                      title={heading.text}
                      style={{ paddingLeft: `${12 + depth * 12}px` }}
                      className={`group flex w-full items-center border-l-2 py-1 pr-3 text-left text-[calc(12px*var(--ui-scale,1))] leading-snug transition-colors ${
                        isActive
                          ? 'border-accent bg-accent-soft/60 text-text'
                          : 'border-transparent text-muted hover:bg-hover hover:text-text'
                      }`}
                    >
                      <span className="truncate">{heading.text}</span>
                    </button>
                  )
                })}
              </nav>
            </aside>
          )}
        </div>
      )}
    </div>
  )
}
