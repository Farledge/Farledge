/** Lines of a Markdown text, 1-based and with an exclusive end. */
export interface ChangedLines {
  from: number
  to: number
  /** Position of this change in the document. */
  index: number
}

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
  position?: { start: { line: number }; end: { line: number } }
}

/** Marked part by part, so that one changed item does not color a whole list. */
const CONTAINERS = new Set(['ul', 'ol', 'blockquote', 'table', 'thead', 'tbody', 'section'])

/** Rehype plugin that marks the blocks containing changed lines. */
export function markChanges(changes: readonly ChangedLines[]) {
  const find = (from: number, to: number) =>
    changes.find((change) => change.from <= to && change.to > from)

  const mark = (node: HastNode, change: ChangedLines): HastNode => {
    const properties = { className: ['compare-changed'], dataChange: change.index }
    // Math and diagrams replace this element, which would drop the mark.
    if (node.tagName === 'pre') {
      return { type: 'element', tagName: 'div', properties, children: [node] }
    }
    const existing = node.properties?.className
    const className = Array.isArray(existing) ? existing : []
    node.properties = {
      ...node.properties,
      ...properties,
      className: [...className, ...properties.className],
    }
    return node
  }

  const visitChildren = (parent: HastNode) => {
    parent.children = parent.children?.map(visit)
  }

  const visit = (node: HastNode): HastNode => {
    if (node.type !== 'element' || !node.tagName) return node
    if (CONTAINERS.has(node.tagName)) {
      visitChildren(node)
      return node
    }
    if (!node.position) return node
    let end = node.position.end.line
    if (node.tagName === 'li') {
      const nested = node.children?.find(
        (child) => child.tagName === 'ul' || child.tagName === 'ol',
      )
      if (nested?.position) {
        end = Math.max(node.position.start.line, nested.position.start.line - 1)
        node.children = node.children?.map((child) =>
          child.tagName === 'ul' || child.tagName === 'ol' ? visit(child) : child,
        )
      }
    }
    const change = find(node.position.start.line, end)
    return change ? mark(node, change) : node
  }

  return () => (tree: unknown) => visitChildren(tree as HastNode)
}
