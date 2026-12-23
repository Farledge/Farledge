import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { selectionFromView } from './selection'

function viewOf(doc: string, anchor: number, head = anchor): EditorView {
  const state = EditorState.create({
    doc,
    selection: { anchor, head },
  })
  return { state } as unknown as EditorView
}

describe('selectionFromView', () => {
  const doc = 'first line\nsecond line\nthird line'

  it('reports an empty caret with no selection and a 1-based column', () => {
    const selection = selectionFromView(viewOf(doc, 3))
    expect(selection).toMatchObject({
      startLine: 1,
      endLine: 1,
      column: 4,
      hasSelection: false,
    })
    expect(selection.getText()).toBe('')
  })

  it('reports a caret at column 1 of a later line', () => {
    const line2Start = doc.indexOf('second')
    const selection = selectionFromView(viewOf(doc, line2Start))
    expect(selection).toMatchObject({
      startLine: 2,
      endLine: 2,
      column: 1,
      hasSelection: false,
    })
  })

  it('reports an intra-line selection', () => {
    const from = doc.indexOf('second')
    const to = from + 'second'.length
    const selection = selectionFromView(viewOf(doc, from, to))
    expect(selection).toMatchObject({
      startLine: 2,
      endLine: 2,
      column: 7,
      hasSelection: true,
    })
    expect(selection.getText()).toBe('second')
  })

  it('reports a multi-line selection', () => {
    const from = doc.indexOf('line\nsecond')
    const to = doc.indexOf('third') + 'third'.length
    const selection = selectionFromView(viewOf(doc, from, to))
    expect(selection).toMatchObject({
      startLine: 1,
      endLine: 3,
      hasSelection: true,
    })
    expect(selection.getText()).toBe('line\nsecond line\nthird')
  })

  it('does not include the next line when a selection ends at column 0', () => {
    const line2Start = doc.indexOf('second')
    // Select the whole first line including its newline, ending at the next line's start.
    const selection = selectionFromView(viewOf(doc, 0, line2Start))
    expect(selection).toMatchObject({
      startLine: 1,
      endLine: 1,
      hasSelection: true,
    })
    expect(selection.getText()).toBe('first line\n')
  })

  it('handles a multi-line selection ending at column 0 of the following line', () => {
    const line3Start = doc.indexOf('third')
    const selection = selectionFromView(viewOf(doc, 0, line3Start))
    expect(selection).toMatchObject({
      startLine: 1,
      endLine: 2,
    })
    expect(selection.getText()).toBe('first line\nsecond line\n')
  })

  it('computes the column from the selection head even when selecting backwards', () => {
    const from = doc.indexOf('second')
    const to = from + 'sec'.length
    const selection = selectionFromView(viewOf(doc, to, from))
    expect(selection).toMatchObject({
      startLine: 2,
      endLine: 2,
      column: 1,
      hasSelection: true,
    })
    expect(selection.getText()).toBe('sec')
  })
})
