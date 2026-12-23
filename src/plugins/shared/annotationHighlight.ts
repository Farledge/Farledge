import { StateField, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'

export interface AnnotationLineRange {
  startLine: number
  endLine: number
}

/**
 * Build line decorations for annotated ranges, clamping every line to the
 * current document so stale annotations on shortened files never throw.
 */
export function buildAnnotationDecorations(
  doc: Text,
  ranges: readonly AnnotationLineRange[],
): DecorationSet {
  if (ranges.length === 0) return Decoration.none
  const lines = new Set<number>()
  for (const range of ranges) {
    if (!Number.isFinite(range.startLine) || !Number.isFinite(range.endLine)) continue
    const start = Math.max(1, Math.min(doc.lines, Math.trunc(range.startLine)))
    const end = Math.max(1, Math.min(doc.lines, Math.trunc(range.endLine)))
    const from = Math.min(start, end)
    const to = Math.max(start, end)
    for (let line = from; line <= to; line += 1) lines.add(line)
  }
  if (lines.size === 0) return Decoration.none
  const sorted = [...lines].sort((a, b) => a - b)
  return Decoration.set(
    sorted.map((line) =>
      Decoration.line({ class: 'cm-farledge-annotated-line' }).range(doc.line(line).from),
    ),
    true,
  )
}

/**
 * Purely decorative annotation-line tint. The compartment is reconfigured only
 * when the active file's annotation ranges change; doc edits rebuild the field
 * internally without touching React state or emitting snapshots.
 */
export function annotationLineHighlight(ranges: readonly AnnotationLineRange[]): Extension {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildAnnotationDecorations(state.doc, ranges)
    },
    update(decorations, transaction) {
      if (!transaction.docChanged) return decorations
      return buildAnnotationDecorations(transaction.state.doc, ranges)
    },
    provide: (field) => EditorView.decorations.from(field),
  })
}
