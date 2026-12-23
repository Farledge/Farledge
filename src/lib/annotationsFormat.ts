import type { AnnotationSide, ReviewAnnotation } from '../core/services/annotations'
import { fenceLanguage, formatFileRef } from './contextFormat'

/** Lowercase side label used in Markdown headings and badges (`null` for plain files). */
export function annotationSideLabel(side: AnnotationSide): string | null {
  switch (side) {
    case 'diff-original':
      return 'original'
    case 'diff-modified':
      return 'modified'
    case 'markdown':
      return 'markdown'
    default:
      return null
  }
}

/**
 * Normalize and cap a captured selection so annotations stay lightweight in
 * localStorage and exported prompts. Preserves code indentation and blank
 * lines inside the excerpt; marks truncation with a trailing ellipsis.
 */
export function trimExcerpt(text: string, maxLines = 12, maxChars = 1000): string {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')
  if (!normalized) return ''
  let truncated = false
  let lines = normalized.split('\n')
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines)
    truncated = true
  }
  let result = lines.join('\n')
  if (result.length > maxChars) {
    result = result.slice(0, maxChars).replace(/\s+$/, '')
    truncated = true
  }
  if (truncated) result += '\n…'
  return result
}

function longestBacktickRun(text: string): number {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length)
  }
  return longest
}

/**
 * Agent-ready Markdown prompt for all pending review notes in a project.
 * Every excerpt is wrapped in a fenced code block whose backtick fence is
 * strictly longer than any backtick run inside the excerpt.
 */
export function formatAnnotationsMarkdown(
  projectName: string,
  annotations: readonly ReviewAnnotation[],
): string {
  const header = `# Review Feedback (Farledge) — ${projectName}`
  if (annotations.length === 0) return `${header}\n\nNo review comments.\n`

  const blocks: string[] = [
    header,
    `Please address the following ${annotations.length} review comment(s):`,
  ]

  for (const [index, annotation] of annotations.entries()) {
    const ref = formatFileRef(annotation.relativePath, {
      startLine: annotation.startLine,
      endLine: annotation.endLine,
    })
    const side = annotationSideLabel(annotation.side)
    const lines: string[] = [`## ${index + 1}. ${ref}${side ? ` (${side})` : ''}`]

    const excerpt = annotation.excerpt?.trim()
    if (excerpt) {
      const name = annotation.name ?? annotation.relativePath.split('/').pop() ?? ''
      const language = fenceLanguage(annotation.extension ?? null, name)
      const fence = '`'.repeat(Math.max(3, longestBacktickRun(excerpt) + 1))
      lines.push(
        '',
        `> ${fence}${language}`,
        ...excerpt.split('\n').map((line) => `> ${line}`),
        `> ${fence}`,
      )
    }

    lines.push('', annotation.comment.trim())
    blocks.push(lines.join('\n'))
  }

  return `${blocks.join('\n\n')}\n`
}

/** Pretty-printed machine-readable export for agents and tooling. */
export function formatAnnotationsJson(
  projectName: string,
  root: string,
  annotations: readonly ReviewAnnotation[],
): string {
  return JSON.stringify(
    {
      project: projectName,
      root,
      count: annotations.length,
      annotations,
    },
    null,
    2,
  )
}
