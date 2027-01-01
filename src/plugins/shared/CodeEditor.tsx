import { useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from 'cordis'
import { basicSetup } from 'codemirror'
import { indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState, Transaction, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import type { PendingReveal, Tab } from '../../core/services/tabs'
import { useAnnotations } from '../../core/hooks/useCordis'
import { usePaneId } from '../../components/PaneContext'
import { normalizeRefPath } from '../../lib/contextFormat'
import { annotationLineHighlight, type AnnotationLineRange } from './annotationHighlight'
import { farledgeEditorExtensions } from './editorTheme'
import { loadLanguageExtension } from './languages'
import { detectLineEnding, withLineEnding, type LineEnding } from './lineEndings'
import { selectionFromView } from './selection'

export interface CodeEditorProps {
  ctx: Context
  tab: Tab
  /** Text loaded from disk to seed the document when no draft exists. */
  initialContent: string
  readOnly?: boolean
  wrap?: boolean
}

/**
 * Replace the document with the smallest single change between the current
 * text and `target` (both normalized to `\n`). CodeMirror stores `\n`-joined
 * lines internally, so offsets line up 1:1 with `doc.sliceString(..., '\n')`.
 */
function applyExternalReload(
  view: EditorView,
  target: string,
  applyingRef: { current: boolean },
): void {
  const doc = view.state.doc
  const current = doc.sliceString(0, doc.length, '\n')
  if (current === target) return
  let start = 0
  const minLength = Math.min(current.length, target.length)
  while (
    start < minLength &&
    current.charCodeAt(start) === target.charCodeAt(start)
  ) {
    start += 1
  }
  let currentEnd = current.length
  let targetEnd = target.length
  while (
    currentEnd > start &&
    targetEnd > start &&
    current.charCodeAt(currentEnd - 1) === target.charCodeAt(targetEnd - 1)
  ) {
    currentEnd -= 1
    targetEnd -= 1
  }
  const insert = target.slice(start, targetEnd)
  const scroller = view.scrollDOM
  const scrollTop = scroller.scrollTop
  const scrollLeft = scroller.scrollLeft
  applyingRef.current = true
  try {
    view.dispatch({
      changes: { from: start, to: currentEnd, insert },
      annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
    })
  } finally {
    applyingRef.current = false
  }
  if (scroller.scrollTop !== scrollTop) scroller.scrollTop = scrollTop
  if (scroller.scrollLeft !== scrollLeft) scroller.scrollLeft = scrollLeft
}

/**
 * Select a 1-based line or inclusive line range and center it in the viewport.
 * Only the selection changes; the document and dirty state are untouched.
 */
export function revealRangeInView(
  view: EditorView,
  startLine: number,
  endLine?: number,
): void {
  const doc = view.state.doc
  const clampLine = (value: number): number => {
    if (!Number.isFinite(value)) return 1
    return Math.max(1, Math.min(doc.lines, Math.trunc(value)))
  }
  const first = clampLine(startLine)
  const last = endLine === undefined ? first : Math.max(first, clampLine(endLine))
  const fromLine = doc.line(first)
  const fromPos = fromLine.from
  const toPos = last > first ? doc.line(last).to : fromLine.to
  view.dispatch({
    selection: { anchor: fromPos, head: toPos },
    effects: EditorView.scrollIntoView(fromPos, { y: 'center' }),
  })
  view.focus()
}

/**
 * Shared CodeMirror 6 surface. The component is intentionally mounted with a
 * `key` that includes the tab mode so switching Read/Edit creates a clean state.
 * Keystrokes are written into TabService's non-reactive draft map; only dirty
 * flips notify React subscribers.
 */
export function CodeEditor({ ctx, tab, initialContent, readOnly = false, wrap = false }: CodeEditorProps) {
  const paneId = usePaneId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const wrapCompartmentRef = useRef<Compartment | null>(null)
  const annotationCompartmentRef = useRef<Compartment | null>(null)
  const wrapRef = useRef(wrap)
  wrapRef.current = wrap
  const tabRef = useRef(tab)
  tabRef.current = tab
  /**
   * CodeMirror drops the original line breaks, so text read back from it is
   * joined with the file's own ending. The baseline uses the same ending, which
   * keeps an untouched file with mixed endings from looking edited.
   */
  const lineEndingRef = useRef<LineEnding>('\n')
  const baselineRef = useRef<string>('')
  const applyingExternalRef = useRef(false)
  /** Survives StrictMode's mount/unmount/mount so a pending reveal is not lost. */
  const appliedRevealRef = useRef<PendingReveal | null>(null)
  const [languageReady, setLanguageReady] = useState(false)
  const [mountError, setMountError] = useState<string | null>(null)

  // Subtle annotated-line tint: only reconfigured when this file's ranges change.
  const annotations = useAnnotations()
  const fileAnnotationRanges = useMemo<readonly AnnotationLineRange[]>(() => {
    if (annotations.root !== tab.root) return []
    const relativePath = normalizeRefPath(tab.relativePath)
    return annotations.items
      .filter((item) => item.relativePath === relativePath)
      .map((item) => ({ startLine: item.startLine, endLine: item.endLine }))
  }, [annotations.root, annotations.items, tab.root, tab.relativePath])
  const annotationKey = fileAnnotationRanges
    .map((range) => `${range.startLine}-${range.endLine}`)
    .join(',')
  const annotationRangesRef = useRef(fileAnnotationRanges)
  annotationRangesRef.current = fileAnnotationRanges

  // Mount once per tab/mode (parent supplies a key); capture initial props.
  useEffect(() => {
    let cancelled = false
    let view: EditorView | null = null
    const root = tab.root
    const tabId = tab.id
    setMountError(null)

    const mount = (language: Extension) => {
      if (cancelled || !containerRef.current) return
      const latestTab = ctx.tabs.getTab(tabId, root) ?? tabRef.current
      const latestContent = latestTab.content ?? initialContent
      const seed = ctx.tabs.getDraft(tabId, root) ?? latestContent
      lineEndingRef.current =
        detectLineEnding(latestContent) ?? detectLineEnding(seed) ?? '\n'
      baselineRef.current = withLineEnding(latestContent, lineEndingRef.current)
      const wrapCompartment = new Compartment()
      wrapCompartmentRef.current = wrapCompartment
      const annotationCompartment = new Compartment()
      annotationCompartmentRef.current = annotationCompartment
      const initialAnnotationRanges = ctx.annotations
        .getForFile(root, tab.relativePath)
        .map((item) => ({ startLine: item.startLine, endLine: item.endLine }))
      const extensions: Extension[] = [
        basicSetup,
        ...farledgeEditorExtensions,
        language,
        wrapCompartment.of(wrapRef.current ? EditorView.lineWrapping : []),
        annotationCompartment.of(annotationLineHighlight(initialAnnotationRanges)),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return
          if (applyingExternalRef.current) return
          if (update.transactions.some((tr) => tr.annotation(Transaction.remote))) return
          const { doc } = update.state
          const text = doc.sliceString(0, doc.length, lineEndingRef.current)
          ctx.tabs.setDraft(tabId, text, root, paneId)
          const dirty = text !== baselineRef.current
          ctx.tabs.setDirty(tabId, dirty, root)
        }),
      ]
      if (readOnly) {
        extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false))
      } else {
        extensions.push(keymap.of([indentWithTab]))
      }
      view = new EditorView({
        state: EditorState.create({ doc: seed, extensions }),
        parent: containerRef.current,
      })
      viewRef.current = view
      ctx.tabs.setSelectionProvider(
        tabId,
        () => {
          const current = viewRef.current
          return current ? selectionFromView(current) : null
        },
        root,
        paneId,
      )
      ctx.tabs.setRevealHandler(
        tabId,
        (startLine, endLine) => {
          const current = viewRef.current
          if (current) revealRangeInView(current, startLine, endLine)
        },
        root,
        paneId,
      )
      const pendingReveal = ctx.tabs.consumePendingReveal(tabId, root, paneId)
      if (pendingReveal) appliedRevealRef.current = pendingReveal
      if (appliedRevealRef.current) {
        revealRangeInView(view, appliedRevealRef.current.startLine, appliedRevealRef.current.endLine)
      }
      setLanguageReady(true)
    }

    void loadLanguageExtension(tab.extension, tab.name)
      .catch((error) => {
        console.warn('[farledge] language support failed to load', error)
        return [] as Extension
      })
      .then(mount)
      .catch((error) => {
        console.error('[farledge] editor failed to mount', error)
        if (cancelled) return
        setMountError(error instanceof Error ? error.message : String(error))
      })

    return () => {
      cancelled = true
      view?.destroy()
      viewRef.current = null
      wrapCompartmentRef.current = null
      annotationCompartmentRef.current = null
      ctx.tabs.setSelectionProvider(tabId, null, root, paneId)
      ctx.tabs.setRevealHandler(tabId, null, root, paneId)
    }
    // The editor is created once per mount; tab.id/mode changes are keyed by the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.root, readOnly, paneId])

  // Mirror live edits made to the same file in another split pane.
  useEffect(() => {
    return ctx.tabs.onDraftChange((payload) => {
      if (payload.root !== tab.root || payload.tabId !== tab.id) return
      if (paneId && payload.sourcePaneId === paneId) return
      const view = viewRef.current
      if (!view) return
      applyExternalReload(view, withLineEnding(payload.text, '\n'), applyingExternalRef)
    })
  }, [ctx, tab.root, tab.id, paneId])

  // Reconfigure word wrap in place so drafts, selection and undo history survive.
  useEffect(() => {
    const view = viewRef.current
    const wrapCompartment = wrapCompartmentRef.current
    if (!view || !wrapCompartment) return
    view.dispatch({
      effects: wrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []),
    })
  }, [wrap])

  // Reconfigure annotated-line decorations only when this file's ranges change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    const view = viewRef.current
    const compartment = annotationCompartmentRef.current
    if (!view || !compartment) return
    view.dispatch({
      effects: compartment.reconfigure(annotationLineHighlight(annotationRangesRef.current)),
    })
  }, [annotationKey])

  // Sync disk changes (save, external reload, Keep Mine) without remounting.
  useEffect(() => {
    if (tab.content === undefined) return
    // Content without line breaks says nothing about the ending; keep the known one.
    lineEndingRef.current = detectLineEnding(tab.content) ?? lineEndingRef.current
    baselineRef.current = withLineEnding(tab.content, lineEndingRef.current)
    const view = viewRef.current
    if (!view) return

    if (tab.dirty) {
      // Never discard the user's unsaved edits; only re-evaluate dirty against
      // the new baseline (e.g. after Keep Mine rebases onto disk content).
      const { doc } = view.state
      const text = doc.sliceString(0, doc.length, lineEndingRef.current)
      const dirty = text !== baselineRef.current
      if (dirty && ctx.tabs.getDraft(tab.id, tab.root) !== text) {
        ctx.tabs.setDraft(tab.id, text, tab.root, paneId)
      }
      ctx.tabs.setDirty(tab.id, dirty, tab.root)
      return
    }

    applyExternalReload(
      view,
      withLineEnding(tab.content, '\n'),
      applyingExternalRef,
    )
    ctx.tabs.setDirty(tab.id, false, tab.root)
  }, [tab.content, tab.externalRevision, tab.dirty, tab.id, tab.root, ctx, paneId])

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full overflow-hidden" />
      {!languageReady && !mountError && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-faint">
          Loading editor…
        </div>
      )}
      {mountError && (
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-danger">
          Could not open the editor: {mountError}
        </div>
      )}
    </div>
  )
}
