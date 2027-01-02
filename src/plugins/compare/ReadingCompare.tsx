import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import type { Comparison } from '../../core/ipc/checkpoints'
import { alignLines } from '../../lib/alignLines'
import { MarkdownContent, type RehypePlugins } from '../viewer-markdown/MarkdownContent'
import { splitYamlFrontmatter } from '../viewer-markdown/toc'
import { markChanges } from './markChanges'
import { Pane, VersionNote, type Side } from './Panes'
import { textOf } from './versions'

const SIDES: readonly Side[] = ['before', 'after']
const NO_PLUGINS: RehypePlugins = []

/** Both versions as rendered documents, with the changed parts marked. */
export function ReadingCompare({ comparison }: { comparison: Comparison }) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const panesRef = useRef<Record<Side, HTMLDivElement | null>>({ before: null, after: null })
  /** Panes scrolled by code, whose next event must not move the other one. */
  const placedRef = useRef(new Set<HTMLDivElement>())
  /** Changes that are visible on at least one side, in order. */
  const [visible, setVisible] = useState<number[]>([])
  const [current, setCurrent] = useState<number | null>(null)

  const { before, after, plugins } = useMemo(() => {
    const before = splitYamlFrontmatter(textOf(comparison.before))
    const after = splitYamlFrontmatter(textOf(comparison.after))
    const isBoth = comparison.before.type === 'text' && comparison.after.type === 'text'
    const hunks = isBoth ? alignLines(before.body.split('\n'), after.body.split('\n')) : []
    const plugins: Record<Side, RehypePlugins> = isBoth
      ? {
          before: [
            markChanges(
              hunks.map((hunk, index) => ({ from: hunk.fromA + 1, to: hunk.toA + 1, index })),
            ),
          ],
          after: [
            markChanges(
              hunks.map((hunk, index) => ({ from: hunk.fromB + 1, to: hunk.toB + 1, index })),
            ),
          ],
        }
      : { before: NO_PLUGINS, after: NO_PLUGINS }
    return { before, after, plugins }
  }, [comparison])

  // Some changes have no place to mark, such as added blank lines.
  useEffect(() => {
    const marked = new Set<number>()
    for (const element of hostRef.current?.querySelectorAll('[data-change]') ?? []) {
      marked.add(Number(element.getAttribute('data-change')))
    }
    setVisible([...marked].sort((a, b) => a - b))
    setCurrent(null)
  }, [plugins])

  const place = (pane: HTMLDivElement, top: number) => {
    const previous = pane.scrollTop
    pane.scrollTop = top
    // No event follows when the position stays the same.
    if (pane.scrollTop !== previous) placedRef.current.add(pane)
  }

  const handleScroll = (side: Side) => {
    const source = panesRef.current[side]
    const other = panesRef.current[side === 'before' ? 'after' : 'before']
    if (!source || !other || placedRef.current.delete(source)) return
    const range = source.scrollHeight - source.clientHeight
    const fraction = range > 0 ? source.scrollTop / range : 0
    place(other, Math.round(fraction * (other.scrollHeight - other.clientHeight)))
  }

  const goTo = (step: 1 | -1) => {
    if (visible.length === 0) return
    const position = current === null ? (step === 1 ? -1 : 0) : visible.indexOf(current)
    const change = visible[(position + step + visible.length) % visible.length]
    setCurrent(change)
    for (const element of hostRef.current?.querySelectorAll('[data-current]') ?? []) {
      element.removeAttribute('data-current')
    }
    const targets = SIDES.flatMap((side) => {
      const pane = panesRef.current[side]
      const elements = [...(pane?.querySelectorAll(`[data-change="${change}"]`) ?? [])]
      return pane && elements.length > 0 ? [{ pane, elements }] : []
    })
    for (const { pane, elements } of targets) {
      for (const element of elements) element.setAttribute('data-current', 'true')
      const offset = elements[0].getBoundingClientRect().top - pane.getBoundingClientRect().top
      const top = Math.max(0, pane.scrollTop + offset - pane.clientHeight / 4)
      // With a place on both sides, neither follows the other.
      if (targets.length > 1) place(pane, top)
      else pane.scrollTop = top
    }
  }

  const content = { before, after }
  const isFrontmatterChanged =
    comparison.before.type === 'text' &&
    comparison.after.type === 'text' &&
    before.frontmatter !== after.frontmatter

  return (
    <div className="flex h-full flex-col">
      {(visible.length > 0 || isFrontmatterChanged) && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-4 text-[11px] text-muted">
          <span className="tabular-nums">
            {current === null
              ? `${visible.length} ${visible.length === 1 ? 'change' : 'changes'}`
              : `Change ${visible.indexOf(current) + 1} of ${visible.length}`}
          </span>
          <button
            type="button"
            title="Previous change"
            aria-label="Previous change"
            disabled={visible.length === 0}
            onClick={() => goTo(-1)}
            className="icon-button h-6 w-6"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            title="Next change"
            aria-label="Next change"
            disabled={visible.length === 0}
            onClick={() => goTo(1)}
            className="icon-button h-6 w-6"
          >
            <ChevronDown size={13} />
          </button>
          {isFrontmatterChanged && <span>The document properties changed as well.</span>}
        </div>
      )}
      <div ref={hostRef} className="grid min-h-0 flex-1 grid-cols-2">
        {SIDES.map((side) => (
          <Pane
            key={side}
            side={side}
            onScroll={() => handleScroll(side)}
            scrollRef={(element) => {
              panesRef.current[side] = element
            }}
          >
            {comparison[side].type === 'text' ? (
              <article className="markdown-body selectable">
                {content[side].frontmatter !== null && (
                  <details
                    open={isFrontmatterChanged}
                    className="mb-6 rounded-lg border border-border bg-panel/50 px-3 py-2 text-[12px] text-muted"
                  >
                    <summary className="cursor-pointer font-medium select-none">
                      Frontmatter
                    </summary>
                    <pre className="mt-2! mb-0! border-border! bg-app/70! p-3!">
                      <code>{content[side].frontmatter}</code>
                    </pre>
                  </details>
                )}
                <MarkdownContent body={content[side].body} rehypePlugins={plugins[side]} />
              </article>
            ) : (
              <VersionNote version={comparison[side]} side={side} />
            )}
          </Pane>
        ))}
      </div>
    </div>
  )
}
