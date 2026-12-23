import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import {
  AnnotationService,
  type AnnotationDraftTarget,
  type ReviewAnnotation,
} from './annotations'

const STORAGE_KEY = 'farledge.annotations.v1'

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

class MemoryStorage {
  private readonly map = new Map<string, string>()

  get length(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
}

type StorageListener = (event: StorageEvent) => void

class FakeWindow {
  private readonly storageListeners = new Set<StorageListener>()

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'storage') this.storageListeners.add(listener as StorageListener)
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'storage') this.storageListeners.delete(listener as StorageListener)
  }

  emitStorage(key: string | null): void {
    for (const listener of [...this.storageListeners]) {
      listener({ key } as StorageEvent)
    }
  }

  listenerCount(): number {
    return this.storageListeners.size
  }
}

class FakeWorkspace {
  private readonly activeListeners = new Set<(root: string | null) => void>()
  private readonly closeListeners = new Set<(root: string) => void>()

  onActiveChange(listener: (root: string | null) => void): () => void {
    this.activeListeners.add(listener)
    return () => {
      this.activeListeners.delete(listener)
    }
  }

  onProjectClose(listener: (root: string) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  emitActive(root: string | null): void {
    for (const listener of [...this.activeListeners]) listener(root)
  }

  emitClose(root: string): void {
    for (const listener of [...this.closeListeners]) listener(root)
  }
}

function stubGlobal(name: 'localStorage' | 'window', value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  })
}

function restoreGlobal(
  name: 'localStorage' | 'window',
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor)
  else delete (globalThis as Record<string, unknown>)[name]
}

let storage: MemoryStorage
let fakeWindow: FakeWindow
let workspace: FakeWorkspace
let ctx: Context
let service: AnnotationService

function setup(): void {
  workspace = new FakeWorkspace()
  ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide(
    'workspace',
    workspace,
  )
  service = new AnnotationService(ctx)
}

function target(overrides: Partial<AnnotationDraftTarget> = {}): AnnotationDraftTarget {
  const relativePath = overrides.relativePath ?? 'src/app.ts'
  const root = overrides.root ?? '/project'
  return {
    root,
    path: `${root}/${relativePath}`,
    relativePath,
    name: 'app.ts',
    extension: 'ts',
    startLine: 3,
    endLine: 4,
    side: 'file',
    ...overrides,
  }
}

function storedArray(root: string): ReviewAnnotation[] {
  const raw = storage.getItem(STORAGE_KEY)
  if (!raw) return []
  return (JSON.parse(raw) as Record<string, ReviewAnnotation[]>)[root] ?? []
}

beforeEach(() => {
  storage = new MemoryStorage()
  fakeWindow = new FakeWindow()
  stubGlobal('localStorage', storage as unknown as Storage)
  stubGlobal('window', fakeWindow)
  setup()
})

