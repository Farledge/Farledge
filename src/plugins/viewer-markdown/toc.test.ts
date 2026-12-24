import { describe, expect, it } from 'vitest'
import {
  createHeadingSlugger,
  extractToc,
  findActiveHeadingId,
  getMinHeadingLevel,
  hastNodeText,
  rehypeHeadingIds,
  slugifyHeading,
  splitYamlFrontmatter,
  stripInlineMarkdown,
} from './toc'

describe('slugifyHeading', () => {
  it('lowercases, strips punctuation, and collapses whitespace', () => {
    expect(slugifyHeading('Hello, World!')).toBe('hello-world')
    expect(slugifyHeading('  API   Reference / v2  ')).toBe('api-reference-v2')
  })

  it('preserves CJK and Unicode letters', () => {
    expect(slugifyHeading('快速开始 Guide')).toBe('快速开始-guide')
    expect(slugifyHeading('架构设计：第一部分')).toBe('架构设计第一部分')
  })

  it('falls back to section for symbol-only titles', () => {
    expect(slugifyHeading('!!!')).toBe('section')
    expect(slugifyHeading('   ')).toBe('section')
  })
})

describe('createHeadingSlugger', () => {
  it('deduplicates repeated headings without colliding with explicit suffixes', () => {
    const slug = createHeadingSlugger()
    expect(slug('Overview')).toBe('overview')
    expect(slug('Overview')).toBe('overview-1')
    expect(slug('Overview 1')).toBe('overview-1-1')
    expect(slug('Overview')).toBe('overview-2')
  })
})

describe('stripInlineMarkdown', () => {
  it('strips inline code, links, images, emphasis, and math delimiters', () => {
    expect(stripInlineMarkdown('Using `foo_bar` in **production**')).toBe(
      'Using foo_bar in production',
    )
    expect(stripInlineMarkdown('See [docs](https://example.com) and ![logo](a.png)')).toBe(
      'See docs and logo',
    )
    expect(stripInlineMarkdown('Formula $E = mc^2$ and ~~old~~')).toBe(
      'Formula E = mc^2 and old',
    )
    expect(stripInlineMarkdown('Call _helper_ on snake_case_var')).toBe(
      'Call helper on snake_case_var',
    )
  })
})

describe('extractToc', () => {
  it('extracts ATX and setext headings with line numbers and unique ids', () => {
    const md = [
      'Title',
      '=====',
      '',
      'Subtitle',
      '--------',
      '',
      '## Usage ###',
      '### Usage',
      '```md',
      '# Not a heading',
      '```',
      '~~~',
      '## Also ignored',
      '~~~',
      '#### Done!',
    ].join('\n')

    expect(extractToc(md)).toEqual([
      { id: 'title', level: 1, text: 'Title', line: 1 },
      { id: 'subtitle', level: 2, text: 'Subtitle', line: 4 },
      { id: 'usage', level: 2, text: 'Usage', line: 7 },
      { id: 'usage-1', level: 3, text: 'Usage', line: 8 },
      { id: 'done', level: 4, text: 'Done!', line: 15 },
    ])
  })

  it('skips YAML frontmatter at top of file', () => {
    const md = [
      '---',
      'title: Hello',
      '---',
      '',
      '# Real Heading',
    ].join('\n')

    expect(extractToc(md)).toEqual([
      { id: 'real-heading', level: 1, text: 'Real Heading', line: 5 },
    ])
  })

  it('does not treat horizontal rules as setext headings', () => {
    const md = ['---', '', 'Some paragraph', '', '***'].join('\n')
    expect(extractToc(md)).toEqual([])
  })

  it('ignores 4-space and tab indented code blocks', () => {
    const md = [
      '# Top',
      '',
      '    # Not a heading',
      '\t## Also not a heading',
      '',
      '## Real Subheading',
    ].join('\n')
    expect(extractToc(md)).toEqual([
      { id: 'top', level: 1, text: 'Top', line: 1 },
      { id: 'real-subheading', level: 2, text: 'Real Subheading', line: 6 },
    ])
  })
})

describe('splitYamlFrontmatter', () => {
  it('extracts valid YAML frontmatter and preserves body line offset', () => {
    const md = ['---', 'title: Hello', 'tags:', '  - a', '---', '', '# Body'].join('\n')
    expect(splitYamlFrontmatter(md)).toEqual({
      frontmatter: 'title: Hello\ntags:\n  - a',
      body: '\n# Body',
      bodyStartLine: 6,
    })
  })

  it('does not swallow prose between thematic breaks', () => {
    const md = ['---', '', 'Intro paragraph', '', '---', '', '# Heading'].join('\n')
    expect(splitYamlFrontmatter(md)).toEqual({
      frontmatter: null,
      body: md,
      bodyStartLine: 1,
    })
  })
})

describe('getMinHeadingLevel & findActiveHeadingId', () => {
  it('computes relative min heading level', () => {
    expect(getMinHeadingLevel([])).toBe(1)
    expect(
      getMinHeadingLevel([
        { id: 'a', level: 2, text: 'A', line: 1 },
        { id: 'b', level: 4, text: 'B', line: 3 },
      ]),
    ).toBe(2)
  })

  it('selects the last heading at or above the threshold', () => {
    const positions = [
      { id: 'intro', top: -120 },
      { id: 'setup', top: 40 },
      { id: 'usage', top: 320 },
    ]
    expect(findActiveHeadingId(positions, 80)).toBe('setup')
    expect(findActiveHeadingId(positions, -200)).toBe('intro')
    expect(findActiveHeadingId([], 80)).toBeNull()
  })
})

describe('rehypeHeadingIds', () => {
  it('attaches matching ids to h1-h6 nodes', () => {
    const tree = {
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'h1',
          properties: {} as Record<string, unknown>,
          children: [{ type: 'text', value: 'Intro' }],
        },
        {
          type: 'element',
          tagName: 'h2',
          properties: {} as Record<string, unknown>,
          children: [
            { type: 'text', value: 'Using ' },
            {
              type: 'element',
              tagName: 'code',
              children: [{ type: 'text', value: 'foo_bar' }],
            },
          ],
        },
        {
          type: 'element',
          tagName: 'h2',
          properties: {} as Record<string, unknown>,
          children: [{ type: 'text', value: 'Intro' }],
        },
        {
          type: 'element',
          tagName: 'p',
          properties: {} as Record<string, unknown>,
          children: [{ type: 'text', value: 'Ignore me' }],
        },
      ],
    }

    rehypeHeadingIds()(tree)
    expect(tree.children[0].properties.id).toBe('intro')
    expect(tree.children[1].properties.id).toBe('using-foo_bar')
    expect(tree.children[2].properties.id).toBe('intro-1')
    expect(tree.children[3].properties.id).toBeUndefined()
    expect(hastNodeText(tree.children[1])).toBe('Using foo_bar')
  })

  it('includes img alt text so slugs match stripInlineMarkdown', () => {
    const heading = {
      type: 'element',
      tagName: 'h2',
      properties: {} as Record<string, unknown>,
      children: [
        { type: 'text', value: 'Logo ' },
        { type: 'element', tagName: 'img', properties: { alt: 'Farledge Mark' } },
      ],
    }
    expect(hastNodeText(heading)).toBe('Logo Farledge Mark')
    rehypeHeadingIds()({ type: 'root', children: [heading] })
    expect(heading.properties.id).toBe('logo-farledge-mark')
    expect(stripInlineMarkdown('Logo ![Farledge Mark](mark.png)')).toBe('Logo Farledge Mark')
  })
})
