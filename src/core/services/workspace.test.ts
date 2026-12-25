import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import {
  canonicalizeRoot,
  listenFsChanged,
  registerMediaRoot,
  setWatcherIgnorePatterns,
  unregisterMediaRoot,
  unwatchProject,
  watchProject,
} from '../ipc/fs'
import {
  loadSession,
  parseWorkspaceSession,
  persistSession,
  WorkspaceService,
  type WorkspaceSession,
} from './workspace'

vi.mock('../ipc/fs', () => ({
  canonicalizeRoot: vi.fn(),
  createWindow: vi.fn(),
  listenFsChanged: vi.fn(),
  registerMediaRoot: vi.fn(),
  setWatcherIgnorePatterns: vi.fn(),
  unregisterMediaRoot: vi.fn(),
  unwatchProject: vi.fn(),
  watchProject: vi.fn(),
}))

const SESSION_KEY = 'farledge.session.v1'
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

const mockedCanonicalizeRoot = vi.mocked(canonicalizeRoot)
const mockedListenFsChanged = vi.mocked(listenFsChanged)
const mockedRegisterMediaRoot = vi.mocked(registerMediaRoot)
const mockedSetWatcherIgnorePatterns = vi.mocked(setWatcherIgnorePatterns)
const mockedUnregisterMediaRoot = vi.mocked(unregisterMediaRoot)
const mockedUnwatchProject = vi.mocked(unwatchProject)
const mockedWatchProject = vi.mocked(watchProject)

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

let storage: MemoryStorage
const services: WorkspaceService[] = []

function makeService(): WorkspaceService {
  const service = new WorkspaceService(new Context())
  services.push(service)
  return service
}

function storedSession(): WorkspaceSession | null {
  const raw = storage.getItem(SESSION_KEY)
  return raw === null ? null : (JSON.parse(raw) as WorkspaceSession)
}

beforeEach(() => {
  storage = new MemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
  mockedCanonicalizeRoot.mockReset().mockImplementation(async (root: string) => root)
  mockedListenFsChanged.mockReset().mockResolvedValue(() => undefined)
  mockedRegisterMediaRoot.mockReset().mockImplementation(async (root: string) => root)
  mockedSetWatcherIgnorePatterns.mockReset().mockResolvedValue(undefined)
  mockedUnregisterMediaRoot.mockReset().mockResolvedValue(undefined)
  mockedUnwatchProject.mockReset().mockResolvedValue(undefined)
  mockedWatchProject.mockReset().mockResolvedValue('watcher')
})

afterEach(async () => {
  for (const service of services.splice(0).reverse()) {
    await service.closeAllProjects()
  }
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    delete (globalThis as Record<string, unknown>).localStorage
  }
  vi.restoreAllMocks()
})

describe('parseWorkspaceSession', () => {
  it('returns an empty session for missing, corrupt, or non-object data', () => {
    const empty = { roots: [], activeRoot: null }
    expect(parseWorkspaceSession(null)).toEqual(empty)
    expect(parseWorkspaceSession('')).toEqual(empty)
    expect(parseWorkspaceSession('{broken')).toEqual(empty)
    expect(parseWorkspaceSession('null')).toEqual(empty)
    expect(parseWorkspaceSession('[]')).toEqual(empty)
    expect(parseWorkspaceSession('"text"')).toEqual(empty)
    expect(parseWorkspaceSession('42')).toEqual(empty)
  })

  it('filters, deduplicates, and preserves root order', () => {
    expect(
      parseWorkspaceSession(
        JSON.stringify({
          roots: ['/b', '', 7, '/a', '/b', null, '/a'],
          activeRoot: '/b',
        }),
      ),
    ).toEqual({ roots: ['/b', '/a'], activeRoot: '/b' })
  })

  it('keeps activeRoot only when it is present in roots', () => {
    expect(
      parseWorkspaceSession(JSON.stringify({ roots: ['/a', '/b'], activeRoot: '/missing' })),
    ).toEqual({ roots: ['/a', '/b'], activeRoot: '/a' })
    expect(parseWorkspaceSession(JSON.stringify({ roots: ['/a', '/b'] }))).toEqual({
      roots: ['/a', '/b'],
      activeRoot: '/a',
    })
    expect(
      parseWorkspaceSession(JSON.stringify({ roots: [], activeRoot: '/only-active' })),
    ).toEqual({ roots: [], activeRoot: null })
    expect(
      parseWorkspaceSession(JSON.stringify({ roots: 'not-an-array', activeRoot: '/x' })),
    ).toEqual({ roots: [], activeRoot: null })
  })
})

