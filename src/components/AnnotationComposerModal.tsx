import { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, X } from 'lucide-react'
import { useAnnotations, useCordis } from '../core/hooks/useCordis'
import { annotationSideLabel } from '../lib/annotationsFormat'
import { formatFileRef } from '../lib/contextFormat'
import { shortcutLabel } from '../lib/format'

function clampLineRaw(raw: string, fallback: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.floor(parsed))
}

function sideBadgeClass(side: 'file' | 'diff-original' | 'diff-modified' | 'markdown'): string {
  switch (side) {
    case 'diff-original':
      return 'bg-warning/12 text-warning'
    case 'diff-modified':
      return 'bg-success/12 text-success'
    case 'markdown':
      return 'bg-white/[0.06] text-muted'
    default:
      return ''
  }
}

/** Dark-first modal composer for a pending review annotation on a file/line range. */
export function AnnotationComposerModal() {
  const ctx = useCordis()
  const { composerTarget: target } = useAnnotations()
  const [comment, setComment] = useState('')
  const [startDraft, setStartDraft] = useState('1')
  const [endDraft, setEndDraft] = useState('1')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const saveRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!target) return
    setComment('')
    setStartDraft(String(target.startLine))
    setEndDraft(String(target.endLine))
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [target])

  useEffect(() => {
    if (!target) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        ctx.annotations.closeComposer()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        saveRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [ctx, target])

  if (!target) return null

  const startLine = clampLineRaw(startDraft, target.startLine)
  const endLine = Math.max(startLine, clampLineRaw(endDraft, target.endLine))
  const ref = formatFileRef(target.relativePath, {
    startLine,
    endLine,
  })
  const side = annotationSideLabel(target.side)

  const normalizeLines = () => {
    const nextStart = clampLineRaw(startDraft, target.startLine)
    const nextEnd = Math.max(nextStart, clampLineRaw(endDraft, target.endLine))
    setStartDraft(String(nextStart))
    setEndDraft(String(nextEnd))
  }

  const save = () => {
    const trimmed = comment.trim()
    if (!trimmed) {
      ctx.tabs.showNotice('Write a comment before adding the review note')
      textareaRef.current?.focus()
      return
    }
    const added = ctx.annotations.add(
      {
        ...target,
        startLine,
        endLine,
      },
      trimmed,
    )
    if (!added) {
      ctx.tabs.showNotice('Could not add this review note')
      return
    }
    ctx.annotations.closeComposer()
    ctx.tabs.showNotice(
      `Added review note on ${formatFileRef(added.relativePath, {
        startLine: added.startLine,
        endLine: added.endLine,
      })}`,
    )
  }
  saveRef.current = save

  const saveShortcut = shortcutLabel('Mod+Enter')

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1.5px]"
      onClick={() => ctx.annotations.closeComposer()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Add review note"
        onClick={(event) => event.stopPropagation()}
        style={{ colorScheme: 'dark' }}
        className="animate-fade-in flex max-h-[min(720px,calc(100vh-32px))] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-border-strong bg-panel/95 text-[13px] text-text shadow-2xl shadow-black/50 backdrop-blur-xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <MessageSquarePlus size={15} className="shrink-0 text-accent" />
              <h1 className="text-[14px] font-semibold tracking-tight text-text">Add Review Note</h1>
            </div>
            <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
              <span
                className="min-w-0 truncate font-mono text-[11.5px] text-text/80"
                title={target.relativePath}
              >
                {ref}
              </span>
              {side && (
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${sideBadgeClass(target.side)}`}
                >
                  {side}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            title="Close (Esc)"
            aria-label="Close review note composer"
            onClick={() => ctx.annotations.closeComposer()}
            className="icon-button h-7 w-7 shrink-0"
          >
            <X size={15} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
            <span className="text-[10.5px] font-semibold tracking-[0.08em] text-faint uppercase">
              Lines
            </span>
            <label className="inline-flex items-center gap-1.5">
              From
              <input
                type="number"
                min={1}
                step={1}
                aria-label="Start line"
                value={startDraft}
                onChange={(event) => setStartDraft(event.target.value)}
                onBlur={normalizeLines}
                className="w-[66px] rounded-md border border-border bg-app/70 px-2 py-1 text-right text-[11.5px] tabular-nums text-text outline-none focus:border-accent/50"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              To
              <input
                type="number"
                min={1}
                step={1}
                aria-label="End line"
                value={endDraft}
                onChange={(event) => setEndDraft(event.target.value)}
                onBlur={normalizeLines}
                className="w-[66px] rounded-md border border-border bg-app/70 px-2 py-1 text-right text-[11.5px] tabular-nums text-text outline-none focus:border-accent/50"
              />
            </label>
          </div>

          {target.excerpt && (
            <div>
              <div className="mb-1 text-[10.5px] font-semibold tracking-[0.08em] text-faint uppercase">
                Selection excerpt
              </div>
              <pre className="max-h-[148px] overflow-auto rounded-lg border border-border bg-app/70 px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-muted selectable">
                {target.excerpt}
              </pre>
            </div>
          )}

          <textarea
            ref={textareaRef}
            autoFocus
            value={comment}
            rows={4}
            spellCheck={false}
            aria-label="Review note comment"
            placeholder="What should change here? Be specific — this note is copied into an agent-ready prompt."
            onChange={(event) => setComment(event.target.value)}
            className="w-full resize-y rounded-lg border border-border-strong bg-app/70 px-3 py-2 text-[12.5px] leading-relaxed text-text outline-none selectable placeholder:text-faint focus:border-accent/50"
          />
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-white/[0.015] px-5 py-3">
          <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-faint">
            <kbd className="rounded border border-border-strong bg-white/[0.04] px-1 py-px font-mono text-[10px]">
              Esc
            </kbd>
            <span className="shrink-0">cancel</span>
            <span className="shrink-0 text-faint/50">·</span>
            <kbd className="rounded border border-border-strong bg-white/[0.04] px-1 py-px font-mono text-[10px]">
              {saveShortcut}
            </kbd>
            <span className="truncate">add note</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => ctx.annotations.closeComposer()}
              className="rounded-lg px-3 py-1.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-text"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!comment.trim()}
              title={`Add Note (${saveShortcut})`}
              onClick={save}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent/20 px-3 py-1.5 text-[11.5px] font-medium text-accent transition-colors enabled:hover:bg-accent/30 disabled:cursor-default disabled:bg-white/[0.04] disabled:text-faint"
            >
              <MessageSquarePlus size={12} />
              Add Note
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
