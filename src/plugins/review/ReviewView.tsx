import { useEffect, useState, type KeyboardEvent } from 'react'
import {
  Check,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  Trash2,
  X,
} from 'lucide-react'
import type { AnnotationSide, ReviewAnnotation } from '../../core/services/annotations'
import { useAnnotations, useCordis, useWorkspace } from '../../core/hooks/useCordis'
import { annotationSideLabel, formatAnnotationsJson, formatAnnotationsMarkdown } from '../../lib/annotationsFormat'
import { formatFileRef } from '../../lib/contextFormat'
import { shortcutLabel } from '../../lib/format'
import { CopyRefButton } from '../../components/CopyRefButton'

function sideBadgeClass(side: AnnotationSide): string {
  switch (side) {
    case 'diff-original':
      return 'bg-warning/12 text-warning'
    case 'diff-modified':
      return 'bg-success/12 text-success'
    default:
      return 'bg-white/[0.06] text-muted'
  }
}

function noteCountLabel(count: number): string {
  return `${count} review note${count === 1 ? '' : 's'}`
}

function cleanSelection(annotation: ReviewAnnotation): string {
  return formatFileRef(annotation.relativePath, {
    startLine: annotation.startLine,
    endLine: annotation.endLine,
  })
}

export function ReviewView() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const annotations = useAnnotations()
  const root = workspace.activeRoot ?? annotations.root
  const projectName =
    workspace.openProjects.find((project) => project.root === root)?.name ??
    (root ? root.split('/').filter(Boolean).pop() ?? root : '')
  const items = annotations.items

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')

  // Reset transient row editing when switching projects.
  useEffect(() => {
    setEditingId(null)
    setEditText('')
  }, [root])

  const beginEdit = (annotation: ReviewAnnotation) => {
    setEditingId(annotation.id)
    setEditText(annotation.comment)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditText('')
  }

  const saveEdit = (annotation: ReviewAnnotation) => {
    if (!editText.trim()) {
      ctx.tabs.showNotice('A review note cannot be empty')
      return
    }
    const ok = ctx.annotations.update(annotation.root, annotation.id, editText)
    if (!ok) {
      ctx.tabs.showNotice('Could not update this review note')
      return
    }
    setEditingId(null)
    setEditText('')
    ctx.tabs.showNotice(`Updated review note on ${cleanSelection(annotation)}`)
  }

  const deleteAnnotation = (annotation: ReviewAnnotation) => {
    const ok = ctx.annotations.remove(annotation.root, annotation.id)
    if (!ok) return
    if (editingId === annotation.id) cancelEdit()
    ctx.tabs.showNotice(`Deleted review note on ${cleanSelection(annotation)}`)
  }

  const openAnnotation = (annotation: ReviewAnnotation) => {
    const name = annotation.name ?? annotation.relativePath.split('/').pop() ?? annotation.relativePath
    const tabId = ctx.tabs.openFile(annotation.root, {
      name,
      path: annotation.path,
      relativePath: annotation.relativePath,
      isDir: false,
      size: 0,
      modifiedMs: null,
      extension: annotation.extension ?? null,
    })
    if (!tabId) {
      ctx.tabs.showNotice(`No viewer is available for ${name}`)
      return
    }
    const tab = ctx.tabs.getTab(tabId, annotation.root)
    // Markdown preview has no line model; Edit mode uses CodeMirror so the jump works.
    if (tab?.handlerId === 'markdown' && tab.mode !== 'edit') {
      ctx.tabs.setMode(tabId, 'edit', annotation.root)
    }
    ctx.tabs.revealLine(tabId, annotation.startLine, annotation.endLine, annotation.root)
  }

  const handleEditKeys = (event: KeyboardEvent<HTMLTextAreaElement>, annotation: ReviewAnnotation) => {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelEdit()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      saveEdit(annotation)
    }
  }

  const count = items.length

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-2.5">
        <span className="truncate text-[calc(10.5px*var(--ui-scale,1))] font-semibold tracking-[0.08em] text-faint uppercase">
          Review · {count}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <CopyRefButton
            label="Copy MD"
            iconSize={11}
            disabled={count === 0}
            title="Copy review notes as Markdown"
            className="inline-flex items-center gap-1 rounded-md bg-accent/15 px-2 py-1 text-[calc(11px*var(--ui-scale,1))] font-medium text-accent transition-colors enabled:hover:bg-accent/25 disabled:cursor-default disabled:bg-transparent disabled:text-faint"
            getText={() => formatAnnotationsMarkdown(projectName, items)}
            onCopied={(ok) =>
              ctx.tabs.showNotice(
                ok
                  ? `Copied ${noteCountLabel(count)} as Markdown`
                  : 'Could not copy to clipboard',
              )
            }
          />
          <CopyRefButton
            label="JSON"
            iconSize={11}
            disabled={count === 0}
            title="Copy review notes as JSON"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[calc(11px*var(--ui-scale,1))] font-medium text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-text disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
            getText={() => formatAnnotationsJson(projectName, root ?? '', items)}
            onCopied={(ok) =>
              ctx.tabs.showNotice(
                ok ? `Copied ${noteCountLabel(count)} as JSON` : 'Could not copy to clipboard',
              )
            }
          />
          <button
            type="button"
            disabled={count === 0}
            title="Clear all review notes in this project"
            aria-label="Clear review notes"
            onClick={() => void ctx.commands.execute('review.clearAll')}
            className="icon-button h-7 w-7 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
          >
            <Trash2 size={12.5} />
          </button>
        </div>
      </div>

      {count === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5 py-8 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/[0.04] text-muted">
            <MessageSquareText size={19} strokeWidth={1.7} />
          </div>
          <div>
            <div className="text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text/90">
              No review notes yet
            </div>
            <p className="mt-1 max-w-[238px] text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-muted">
              Select code and press{' '}
              <kbd className="rounded border border-border-strong bg-white/[0.04] px-1 py-px font-mono text-[10px] text-muted">
                {shortcutLabel('Mod+Shift+M')}
              </kbd>
              , or click the{' '}
              <MessageSquarePlus size={11} className="inline -translate-y-px text-accent/90" />{' '}
              annotate button in Code, Markdown or Diff viewers.
            </p>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <div className="flex flex-col gap-1.5">
            {items.map((annotation) => {
              const ref = cleanSelection(annotation)
              const side = annotationSideLabel(annotation.side)
              const editing = editingId === annotation.id
              const header = (
                <div className="flex min-w-0 items-center gap-1.5 pr-12">
                  <MessageSquareText size={11} className="shrink-0 text-accent/80" />
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-[calc(10.5px*var(--ui-scale,1))] text-text/85"
                    title={annotation.relativePath}
                  >
                    {ref}
                  </span>
                  {side && (
                    <span
                      className={`shrink-0 rounded px-1.5 py-px text-[calc(9.5px*var(--ui-scale,1))] font-medium ${sideBadgeClass(annotation.side)}`}
                    >
                      {side}
                    </span>
                  )}
                </div>
              )
              return (
                <div
                  key={annotation.id}
                  className="group relative rounded-lg border border-border bg-white/[0.018] transition-colors hover:border-border-strong hover:bg-white/[0.03]"
                >
                  {!editing && (
                    <div className="absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                      <button
                        type="button"
                        title="Edit review note"
                        aria-label="Edit review note"
                        onClick={() => beginEdit(annotation)}
                        className="icon-button h-5 w-5"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        title="Delete review note"
                        aria-label="Delete review note"
                        onClick={() => deleteAnnotation(annotation)}
                        className="icon-button h-5 w-5 hover:text-danger"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  )}

                  {editing ? (
                    <div className="animate-fade-in px-2.5 py-2">
                      {header}
                      {annotation.excerpt && (
                        <pre className="mt-1.5 max-h-[3.2em] overflow-hidden rounded-md border border-border/70 bg-app/60 px-2 py-1 font-mono text-[10.5px] leading-[1.45] whitespace-pre-wrap break-words text-muted selectable">
                          {annotation.excerpt}
                        </pre>
                      )}
                      <textarea
                        autoFocus
                        value={editText}
                        rows={3}
                        spellCheck={false}
                        aria-label="Review note comment"
                        onChange={(event) => setEditText(event.target.value)}
                        onKeyDown={(event) => handleEditKeys(event, annotation)}
                        className="mt-2 w-full resize-y rounded-md border border-border-strong bg-app/80 px-2 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-text outline-none selectable placeholder:text-faint focus:border-accent/50"
                      />
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <span className="truncate text-[10px] text-faint">
                          {shortcutLabel('Mod+Enter')} save · Esc cancel
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title="Cancel (Esc)"
                            onClick={cancelEdit}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-text"
                          >
                            <X size={11} />
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={!editText.trim()}
                            title={`Save note (${shortcutLabel('Mod+Enter')})`}
                            onClick={() => saveEdit(annotation)}
                            className="inline-flex items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition-colors enabled:hover:bg-accent/25 disabled:cursor-default disabled:bg-transparent disabled:text-faint"
                          >
                            <Check size={11} />
                            Save
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      role="button"
                      tabIndex={0}
                      title={`Open ${ref}`}
                      onClick={() => openAnnotation(annotation)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          openAnnotation(annotation)
                        }
                      }}
                      className="block w-full cursor-pointer rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
                    >
                      {header}
                      {annotation.excerpt && (
                        <pre className="mt-1.5 max-h-[4.2em] overflow-hidden rounded-md border border-border/70 bg-app/60 px-2 py-1 font-mono text-[10.5px] leading-[1.45] whitespace-pre-wrap break-words text-muted selectable">
                          {annotation.excerpt}
                        </pre>
                      )}
                      <p className="mt-1.5 text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed whitespace-pre-wrap break-words text-text/90 selectable">
                        {annotation.comment}
                      </p>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
