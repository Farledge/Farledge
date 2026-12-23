import { describe, expect, it } from 'vitest'
import { EditorState, Text } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { annotationLineHighlight, buildAnnotationDecorations } from './annotationHighlight'

function decoratedLines(doc: Text, ranges: Parameters<typeof buildAnnotationDecorations>[1]) {
  const decorations = buildAnnotationDecorations(doc, ranges)
  const lines: Array<{ from: number; className: unknown; lineNumber: number }> = []
  decorations.between(0, doc.length, (from, _to, value) => {
    lines.push({
      from,
      className: value.spec.class,
      lineNumber: doc.lineAt(from).number,
    })
  })
  return { decorations, lines }
}

describe('buildAnnotationDecorations', () => {
  const doc = Text.of(['first', 'second', 'third', 'fourth'])

  it('returns Decoration.none for empty ranges', () => {
    expect(buildAnnotationDecorations(doc, [])).toBe(Decoration.none)
  })

  it('builds decorations for a single line range', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 2, endLine: 2 }])
    expect(lines).toEqual([
      { from: doc.line(2).from, className: 'cm-farledge-annotated-line', lineNumber: 2 },
    ])
  })

  it('builds decorations for a multi-line range', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 2, endLine: 4 }])
    expect(lines.map((line) => line.lineNumber)).toEqual([2, 3, 4])
    expect(lines.map((line) => line.from)).toEqual([
      doc.line(2).from,
      doc.line(3).from,
      doc.line(4).from,
    ])
  })

  it('deduplicates and sorts overlapping and duplicate ranges', () => {
    const { lines } = decoratedLines(doc, [
      { startLine: 3, endLine: 4 },
      { startLine: 1, endLine: 2 },
      { startLine: 2, endLine: 3 },
      { startLine: 2, endLine: 2 },
      { startLine: 1, endLine: 4 },
    ])
    expect(lines.map((line) => line.lineNumber)).toEqual([1, 2, 3, 4])
  })

  it('normalizes reversed ranges where startLine > endLine', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 4, endLine: 2 }])
    expect(lines.map((line) => line.lineNumber)).toEqual([2, 3, 4])
  })

  it('clamps stale lines beyond doc.lines without throwing', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 3, endLine: 99 }])
    expect(lines.map((line) => line.lineNumber)).toEqual([3, 4])
    const onlyStale = decoratedLines(doc, [{ startLine: 10, endLine: 20 }])
    expect(onlyStale.lines.map((line) => line.lineNumber)).toEqual([4])
  })

  it('ignores NaN and Infinity ranges', () => {
    expect(
      buildAnnotationDecorations(doc, [
        { startLine: Number.NaN, endLine: 2 },
        { startLine: 1, endLine: Number.POSITIVE_INFINITY },
        { startLine: Number.NEGATIVE_INFINITY, endLine: Number.NaN },
      ]),
    ).toBe(Decoration.none)

    const { lines } = decoratedLines(doc, [
      { startLine: 1, endLine: 2 },
      { startLine: Number.NaN, endLine: 4 },
    ])
    expect(lines.map((line) => line.lineNumber)).toEqual([1, 2])
  })

  it('clamps lines below 1 to line 1', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 0, endLine: -5 }])
    expect(lines.map((line) => line.lineNumber)).toEqual([1])
    const mixed = decoratedLines(doc, [{ startLine: -1, endLine: 2 }])
    expect(mixed.lines.map((line) => line.lineNumber)).toEqual([1, 2])
  })

  it('truncates fractional line numbers', () => {
    const { lines } = decoratedLines(doc, [{ startLine: 1.9, endLine: 2.9 }])
    expect(lines.map((line) => line.lineNumber)).toEqual([1, 2])
  })
})

describe('annotationLineHighlight', () => {
  function lineNumbers(state: ReturnType<typeof EditorState.create>): number[] {
    const sets = state.facet(EditorView.decorations)
    const result: number[] = []
    for (const set of sets) {
      if (typeof set === 'function') continue
      set.between(0, state.doc.length, (from) => {
        result.push(state.doc.lineAt(from).number)
      })
    }
    return result
  }

  it('builds decorations from initial doc and rebuilds when the doc changes', () => {
    const state = EditorState.create({
      doc: Text.of(['one', 'two', 'three']),
      extensions: [annotationLineHighlight([{ startLine: 2, endLine: 2 }])],
    })
    expect(lineNumbers(state)).toEqual([2])

    const edited = state.update({
      changes: { from: 0, insert: 'zero\n' },
    }).state
    expect(lineNumbers(edited)).toEqual([2])

    const truncated = edited.update({
      changes: { from: 0, to: edited.doc.length, insert: 'only' },
    }).state
    expect(lineNumbers(truncated)).toEqual([1])
  })
})