describe('session storage helpers', () => {
  it('round-trips a session through localStorage', () => {
    persistSession({ roots: ['/a', '/b'], activeRoot: '/b' })
    expect(loadSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/b' })
  })
})

describe('WorkspaceService session persistence', () => {
  it('does not overwrite storage merely by enabling persistence', () => {
    storage.setItem(SESSION_KEY, JSON.stringify({ roots: ['/saved'], activeRoot: '/saved' }))
    const service = makeService()
    service.enableSessionPersistence()
    expect(storedSession()).toEqual({ roots: ['/saved'], activeRoot: '/saved' })
  })

  it('persists opened projects, active switches, and project closes', async () => {
    const service = makeService()
    service.enableSessionPersistence()

    await service.openProject('/a')
    expect(storedSession()).toEqual({ roots: ['/a'], activeRoot: '/a' })

    await service.openProject('/b')
    expect(storedSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/b' })

    service.switchProject('/a')
    expect(storedSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/a' })

    await service.closeProject('/a')
    expect(storedSession()).toEqual({ roots: ['/b'], activeRoot: '/b' })

    await service.closeProject('/b')
    expect(storedSession()).toEqual({ roots: [], activeRoot: null })
  })

  it('does not wipe the saved session on closeAllProjects', async () => {
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/a')
    await service.openProject('/b')
    const before = storage.getItem(SESSION_KEY)

    await service.closeAllProjects()

    expect(storage.getItem(SESSION_KEY)).toBe(before)
    expect(storedSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/b' })
  })
})

describe('WorkspaceService.restoreSession', () => {
  it('restores projects in order and activates the saved activeRoot', async () => {
    storage.setItem(
      SESSION_KEY,
      JSON.stringify({ roots: ['/a', '/b', '/c'], activeRoot: '/b' }),
    )
    const service = makeService()

    const restored = await service.restoreSession()

    expect(restored).toBe(3)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b', '/c'])
    expect(snapshot.activeRoot).toBe('/b')
  })

  it('skips inaccessible roots and persists only the valid restored projects', async () => {
    storage.setItem(
      SESSION_KEY,
      JSON.stringify({ roots: ['/gone', '/a', '/b'], activeRoot: '/b' }),
    )
    mockedCanonicalizeRoot.mockImplementation(async (root: string) => {
      if (root === '/gone') throw new Error('folder moved')
      return root
    })
    const service = makeService()
    service.enableSessionPersistence()
    const setItem = vi.spyOn(storage, 'setItem')

    const restored = await service.restoreSession()

    expect(restored).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/b')
    expect(storedSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/b' })
    const sessionWrites = setItem.mock.calls.filter(([key]) => key === SESSION_KEY)
    expect(sessionWrites).toHaveLength(1)
  })

  it('does not persist when persistence is disabled (secondary window)', async () => {
    const raw = '{ "roots": ["/a", "/b"], "activeRoot": "/a", "extra": true }'
    storage.setItem(SESSION_KEY, raw)
    const service = makeService()

    const restored = await service.restoreSession()

    expect(restored).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/a')
    expect(storage.getItem(SESSION_KEY)).toBe(raw)
  })
})
