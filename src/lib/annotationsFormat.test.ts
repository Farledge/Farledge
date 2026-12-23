import { describe, expect, it } from 'vitest'
import {
  annotationSideLabel,
  formatAnnotationsJson,
  formatAnnotationsMarkdown,
  trimExcerpt,
} from './annotationsFormat'
import type { ReviewAnnotation } from '../core/services/annotations'

function makeAnnotation(overrides: Partial<ReviewAnnotation> = {}): ReviewAnnotation {
  return {
    id: 'ann-1',
    root: '/project',
    relativePath: 'src/app.ts',
    path: '/project/src/app.ts',
    startLine: 10,
    endLine: 12,
    side: 'file',
    comment: 'Please simplify this.',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('annotationSideLabel', () => {
  it('maps known sides to lowercase labels', () => {
    expect(annotationSideLabel('diff-original')).toBe('original')
    expect(annotationSideLabel('diff-modified')).toBe('modified')
    expect(annotationSideLabel('markdown')).toBe('markdown')
  })

  it('returns null for plain files', () => {
    expect(annotationSideLabel('file')).toBeNull()
  })
})

describe('trimExcerpt', () => {
  it('normalizes CRLF and CR line endings', () => {
    expect(trimExcerpt('line1\r\nline2\rline3')).toBe('line1\nline2\nline3')
  })

  it('strips trailing whitespace while preserving indentation', () => {
    expect(trimExcerpt('  indented   \n\tsecond\t\t')).toBe('  indented\n\tsecond')
  })

  it('trims leading and trailing blank lines only', () => {
    expect(trimExcerpt('\n\nfirst\n\nmiddle\n\nlast\n\n')).toBe('first\n\nmiddle\n\nlast')
  })

  it('truncates at maxLines with an ellipsis', () => {
    expect(trimExcerpt('a\nb\nc\nd', 3, 1000)).toBe('a\nb\nc\n…')
    expect(trimExcerpt('a\nb\nc', 5, 1000)).toBe('a\nb\nc')
  })

  it('truncates at maxChars with an ellipsis', () => {
    expect(trimExcerpt('abcdefghij', 12, 5)).toBe('abcde\n…')
    expect(trimExcerpt('abc   defghij', 12, 6)).toBe('abc\n…')
  })

  it('returns empty string for empty or whitespace-only blank input', () => {
    expect(trimExcerpt('')).toBe('')
    expect(trimExcerpt(' \n\n\t\n')).toBe('')
    expect(trimExcerpt('\n\n')).toBe('')
  })
})

describe('formatAnnotationsMarkdown', () => {
  it('handles an empty annotation list', () => {
    expect(formatAnnotationsMarkdown('Farledge', [])).toBe(
      '# Review Feedback (Farledge) — Farledge\n\nNo review comments.\n',
    )
  })

  it('formats a single annotation with a single-line reference and no side suffix', () => {
    const markdown = formatAnnotationsMarkdown('Farledge', [
      makeAnnotation({
        relativePath: 'src\\app.ts',
        startLine: 7,
        endLine: 7,
        extension: 'ts',
        name: 'app.ts',
        excerpt: 'const x = 1',
        comment: '  Rename this.  ',
      }),
    ])
    expect(markdown).toBe(
      [
        '# Review Feedback (Farledge) — Farledge',
        '',
        'Please address the following 1 review comment(s):',
        '',
        '## 1. @src/app.ts:L7',
        '',
        '> ```ts',
        '> const x = 1',
        '> ```',
        '',
        'Rename this.',
        '',
      ].join('\n'),
    )
  })

  it('formats multiple annotations with multi-line refs and side suffixes', () => {
    const markdown = formatAnnotationsMarkdown('Demo', [
      makeAnnotation({
        id: 'ann-1',
        relativePath: 'a.ts',
        startLine: 1,
        endLine: 3,
        side: 'diff-original',
        comment: 'Original concern',
      }),
      makeAnnotation({
        id: 'ann-2',
        relativePath: 'a.ts',
        startLine: 4,
        endLine: 6,
        side: 'diff-modified',
        comment: 'Modified concern',
      }),
      makeAnnotation({
        id: 'ann-3',
        relativePath: 'notes.md',
        startLine: 2,
        endLine: 2,
        side: 'markdown',
        comment: 'Markdown concern',
      }),
    ])
    expect(markdown).toContain('## 1. @a.ts:L1-L3 (original)')
    expect(markdown).toContain('## 2. @a.ts:L4-L6 (modified)')
    expect(markdown).toContain('## 3. @notes.md:L2 (markdown)')
    expect(markdown).toContain('Please address the following 3 review comment(s):')
  })

  it('escapes excerpt blockquotes when the text contains triple backticks', () => {
    const markdown = formatAnnotationsMarkdown('Demo', [
      makeAnnotation({
        relativePath: 'src/README.md',
        name: 'README.md',
        extension: 'md',
        startLine: 1,
        endLine: 2,
        excerpt: '```\ncode\n```',
        comment: 'Fix fence',
      }),
    ])
    expect(markdown).toContain(
      ['> ````markdown', '> ```', '> code', '> ```', '> ````'].join('\n'),
    )
  })

  it('omits the excerpt block when there is no excerpt', () => {
    const markdown = formatAnnotationsMarkdown('Demo', [
      makeAnnotation({ excerpt: undefined, comment: 'Just a comment' }),
    ])
    expect(markdown).not.toContain('> ')
    expect(markdown).toContain('\nJust a comment\n')
  })

  it('uses the basename and extension fallback for language detection', () => {
    const markdown = formatAnnotationsMarkdown('Demo', [
      makeAnnotation({
        name: undefined,
        extension: 'ts',
        relativePath: 'src/lib/util.ts',
        excerpt: 'export {}',
        comment: 'Check export',
      }),
    ])
    expect(markdown).toContain('> ```ts')
  })
})

describe('formatAnnotationsJson', () => {
  it('produces valid pretty-printed JSON with project metadata and annotations', () => {
    const annotations = [makeAnnotation(), makeAnnotation({ id: 'ann-2', comment: 'Second' })]
    const raw = formatAnnotationsJson('Farledge', '/project', annotations)
    const parsed = JSON.parse(raw)
    expect(parsed).toEqual({
      project: 'Farledge',
      root: '/project',
      count: 2,
      annotations,
    })
    expect(raw).toContain('\n  "project": "Farledge",')
  })

  it('handles an empty annotation list', () => {
    const parsed = JSON.parse(formatAnnotationsJson('Demo', '/demo', []))
    expect(parsed).toEqual({
      project: 'Demo',
      root: '/demo',
      count: 0,
      annotations: [],
    })
  })
})
