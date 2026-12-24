export interface TocHeading {
  id: string
  level: number
  text: string
  /** 1-based line number in the source Markdown. */
  line: number
}

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/** Normalize heading text into a URL-safe slug while keeping Unicode letters/numbers (incl. CJK). */
export function slugifyHeading(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return slug || 'section'
}

/** Create a stateful slug generator that deduplicates repeated headings GitHub-style (`foo`, `foo-1`, ...). */
export function createHeadingSlugger(): (text: string) => string {
  const used = new Map<string, number>()
  return (text: string) => {
    const base = slugifyHeading(text)
    let count = used.get(base)
    if (count === undefined) {
      used.set(base, 1)
      return base
    }
    let candidate = `${base}-${count}`
    while (used.has(candidate)) {
      count += 1
      candidate = `${base}-${count}`
    }
    used.set(base, count + 1)
    used.set(candidate, 1)
    return candidate
  }
}

/** Strip common inline Markdown syntax so outline labels and heading slugs stay clean. */
export function stripInlineMarkdown(raw: string): string {
  let out = raw.trim()
  // Images: keep alt text
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  // Inline links: keep label
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Reference-style links: [label][id] or [label][]
  out = out.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
  // Inline code spans: keep content
  out = out.replace(/(`+)([^`]+?)\1/g, '$2')
  // Inline math: keep expression without delimiters
  out = out.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)(?<!\\)\$/g, '$1')
  // Inline HTML tags
  out = out.replace(/<\/?[a-zA-Z][^>]*>/g, '')
  // Strong / emphasis / strikethrough (preserve intra-word underscores like foo_bar)
  out = out.replace(/(\*{1,3}|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
  out = out.replace(/(?<![\p{L}\p{N}_])(__?)(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_])/gu, '$2')
  // Basic backslash escapes
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!~|$])/g, '$1')
  return out.replace(/\s+/g, ' ').trim()
}

function stripAtxClosingHashes(text: string): string {
  return text.replace(/[ \t]+#+[ \t]*$/, '').trim()
}

export interface FrontmatterSplit {
  frontmatter: string | null
  body: string
  /** 1-based line number in the original source where `body` starts. */
  bodyStartLine: number
}

/**
 * Split a leading YAML frontmatter block (`--- ... ---`) from Markdown.
 * Only matches when the block looks like YAML metadata (contains at least one
 * `key:` entry and no empty-document accidental match across thematic breaks).
 */
export function splitYamlFrontmatter(markdown: string): FrontmatterSplit {
  if (!markdown) return { frontmatter: null, body: '', bodyStartLine: 1 }
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== '---') {
    return { frontmatter: null, body: normalized, bodyStartLine: 1 }
  }

  let end = -1
  let hasYamlKey = false
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '---' || trimmed === '...') {
      end = i
      break
    }
    if (trimmed.length === 0) {
      // Blank lines inside a candidate header are rare and risk swallowing body prose
      // between two thematic breaks.
      return { frontmatter: null, body: normalized, bodyStartLine: 1 }
    }
    if (/^[A-Za-z0-9_.-]+[ \t]*:/.test(trimmed)) {
      hasYamlKey = true
    } else if (!/^(?:#|- |\s)/.test(lines[i])) {
      return { frontmatter: null, body: normalized, bodyStartLine: 1 }
    }
  }

  if (end <= 1 || !hasYamlKey) {
    return { frontmatter: null, body: normalized, bodyStartLine: 1 }
  }

  return {
    frontmatter: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
    bodyStartLine: end + 2,
  }
}

