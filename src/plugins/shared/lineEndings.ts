export type LineEnding = '\n' | '\r\n' | '\r'

/** Same breaks CodeMirror splits on by default. */
const LINE_BREAK = /\r\n?|\n/g

/** Most common line ending in `text` (first seen wins a tie), or null if it has none. */
export function detectLineEnding(text: string): LineEnding | null {
  if (!text.includes('\r')) return text.includes('\n') ? '\n' : null
  const counts = new Map<LineEnding, number>()
  for (const [lineBreak] of text.matchAll(LINE_BREAK)) {
    const ending = lineBreak as LineEnding
    counts.set(ending, (counts.get(ending) ?? 0) + 1)
  }
  let best: LineEnding | null = null
  for (const [ending, count] of counts) {
    if (best === null || count > (counts.get(best) ?? 0)) best = ending
  }
  return best
}

export function withLineEnding(text: string, ending: LineEnding): string {
  if (ending === '\n' && !text.includes('\r')) return text
  return text.replace(LINE_BREAK, ending)
}
