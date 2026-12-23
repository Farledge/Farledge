import type { EditorView } from '@codemirror/view'
import type { TabSelection } from '../../core/services/tabs'

/**
 * Derive a 1-based selection snapshot from a CodeMirror view. Shared by the
 * regular editor and the diff viewers so all path references agree.
 */
export function selectionFromView(view: EditorView): TabSelection {
  const range = view.state.selection.main
  const doc = view.state.doc
  const startLine = doc.lineAt(range.from).number
  let endLine = doc.lineAt(range.to).number
  if (range.to > range.from && doc.lineAt(range.to).from === range.to) {
    // Selecting whole lines ending at column 0 must not include the next line.
    endLine = doc.lineAt(range.to - 1).number
  }
  const column = range.head - doc.lineAt(range.head).from + 1
  return {
    startLine,
    endLine,
    column,
    hasSelection: !range.empty,
    getText: () => doc.sliceString(range.from, range.to),
  }
}
