import { useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import { basicSetup } from 'codemirror'
import { indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import type { Tab } from '../../core/services/tabs'
import { farledgeEditorExtensions } from './editorTheme'
import { loadLanguageExtension } from './languages'
import { detectLineEnding, withLineEnding, type LineEnding } from './lineEndings'

export interface CodeEditorProps {
  ctx: Context
  tab: Tab
  /** Text loaded from disk to seed the document when no draft exists. */
  initialContent: string
  readOnly?: boolean
  wrap?: boolean
}

/**
 * Shared CodeMirror 6 surface. The component is intentionally mounted with a
 * `key` that includes the tab mode so switching Read/Edit creates a clean state.
 * Keystrokes are written into TabService's non-reactive draft map; only dirty
 * flips notify React subscribers.
 */
export function CodeEditor({ ctx, tab, initialContent, readOnly = false, wrap = false }: CodeEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const wrapCompartmentRef = useRef<Compartment | null>(null)
  const wrapRef = useRef(wrap)
  wrapRef.current = wrap
  /**
   * CodeMirror drops the original line breaks, so text read back from it is
   * joined with the file's own ending. The baseline uses the same ending, which
   * keeps an untouched file with mixed endings from looking edited.
   */
  const lineEndingRef = useRef<LineEnding>('\n')
  const baselineRef = useRef<string>('')
  const [languageReady, setLanguageReady] = useState(false)

  // Mount once per tab/mode (parent supplies a key); capture initial props.
  useEffect(() => {
    let cancelled = false
    let view: EditorView | null = null
    const startText = ctx.tabs.getDraft(tab.id) ?? initialContent
    const baseline = tab.content ?? initialContent
    lineEndingRef.current = detectLineEnding(baseline) ?? detectLineEnding(startText) ?? '\n'
    baselineRef.current = withLineEnding(baseline, lineEndingRef.current)

    const mount = (language: Extension) => {
      if (cancelled || !containerRef.current) return
      const wrapCompartment = new Compartment()
      wrapCompartmentRef.current = wrapCompartment
      const extensions: Extension[] = [
        basicSetup,
        ...farledgeEditorExtensions,
        language,
        wrapCompartment.of(wrapRef.current ? EditorView.lineWrapping : []),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return
          const { doc } = update.state
          const text = doc.sliceString(0, doc.length, lineEndingRef.current)
          ctx.tabs.setDraft(tab.id, text)
          const dirty = text !== baselineRef.current
          ctx.tabs.setDirty(tab.id, dirty)
        }),
      ]
      if (readOnly) {
        extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false))
      } else {
        extensions.push(keymap.of([indentWithTab]))
      }
      view = new EditorView({
        state: EditorState.create({ doc: startText, extensions }),
        parent: containerRef.current,
      })
      viewRef.current = view
      setLanguageReady(true)
    }

    void loadLanguageExtension(tab.extension, tab.name)
      .catch((error) => {
        console.warn('[farledge] language support failed to load', error)
        return [] as Extension
      })
      .then(mount)

    return () => {
      cancelled = true
      view?.destroy()
      viewRef.current = null
      wrapCompartmentRef.current = null
    }
    // The editor is created once per mount; tab.id/mode changes are keyed by the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, readOnly])

  // Reconfigure word wrap in place so drafts, selection and undo history survive.
  useEffect(() => {
    const view = viewRef.current
    const wrapCompartment = wrapCompartmentRef.current
    if (!view || !wrapCompartment) return
    view.dispatch({
      effects: wrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []),
    })
  }, [wrap])

  // When a save updates the baseline, re-evaluate dirty against the live document.
  useEffect(() => {
    if (tab.content === undefined) return
    // Content without line breaks says nothing about the ending; keep the known one.
    lineEndingRef.current = detectLineEnding(tab.content) ?? lineEndingRef.current
    baselineRef.current = withLineEnding(tab.content, lineEndingRef.current)
    const view = viewRef.current
    if (!view) return
    const { doc } = view.state
    const text = doc.sliceString(0, doc.length, lineEndingRef.current)
    const dirty = text !== baselineRef.current
    if (dirty) ctx.tabs.setDraft(tab.id, text)
    ctx.tabs.setDirty(tab.id, dirty)
  }, [tab.content, tab.id, ctx])

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full overflow-hidden" />
      {!languageReady && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-faint">
          Loading editor…
        </div>
      )}
    </div>
  )
}
