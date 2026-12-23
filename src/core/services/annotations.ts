import { Service, type Context } from 'cordis'
import { normalizeRefPath } from '../../lib/contextFormat'
import { SnapshotNotifier } from '../store'

export type AnnotationSide = 'file' | 'diff-original' | 'diff-modified' | 'markdown'

export interface ReviewAnnotation {
  id: string
  root: string
  /** Normalized POSIX project-relative path */
  relativePath: string
  /** Absolute path inside project root */
  path: string
  /** 1-based inclusive line range */
  startLine: number
  endLine: number
  side: AnnotationSide
  /** Optional short code/text excerpt captured when created */
  excerpt?: string
  /** Optional file extension / name metadata for fenced code blocks */
  extension?: string | null
  name?: string
  comment: string
  createdAt: number
  updatedAt: number
}

export interface AnnotationDraftTarget {
  root: string
  path: string
  relativePath: string
  name: string
  extension: string | null
  startLine: number
  endLine: number
  side: AnnotationSide
  excerpt?: string
}

export interface AnnotationsSnapshot {
  root: string | null
  items: readonly ReviewAnnotation[]
  counts: ReadonlyMap<string, number>
  composerTarget: AnnotationDraftTarget | null
}

const STORAGE_KEY = 'farledge.annotations.v1'
const SIDES: readonly AnnotationSide[] = ['file', 'diff-original', 'diff-modified', 'markdown']
const EMPTY_ITEMS: readonly ReviewAnnotation[] = []
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map()

function clampLine(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function timeValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function sortAnnotations(items: readonly ReviewAnnotation[]): ReviewAnnotation[] {
  return [...items].sort(
    (a, b) =>
      a.relativePath.localeCompare(b.relativePath) ||
      a.startLine - b.startLine ||
      a.endLine - b.endLine ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  )
}

function createId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // Fall through to the Math.random-based id below.
  }
  return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function sanitizeAnnotation(value: unknown, rootKey: string): ReviewAnnotation | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || item.id.length === 0) return null
  if (typeof item.path !== 'string' || item.path.length === 0) return null
  if (typeof item.relativePath !== 'string') return null
  if (typeof item.comment !== 'string') return null
  const relativePath = normalizeRefPath(item.relativePath)
  if (!relativePath) return null
  const startLine = clampLine(
    typeof item.startLine === 'number' ? item.startLine : 1,
    1,
  )
  const endLine = Math.max(
    startLine,
    clampLine(typeof item.endLine === 'number' ? item.endLine : startLine, startLine),
  )
  const side = SIDES.includes(item.side as AnnotationSide) ? (item.side as AnnotationSide) : 'file'
  const createdAt = timeValue(item.createdAt, Date.now())
  const updatedAt = timeValue(item.updatedAt, createdAt)
  const annotation: ReviewAnnotation = {
    id: item.id,
    // Persisted buckets are isolated by canonical project root.
    root: rootKey,
    relativePath,
    path: item.path,
    startLine,
    endLine,
    side,
    comment: item.comment,
    createdAt,
    updatedAt,
  }
  if (typeof item.excerpt === 'string' && item.excerpt.length > 0) annotation.excerpt = item.excerpt
  if (item.extension === null || typeof item.extension === 'string') {
    annotation.extension = item.extension
  }
  if (typeof item.name === 'string' && item.name.length > 0) annotation.name = item.name
  return annotation
}

function parseStore(raw: string | null): Map<string, ReviewAnnotation[]> {
  const result = new Map<string, ReviewAnnotation[]>()
  if (!raw) return result
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
    for (const [rootKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!rootKey || !Array.isArray(value)) continue
      const seen = new Set<string>()
      const items: ReviewAnnotation[] = []
      for (const entry of value) {
        const annotation = sanitizeAnnotation(entry, rootKey)
        if (!annotation || seen.has(annotation.id)) continue
        seen.add(annotation.id)
        items.push(annotation)
      }
      if (items.length > 0) result.set(rootKey, sortAnnotations(items))
    }
  } catch {
    // Corrupt or unavailable storage is treated as empty.
  }
  return result
}

