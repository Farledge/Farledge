import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { MergeView, unifiedMergeView } from '@codemirror/merge'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { LoaderCircle } from 'lucide-react'
import { farledgeEditorExtensions } from './editorTheme'
import { loadLanguageExtension } from './languages'

interface TextDiffProps {
  original: string
  modified: string
  /** Decide the syntax highlighting. */
  extension: string | null
  name: string
  mode: 'split' | 'unified'
  collapse: boolean
  wrap?: boolean
  /** The editor that was focused last, or `null` once it is gone. */
  onActiveEditor?: (view: EditorView | null) => void
  onError: (reason: unknown) => void
}

/** Read-only text comparison. */
export function TextDiff({
  original,
  modified,
  extension,
  name,
  mode,
  collapse,
  wrap = false,
  onActiveEditor,
  onError,
}: TextDiffProps) {
  const [rendering, setRendering] = useState(false)
  const hostRef = useRef<HTMLDivElement | null>(null)
  // New callbacks must not rebuild the editors, which would lose the scroll position.
  const callbacksRef = useRef({ onActiveEditor, onError })
  useEffect(() => {
    callbacksRef.current = { onActiveEditor, onError }
  })

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    let cancelled = false
    let merge: MergeView | null = null
    let view: EditorView | null = null
    setRendering(true)
    host.innerHTML = ''

    const run = async () => {
      let language: Extension = []
      try {
        language = await loadLanguageExtension(extension, name)
      } catch (langError) {
        console.warn('[farledge] diff language support failed to load', langError)
      }
      if (cancelled) return
      host.innerHTML = ''
      const base: Extension[] = [
        basicSetup,
        ...farledgeEditorExtensions,
        language,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        wrap ? EditorView.lineWrapping : [],
        EditorView.updateListener.of((update) => {
          if (update.focusChanged && update.view.hasFocus) {
            callbacksRef.current.onActiveEditor?.(update.view)
          }
        }),
      ]
      const collapseConfig = collapse ? { margin: 3, minSize: 4 } : undefined
      try {
        if (mode === 'split') {
          merge = new MergeView({
            a: { doc: original, extensions: base },
            b: { doc: modified, extensions: base },
            parent: host,
            orientation: 'a-b',
            gutter: true,
            highlightChanges: true,
            collapseUnchanged: collapseConfig,
          })
          callbacksRef.current.onActiveEditor?.(merge.b)
        } else {
          view = new EditorView({
            state: EditorState.create({
              doc: modified,
              extensions: [
                ...base,
                unifiedMergeView({
                  original,
                  mergeControls: false,
                  highlightChanges: true,
                  gutter: true,
                  collapseUnchanged: collapseConfig,
                }),
              ],
            }),
            parent: host,
          })
          callbacksRef.current.onActiveEditor?.(view)
        }
      } catch (renderError) {
        console.error('[farledge] failed to render diff', renderError)
        if (!cancelled) callbacksRef.current.onError(renderError)
      } finally {
        if (!cancelled) setRendering(false)
      }
    }

    void run()

    return () => {
      cancelled = true
      callbacksRef.current.onActiveEditor?.(null)
      merge?.destroy()
      view?.destroy()
      host.innerHTML = ''
    }
  }, [original, modified, extension, name, mode, collapse, wrap])

  return (
    <div className="relative h-full w-full">
      <div
        ref={hostRef}
        className={`diff-editor-host h-full w-full ${
          mode === 'split' ? 'diff-merge-host' : 'diff-unified-host'
        }`}
      />
      {rendering && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-app/60 text-xs text-muted">
          <LoaderCircle size={14} className="mr-2 animate-spin" />
          Rendering diff…
        </div>
      )}
    </div>
  )
}