/** Extract heading entries from raw Markdown, ignoring fenced/indented code blocks and YAML frontmatter. */
export function extractToc(markdown: string): TocHeading[] {
  if (!markdown) return []
  const { body, bodyStartLine } = splitYamlFrontmatter(markdown)
  const lines = body.split('\n')
  const slugger = createHeadingSlugger()
  const headings: TocHeading[] = []

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const lineNumber = bodyStartLine + index

    // Track fenced code blocks (CommonMark allows up to 3 leading spaces).
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      const char = marker[0] as '`' | '~'
      if (!fenceChar) {
        fenceChar = char
        fenceLen = marker.length
        continue
      }
      if (char === fenceChar && marker.length >= fenceLen && /^ {0,3}(?:`+|~+)[ \t]*$/.test(line)) {
        fenceChar = null
        fenceLen = 0
        continue
      }
    }
    if (fenceChar) continue

    // Ignore 4-space or tab indented code blocks (CommonMark headings allow at most 3 leading spaces).
    if (/^(?: {4}|\t)/.test(line)) continue

    // ATX headings: # through ######
    const atxMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line)
    if (atxMatch) {
      const level = atxMatch[1].length
      const rawContent = stripAtxClosingHashes(atxMatch[2] ?? '')
      const text = stripInlineMarkdown(rawContent)
      if (text) {
        headings.push({
          id: slugger(text),
          level,
          text,
          line: lineNumber,
        })
      }
      continue
    }

    // Setext headings: paragraph line followed by === or ---
    if (index + 1 < lines.length) {
      const next = lines[index + 1]
      const setextMatch = /^ {0,3}(=+|-+)[ \t]*$/.exec(next)
      if (
        setextMatch &&
        line.trim().length > 0 &&
        !/^ {0,3}(?:>|\*|-|\+|\d+[.)])[ \t]/.test(line) &&
        !/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line)
      ) {
        const level = setextMatch[1][0] === '=' ? 1 : 2
        const text = stripInlineMarkdown(line)
        if (text) {
          headings.push({
            id: slugger(text),
            level,
            text,
            line: lineNumber,
          })
          index += 1
        }
      }
    }
  }

  return headings
}

/** Return the smallest heading level in the list (1 when empty) for compact outline indentation. */
export function getMinHeadingLevel(headings: readonly TocHeading[]): number {
  if (headings.length === 0) return 1
  let min = 6
  for (const h of headings) {
    if (h.level < min) min = h.level
  }
  return min
}

/** Pick the active heading ID given heading offsets relative to the scroll viewport top. */
export function findActiveHeadingId(
  positions: readonly { id: string; top: number }[],
  threshold = 80,
): string | null {
  if (positions.length === 0) return null
  let active = positions[0].id
  for (const item of positions) {
    if (item.top <= threshold) {
      active = item.id
    } else {
      break
    }
  }
  return active
}

interface HastLikeNode {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastLikeNode[]
}

/** Extract concatenated plain text from a HAST node (including `<img alt>` text). */
export function hastNodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const n = node as HastLikeNode
  if (typeof n.value === 'string') return n.value
  if (n.type === 'element' && n.tagName === 'img') {
    const alt = n.properties?.alt
    return typeof alt === 'string' ? alt : ''
  }
  if (Array.isArray(n.children)) {
    return n.children.map(hastNodeText).join('')
  }
  return ''
}

function attachHeadingIds(node: HastLikeNode, slugger: (text: string) => string): void {
  if (node.type === 'element' && node.tagName && HEADING_TAGS.has(node.tagName)) {
    const text = hastNodeText(node).replace(/\s+/g, ' ').trim()
    if (text) {
      node.properties = node.properties ?? {}
      node.properties.id = slugger(text)
    }
    return
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      attachHeadingIds(child, slugger)
    }
  }
}

/**
 * Tiny rehype plugin that assigns deterministic, deduplicated `id` attributes
 * to `h1`–`h6` elements using the exact same slugger as `extractToc`.
 * Register before `rehype-katex` so headings with inline math match raw text.
 */
export function rehypeHeadingIds() {
  return (tree: HastLikeNode) => {
    attachHeadingIds(tree, createHeadingSlugger())
  }
}