function readStoredMap(): Map<string, ReviewAnnotation[]> {
  try {
    return parseStore(globalThis.localStorage?.getItem(STORAGE_KEY) ?? null)
  } catch {
    return new Map()
  }
}

function serializeStore(store: Map<string, ReviewAnnotation[]>): string {
  const record: Record<string, ReviewAnnotation[]> = {}
  for (const [root, items] of store) {
    if (items.length > 0) record[root] = items
  }
  return JSON.stringify(record)
}

function sameItems(a: readonly ReviewAnnotation[], b: readonly ReviewAnnotation[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (
      left.id !== right.id ||
      left.relativePath !== right.relativePath ||
      left.path !== right.path ||
      left.startLine !== right.startLine ||
      left.endLine !== right.endLine ||
      left.side !== right.side ||
      left.comment !== right.comment ||
      left.excerpt !== right.excerpt ||
      left.extension !== right.extension ||
      left.name !== right.name ||
      left.createdAt !== right.createdAt ||
      left.updatedAt !== right.updatedAt
    ) {
      return false
    }
  }
  return true
}

export class AnnotationService extends Service {
  static inject = ['workspace']

  private readonly host: Context
  /** In-memory per-root buckets; persisted storage stays the source across closes/windows. */
  private readonly buckets = new Map<string, readonly ReviewAnnotation[]>()
  private activeRoot: string | null = null
  private composerTarget: AnnotationDraftTarget | null = null
  private snapshot: AnnotationsSnapshot = {
    root: null,
    items: EMPTY_ITEMS,
    counts: EMPTY_COUNTS,
    composerTarget: null,
  }
  private readonly notifier = new SnapshotNotifier('annotations')

