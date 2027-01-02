import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { alignLines } from '../../lib/alignLines'
import { MarkdownContent } from '../viewer-markdown/MarkdownContent'
import { markChanges } from './markChanges'

vi.mock('../viewer-markdown/MermaidBlock', () => ({
  MermaidBlock: ({ code }: { code: string }) => createElement('figure', null, code),
}))

/** Renders the new version the way the reading view does. */
function render(before: string, after: string): string {
  const changes = alignLines(before.split('\n'), after.split('\n')).map((hunk, index) => ({
    from: hunk.fromB + 1,
    to: hunk.toB + 1,
    index,
  }))
  return renderToStaticMarkup(
    createElement(MarkdownContent, { body: after, rehypePlugins: [markChanges(changes)] }),
  )
}

describe('marking rendered Markdown', () => {
  it('marks only the changed paragraph, list item and table row', () => {
    const before = '# Title\n\nold\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |'
    const after = before.replace('old', 'new').replace('two', '2').replace('| 3 | 4 |', '| 3 | 5 |')
    const html = render(before, after)
    expect(html).toContain('<p class="compare-changed" data-change="0">new</p>')
    expect(html).toContain('<li class="compare-changed" data-change="1">2</li>')
    expect(html).toContain('<tr class="compare-changed" data-change="2"><td>3</td>')
    expect(html.match(/data-change/g)).toHaveLength(3)
  })

  it('keeps marks on formulas and diagrams', () => {
    const text = (value: string) =>
      `$$\n${value}\n$$\n\ntext\n\n\`\`\`mermaid\ngraph ${value}\n\`\`\``
    const html = render(text('x'), text('y'))
    expect(html).toContain('<div class="compare-changed" data-change="0"><span class="katex')
    expect(html).toContain('<div class="compare-changed" data-change="1"><figure>graph y')
  })
})
