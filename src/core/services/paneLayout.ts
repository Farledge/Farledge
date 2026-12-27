/**
 * Pure binary-tree layout model for split editor panes.
 *
 * Keeps split manipulation immutable, deterministic, and independent of React
 * or TabService so all edge cases can be unit-tested directly.
 */

export type SplitDirection = 'horizontal' | 'vertical'
export type SplitSide = 'first' | 'second'

export interface PaneLeafNode {
  type: 'leaf'
  paneId: string
}

export interface PaneSplitNode {
  type: 'split'
  id: string
  direction: SplitDirection
  /** Fraction allocated to `first`, clamped to [MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]. */
  ratio: number
  first: LayoutNode
  second: LayoutNode
}

export type LayoutNode = PaneLeafNode | PaneSplitNode

export const MIN_SPLIT_RATIO = 0.15
export const MAX_SPLIT_RATIO = 0.85

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio))
}

export function createSingleLayout(paneId: string): PaneLeafNode {
  return { type: 'leaf', paneId }
}

export function collectPaneIds(node: LayoutNode): string[] {
  if (node.type === 'leaf') return [node.paneId]
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)]
}

export function containsPane(node: LayoutNode, paneId: string): boolean {
  if (node.type === 'leaf') return node.paneId === paneId
  return containsPane(node.first, paneId) || containsPane(node.second, paneId)
}

export function splitLeaf(
  node: LayoutNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  splitId: string,
  side: SplitSide = 'second',
  ratio = 0.5,
): LayoutNode {
  if (node.type === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    const existingLeaf: PaneLeafNode = node
    const addedLeaf: PaneLeafNode = { type: 'leaf', paneId: newPaneId }
    const clamped = clampSplitRatio(ratio)
    return side === 'first'
      ? { type: 'split', id: splitId, direction, ratio: clamped, first: addedLeaf, second: existingLeaf }
      : { type: 'split', id: splitId, direction, ratio: clamped, first: existingLeaf, second: addedLeaf }
  }

  const nextFirst = splitLeaf(node.first, targetPaneId, newPaneId, direction, splitId, side, ratio)
  if (nextFirst !== node.first) return { ...node, first: nextFirst }

  const nextSecond = splitLeaf(node.second, targetPaneId, newPaneId, direction, splitId, side, ratio)
  if (nextSecond !== node.second) return { ...node, second: nextSecond }

  return node
}

/**
 * Remove a leaf pane from the layout tree, promoting its sibling when its
 * parent split collapses. Returns `null` when removing the only remaining leaf.
 */
export function removeLeaf(node: LayoutNode, targetPaneId: string): LayoutNode | null {
  if (node.type === 'leaf') {
    return node.paneId === targetPaneId ? null : node
  }
  if (node.first.type === 'leaf' && node.first.paneId === targetPaneId) {
    return node.second
  }
  if (node.second.type === 'leaf' && node.second.paneId === targetPaneId) {
    return node.first
  }

  const nextFirst = removeLeaf(node.first, targetPaneId)
  if (nextFirst === null) return node.second
  if (nextFirst !== node.first) return { ...node, first: nextFirst }

  const nextSecond = removeLeaf(node.second, targetPaneId)
  if (nextSecond === null) return node.first
  if (nextSecond !== node.second) return { ...node, second: nextSecond }

  return node
}

export function updateSplitRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.type === 'leaf') return node
  if (node.id === splitId) {
    const nextRatio = clampSplitRatio(ratio)
    return nextRatio === node.ratio ? node : { ...node, ratio: nextRatio }
  }

  const nextFirst = updateSplitRatio(node.first, splitId, ratio)
  if (nextFirst !== node.first) return { ...node, first: nextFirst }

  const nextSecond = updateSplitRatio(node.second, splitId, ratio)
  if (nextSecond !== node.second) return { ...node, second: nextSecond }

  return node
}

/** Pick a neighbor pane to focus when `targetPaneId` is removed. */
export function findAdjacentPane(node: LayoutNode, targetPaneId: string): string | null {
  const ordered = collectPaneIds(node)
  const index = ordered.indexOf(targetPaneId)
  if (index < 0 || ordered.length <= 1) return null
  return ordered[index - 1] ?? ordered[index + 1] ?? null
}