  constructor(ctx: Context) {
    super(ctx, 'annotations')
    this.host = ctx
    this.host.effect(() => {
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.handleActiveChange(root)
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        this.handleProjectClose(root)
      })
      return () => {
        offActive()
        offClose()
      }
    }, 'annotations:follow-workspace')
    this.host.effect(() => {
      if (typeof window === 'undefined') return () => undefined
      const onStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== STORAGE_KEY) return
        this.syncLoadedFromStorage()
      }
      window.addEventListener('storage', onStorage)
      return () => window.removeEventListener('storage', onStorage)
    }, 'annotations:storage-sync')
  }

  // ---- reactive state -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): AnnotationsSnapshot => this.snapshot

  private ensureLoaded(root: string): readonly ReviewAnnotation[] {
    const existing = this.buckets.get(root)
    if (existing) return existing
    const items = readStoredMap().get(root) ?? EMPTY_ITEMS
    this.buckets.set(root, items)
    return items
  }

  private commit(): void {
    const root = this.activeRoot
    const items = root ? this.ensureLoaded(root) : EMPTY_ITEMS
    const counts = new Map<string, number>()
    for (const [key, list] of this.buckets) {
      if (list.length > 0) counts.set(key, list.length)
    }
    if (root && items.length > 0) counts.set(root, items.length)
    this.snapshot = {
      root,
      items,
      counts,
      composerTarget: this.composerTarget,
    }
    this.notifier.emit()
  }

  private handleActiveChange(root: string | null): void {
    this.activeRoot = root
    if (root && !this.buckets.has(root)) {
      // Re-read from persisted storage so closing and reopening a project (or
      // a fresh window) restores notes without ever wiping the stored bucket.
      this.buckets.set(root, readStoredMap().get(root) ?? EMPTY_ITEMS)
    }
    this.commit()
  }

  private handleProjectClose(root: string): void {
    // Drop only the in-memory bucket; persisted annotations stay intact and reload on reopen.
    this.buckets.delete(root)
    if (this.composerTarget?.root === root) this.composerTarget = null
    if (this.activeRoot === root) this.activeRoot = null
    this.commit()
  }

  private syncLoadedFromStorage(): void {
    const stored = readStoredMap()
    let changed = false
    for (const root of [...this.buckets.keys()]) {
      const next = stored.get(root) ?? EMPTY_ITEMS
      if (!sameItems(this.buckets.get(root) ?? EMPTY_ITEMS, next)) {
        this.buckets.set(root, next)
        changed = true
      }
    }
    if (this.activeRoot && !this.buckets.has(this.activeRoot)) {
      this.buckets.set(this.activeRoot, stored.get(this.activeRoot) ?? EMPTY_ITEMS)
      changed = true
    }
    if (!changed) return
    this.commit()
  }

  private persistRoot(root: string, items: readonly ReviewAnnotation[]): void {
    try {
      const stored = readStoredMap()
      if (items.length === 0) stored.delete(root)
      else stored.set(root, sortAnnotations(items))
      const serialized = serializeStore(stored)
      if (serialized === '{}') globalThis.localStorage?.removeItem(STORAGE_KEY)
      else globalThis.localStorage?.setItem(STORAGE_KEY, serialized)
    } catch {
      // Storage may be unavailable (private mode / quota); notes still live for this window.
    }
  }

  // ---- queries ------------------------------------------------------------

  getForProject(root: string): readonly ReviewAnnotation[] {
    return this.ensureLoaded(root)
  }

  getForFile(root: string, relativePath: string): readonly ReviewAnnotation[] {
    const normalized = normalizeRefPath(relativePath)
    return this.ensureLoaded(root).filter((item) => item.relativePath === normalized)
  }

  // ---- composer -----------------------------------------------------------

  openComposer(target: AnnotationDraftTarget): void {
    const startLine = clampLine(target.startLine, 1)
    const endLine = Math.max(startLine, clampLine(target.endLine, startLine))
    this.composerTarget = {
      ...target,
      relativePath: normalizeRefPath(target.relativePath),
      startLine,
      endLine,
    }
    this.commit()
  }

  closeComposer(): void {
    if (this.composerTarget === null) return
    this.composerTarget = null
    this.commit()
  }

  // ---- mutations ----------------------------------------------------------

  add(target: AnnotationDraftTarget, comment: string): ReviewAnnotation | null {
    const trimmed = comment.trim()
    if (!trimmed) return null
    const root = target.root
    const relativePath = normalizeRefPath(target.relativePath)
    if (!relativePath) return null
    const startLine = clampLine(target.startLine, 1)
    const endLine = Math.max(startLine, clampLine(target.endLine, startLine))
    const current = this.ensureLoaded(root)
    let id = createId()
    while (current.some((item) => item.id === id)) id = createId()
    const now = Date.now()
    const annotation: ReviewAnnotation = {
      id,
      root,
      relativePath,
      path: target.path,
      startLine,
      endLine,
      side: target.side,
      comment: trimmed,
      createdAt: now,
      updatedAt: now,
    }
    const excerpt = target.excerpt?.trim()
    if (excerpt) annotation.excerpt = target.excerpt
    annotation.extension = target.extension ?? null
    if (target.name) annotation.name = target.name

    const next = sortAnnotations([...current, annotation])
    this.buckets.set(root, next)
    this.persistRoot(root, next)
    this.commit()
    return annotation
  }

  update(root: string, id: string, comment: string): boolean {
    const trimmed = comment.trim()
    if (!trimmed) return false
    const current = this.ensureLoaded(root)
    const existing = current.find((item) => item.id === id)
    if (!existing) return false
    if (existing.comment === trimmed) return true
    const next = sortAnnotations(
      current.map((item) =>
        item.id === id ? { ...item, comment: trimmed, updatedAt: Date.now() } : item,
      ),
    )
    this.buckets.set(root, next)
    this.persistRoot(root, next)
    this.commit()
    return true
  }

  remove(root: string, id: string): boolean {
    const current = this.ensureLoaded(root)
    if (!current.some((item) => item.id === id)) return false
    const next = current.filter((item) => item.id !== id)
    this.buckets.set(root, next)
    this.persistRoot(root, next)
    this.commit()
    return true
  }

  clear(root: string): void {
    const current = this.ensureLoaded(root)
    if (current.length === 0) {
      this.persistRoot(root, EMPTY_ITEMS)
      return
    }
    this.buckets.set(root, EMPTY_ITEMS)
    this.persistRoot(root, EMPTY_ITEMS)
    this.commit()
  }
}