afterEach(() => {
  restoreGlobal('localStorage', originalLocalStorage)
  restoreGlobal('window', originalWindow)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('AnnotationService.add', () => {
  it('sorts by relativePath, line range, and createdAt, and persists to localStorage', () => {
    workspace.emitActive('/project')
    vi.useFakeTimers()

    vi.setSystemTime(5000)
    service.add(target({ relativePath: 'src/b.ts', startLine: 2, endLine: 2 }), 'b')
    vi.setSystemTime(4000)
    service.add(target({ relativePath: 'src/a.ts', startLine: 5, endLine: 9 }), 'a-5')
    vi.setSystemTime(3000)
    service.add(target({ relativePath: 'src/a.ts', startLine: 1, endLine: 2 }), 'a-1-end2-new')
    vi.setSystemTime(2000)
    service.add(target({ relativePath: 'src/a.ts', startLine: 1, endLine: 4 }), 'a-1-end4')
    vi.setSystemTime(1000)
    service.add(target({ relativePath: 'src/a.ts', startLine: 1, endLine: 2 }), 'a-1-end2-old')

    const items = service.getSnapshot().items
    expect(items.map((item) => item.comment)).toEqual([
      'a-1-end2-old',
      'a-1-end2-new',
      'a-1-end4',
      'a-5',
      'b',
    ])
    expect(items.map((item) => item.createdAt)).toEqual([1000, 3000, 2000, 4000, 5000])

    const persisted = storedArray('/project')
    expect(persisted).toHaveLength(5)
    expect(persisted[0]?.comment).toBe('a-1-end2-old')
    expect(persisted[0]).toMatchObject({
      root: '/project',
      relativePath: 'src/a.ts',
      path: '/project/src/a.ts',
      startLine: 1,
      endLine: 2,
      side: 'file',
      comment: 'a-1-end2-old',
      createdAt: 1000,
      updatedAt: 1000,
      extension: 'ts',
      name: 'app.ts',
    })
  })

  it('rejects blank or whitespace-only comments and empty paths', () => {
    expect(service.add(target(), '')).toBeNull()
    expect(service.add(target(), '   \n\t ')).toBeNull()
    expect(service.add(target({ relativePath: './' }), 'nope')).toBeNull()
    expect(service.add(target({ relativePath: '///' }), 'nope')).toBeNull()
    expect(service.getForProject('/project')).toEqual([])
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('normalizes paths, trims comments, and clamps line numbers', () => {
    const normalized = service.add(
      target({
        relativePath: './src\\nested\\file.ts',
        startLine: 0,
        endLine: -4,
        comment: '  hello  ',
      } as Partial<AnnotationDraftTarget>),
      '  first  ',
    )
    expect(normalized).toMatchObject({
      relativePath: 'src/nested/file.ts',
      startLine: 1,
      endLine: 1,
      comment: 'first',
    })

    const fractional = service.add(
      target({ relativePath: 'src/a.ts', startLine: 4.9, endLine: 2.1 }),
      'second',
    )
    expect(fractional).toMatchObject({ startLine: 4, endLine: 4 })

    const nonFinite = service.add(
      target({
        relativePath: 'src/a.ts',
        startLine: Number.NaN,
        endLine: Number.POSITIVE_INFINITY,
      }),
      'third',
    )
    expect(nonFinite).toMatchObject({ startLine: 1, endLine: 1 })

    const shortEnd = service.add(
      target({ relativePath: 'src/a.ts', startLine: 6, endLine: 2 }),
      'fourth',
    )
    expect(shortEnd).toMatchObject({ startLine: 6, endLine: 6 })

    const persisted = storedArray('/project')
    expect(persisted).toHaveLength(4)
    expect(persisted.every((item) => item.id.length > 0)).toBe(true)
  })

  it('captures optional excerpt, extension, and name metadata', () => {
    const annotation = service.add(
      target({
        excerpt: '  const x = 1  ',
        extension: null,
        name: '',
      }),
      'with metadata',
    )
    expect(annotation?.excerpt).toBe('  const x = 1  ')
    expect(annotation?.extension).toBeNull()
    expect(annotation).not.toHaveProperty('name')

    const noExcerpt = service.add(target({ excerpt: '   ' }), 'no excerpt')
    expect(noExcerpt).not.toHaveProperty('excerpt')
  })

  it('notifies subscribers and updates snapshot counts', () => {
    const listener = vi.fn()
    service.subscribe(listener)
    workspace.emitActive('/project')
    listener.mockClear()

    const annotation = service.add(target(), 'note')
    expect(annotation).not.toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().root).toBe('/project')
    expect(service.getSnapshot().items).toHaveLength(1)
    expect(service.getSnapshot().counts.get('/project')).toBe(1)
  })
})

describe('AnnotationService.update', () => {
  it('rejects blank comments and missing ids', () => {
    const annotation = service.add(target(), 'original')
    expect(annotation).not.toBeNull()
    const updatedAt = annotation?.updatedAt

    expect(service.update('/project', annotation!.id, '   ')).toBe(false)
    expect(service.update('/project', 'missing-id', 'changed')).toBe(false)
    expect(service.update('/other', annotation!.id, 'changed')).toBe(false)
    expect(service.getForProject('/project')[0]).toMatchObject({
      comment: 'original',
      updatedAt,
    })
  })

  it('returns true for an unchanged comment without persisting updates', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const annotation = service.add(target(), 'original')!
    const before = storage.getItem(STORAGE_KEY)
    now.mockReturnValue(5000)

    expect(service.update('/project', annotation.id, '  original  ')).toBe(true)
    expect(service.getForProject('/project')[0]).toMatchObject({
      comment: 'original',
      updatedAt: 1000,
    })
    expect(storage.getItem(STORAGE_KEY)).toBe(before)
  })

  it('updates the comment, persists the change, and bumps updatedAt', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const annotation = service.add(target(), 'original')!
    now.mockReturnValue(2000)
    const listener = vi.fn()
    service.subscribe(listener)

    expect(service.update('/project', annotation.id, '  revised  ')).toBe(true)
    expect(service.getForProject('/project')[0]).toMatchObject({
      id: annotation.id,
      comment: 'revised',
      createdAt: 1000,
      updatedAt: 2000,
    })
    expect(storedArray('/project')[0]?.comment).toBe('revised')
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('AnnotationService.remove and clear', () => {
  it('removes annotations and deletes the storage key when the store becomes empty', () => {
    const first = service.add(target({ relativePath: 'src/a.ts' }), 'first')!
    const second = service.add(target({ relativePath: 'src/b.ts' }), 'second')!
    workspace.emitActive('/project')
    expect(service.getSnapshot().counts.get('/project')).toBe(2)

    expect(service.remove('/project', 'missing')).toBe(false)
    expect(service.remove('/project', first.id)).toBe(true)
    expect(service.getForProject('/project')).toHaveLength(1)
    expect(service.getSnapshot().counts.get('/project')).toBe(1)
    expect(storedArray('/project')).toHaveLength(1)

    expect(service.remove('/project', second.id)).toBe(true)
    expect(service.getForProject('/project')).toEqual([])
    expect(service.getSnapshot().items).toEqual([])
    expect(service.getSnapshot().counts.get('/project')).toBeUndefined()
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('clears all annotations for a project and removes the storage key when empty', () => {
    service.add(target({ relativePath: 'src/a.ts' }), 'first')
    service.add(target({ relativePath: 'src/b.ts' }), 'second')
    workspace.emitActive('/project')
    expect(service.getSnapshot().counts.get('/project')).toBe(2)

    service.clear('/project')
    expect(service.getForProject('/project')).toEqual([])
    expect(service.getSnapshot().items).toEqual([])
    expect(service.getSnapshot().counts.get('/project')).toBeUndefined()
    expect(storage.getItem(STORAGE_KEY)).toBeNull()

    // Clearing an already-empty bucket is a safe no-op.
    service.clear('/project')
    expect(service.getForProject('/project')).toEqual([])
  })

  it('keeps other project buckets when clearing one project', () => {
    service.add(target({ root: '/a', relativePath: 'a.ts' }), 'a-note')
    service.add(target({ root: '/b', relativePath: 'b.ts' }), 'b-note')
    service.clear('/a')
    expect(service.getForProject('/a')).toEqual([])
    expect(service.getForProject('/b')).toHaveLength(1)
    expect(storedArray('/b')[0]?.comment).toBe('b-note')
    expect(storedArray('/a')).toEqual([])
  })
})

describe('AnnotationService project lifecycle', () => {
  it('drops the in-memory bucket on project close without wiping persisted notes and reloads on reopen', () => {
    workspace.emitActive('/project')
    service.add(target(), 'keep me')
    expect(service.getSnapshot().items).toHaveLength(1)
    expect(service.getSnapshot().counts.get('/project')).toBe(1)

    workspace.emitClose('/project')
    expect(service.getSnapshot().root).toBeNull()
    expect(service.getSnapshot().items).toEqual([])
    expect(service.getSnapshot().counts.get('/project')).toBeUndefined()
    expect(storedArray('/project')).toHaveLength(1)

    workspace.emitActive('/project')
    expect(service.getSnapshot().root).toBe('/project')
    expect(service.getSnapshot().items.map((item) => item.comment)).toEqual(['keep me'])
    expect(service.getSnapshot().counts.get('/project')).toBe(1)
  })

  it('isolates multiple projects', () => {
    workspace.emitActive('/a')
    service.add(target({ root: '/a', relativePath: 'src/a.ts' }), 'a-note')
    service.add(target({ root: '/a', relativePath: 'src/a2.ts' }), 'a-note-2')

    workspace.emitActive('/b')
    service.add(target({ root: '/b', relativePath: 'src/b.ts' }), 'b-note')
    expect(service.getSnapshot().root).toBe('/b')
    expect(service.getSnapshot().items.map((item) => item.comment)).toEqual(['b-note'])
    expect(service.getSnapshot().counts.get('/a')).toBe(2)
    expect(service.getSnapshot().counts.get('/b')).toBe(1)

    workspace.emitClose('/a')
    expect(service.getSnapshot().root).toBe('/b')
    expect(service.getSnapshot().items.map((item) => item.comment)).toEqual(['b-note'])
    expect(service.getSnapshot().counts.get('/a')).toBeUndefined()
    expect(service.getSnapshot().counts.get('/b')).toBe(1)
    expect(storedArray('/a')).toHaveLength(2)
    expect(storedArray('/b')).toHaveLength(1)
  })
})

describe('AnnotationService storage handling', () => {
  it('treats corrupt localStorage JSON as empty', () => {
    storage.setItem(STORAGE_KEY, '{not valid json')
    workspace.emitActive('/project')
    expect(service.getSnapshot().items).toEqual([])
    expect(service.getForProject('/project')).toEqual([])
    expect(service.getForFile('/project', 'src/app.ts')).toEqual([])

    storage.setItem(STORAGE_KEY, '[]')
    expect(service.getForProject('/project')).toEqual([])
  })

  it('sanitizes stored entries and ignores invalid or duplicate annotations', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        '/project': [
          {
            id: 'valid',
            root: '/wrong',
            relativePath: './src\\a.ts',
            path: '/project/src/a.ts',
            startLine: 0,
            endLine: -3,
            side: 'not-a-side',
            comment: 'kept',
            createdAt: 100,
            updatedAt: 200,
            excerpt: 'code',
            extension: null,
            name: 'a.ts',
          },
          { id: 'valid', relativePath: 'dup.ts', path: '/x', comment: 'duplicate' },
          { id: '', relativePath: 'x.ts', path: '/x', comment: 'empty id' },
          { id: 'no-path', relativePath: 'x.ts', comment: 'missing path' },
          { id: 'no-relative', path: '/x', comment: 'missing relative path' },
          { id: 'no-comment', path: '/x', relativePath: 'x.ts' },
          null,
        ],
        '/empty': [],
      }),
    )

    workspace.emitActive('/project')
    const items = service.getSnapshot().items
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'valid',
      root: '/project',
      relativePath: 'src/a.ts',
      startLine: 1,
      endLine: 1,
      side: 'file',
      comment: 'kept',
      createdAt: 100,
      updatedAt: 200,
      excerpt: 'code',
      extension: null,
      name: 'a.ts',
    })
    expect(service.getSnapshot().counts.has('/empty')).toBe(false)
  })

  it('syncs loaded buckets from cross-window storage events', () => {
    workspace.emitActive('/project')
    expect(service.getSnapshot().items).toEqual([])
    expect(fakeWindow.listenerCount()).toBe(1)

    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        '/project': [
          {
            id: 'external-1',
            relativePath: 'src/external.ts',
            path: '/project/src/external.ts',
            startLine: 2,
            endLine: 3,
            side: 'file',
            comment: 'from another window',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      }),
    )

    fakeWindow.emitStorage('unrelated-key')
    expect(service.getSnapshot().items).toEqual([])

    fakeWindow.emitStorage(STORAGE_KEY)
    expect(service.getSnapshot().items.map((item) => item.comment)).toEqual([
      'from another window',
    ])
    expect(service.getSnapshot().counts.get('/project')).toBe(1)

    // A null key (storage cleared) also triggers a sync.
    storage.removeItem(STORAGE_KEY)
    fakeWindow.emitStorage(null)
    expect(service.getSnapshot().items).toEqual([])
    expect(service.getSnapshot().counts.get('/project')).toBeUndefined()
  })

  it('does not notify when a storage event leaves loaded buckets unchanged', () => {
    workspace.emitActive('/project')
    service.add(target(), 'local')
    const listener = vi.fn()
    service.subscribe(listener)
    fakeWindow.emitStorage(STORAGE_KEY)
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('AnnotationService composer', () => {
  it('opens with normalized paths and clamped line numbers', () => {
    service.openComposer(
      target({ relativePath: './src\\app.ts', startLine: 0, endLine: -5 } as Partial<AnnotationDraftTarget>),
    )
    expect(service.getSnapshot().composerTarget).toMatchObject({
      relativePath: 'src/app.ts',
      startLine: 1,
      endLine: 1,
      side: 'file',
    })

    service.openComposer(
      target({ relativePath: 'src/b.ts', startLine: 4.9, endLine: 2 }),
    )
    expect(service.getSnapshot().composerTarget).toMatchObject({
      relativePath: 'src/b.ts',
      startLine: 4,
      endLine: 4,
    })

    service.openComposer(
      target({
        relativePath: 'src/c.ts',
        startLine: Number.NaN,
        endLine: Number.POSITIVE_INFINITY,
      }),
    )
    expect(service.getSnapshot().composerTarget).toMatchObject({
      relativePath: 'src/c.ts',
      startLine: 1,
      endLine: 1,
    })
  })

  it('closes the composer and resets only when its project closes', () => {
    service.openComposer(target({ root: '/a' }))
    service.closeComposer()
    expect(service.getSnapshot().composerTarget).toBeNull()
    // Closing an already-closed composer is a no-op.
    service.closeComposer()
    expect(service.getSnapshot().composerTarget).toBeNull()

    service.openComposer(target({ root: '/a' }))
    workspace.emitClose('/b')
    expect(service.getSnapshot().composerTarget).toMatchObject({ root: '/a' })

    workspace.emitClose('/a')
    expect(service.getSnapshot().composerTarget).toBeNull()
  })
})
