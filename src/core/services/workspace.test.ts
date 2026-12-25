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
  listenWorkspacesChanged,
  sessionGetWorkspace,
  sessionListWorkspaces,
  sessionOpenWorkspaceInNewWindow,
  sessionRemoveWorkspace,
  sessionRenameWorkspace,
  sessionUpdateWindow,
  type WindowSession,
} from '../ipc/session'
import {
  loadSession,
  parseWorkspaceSession,
  persistSession,
  WorkspaceService,
  type SavedWorkspace,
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

vi.mock('../ipc/session', () => ({
  listenWorkspacesChanged: vi.fn(),
  sessionGetWorkspace: vi.fn(),
  sessionListWorkspaces: vi.fn(),
  sessionOpenWorkspaceInNewWindow: vi.fn(),
  sessionRemoveWorkspace: vi.fn(),
  sessionRenameWorkspace: vi.fn(),
  sessionUpdateWindow: vi.fn(),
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
const mockedListenWorkspacesChanged = vi.mocked(listenWorkspacesChanged)
const mockedSessionGetWorkspace = vi.mocked(sessionGetWorkspace)
const mockedSessionListWorkspaces = vi.mocked(sessionListWorkspaces)
const mockedSessionOpenWorkspaceInNewWindow = vi.mocked(sessionOpenWorkspaceInNewWindow)
const mockedSessionRemoveWorkspace = vi.mocked(sessionRemoveWorkspace)
const mockedSessionRenameWorkspace = vi.mocked(sessionRenameWorkspace)
const mockedSessionUpdateWindow = vi.mocked(sessionUpdateWindow)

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

function savedWorkspace(overrides: Partial<SavedWorkspace> = {}): SavedWorkspace {
  return {
    id: 'ws-1',
    name: 'Alpha + Beta',
    roots: ['/a', '/b'],
    activeRoot: '/b',
    lastOpenedAt: 1_700_000_000_000,
    pinned: false,
    ...overrides,
  }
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
  mockedListenWorkspacesChanged.mockReset().mockResolvedValue(() => undefined)
  mockedSessionGetWorkspace.mockReset().mockResolvedValue(null)
  mockedSessionListWorkspaces.mockReset().mockResolvedValue([])
  mockedSessionOpenWorkspaceInNewWindow.mockReset().mockResolvedValue('win-1')
  mockedSessionRemoveWorkspace.mockReset().mockResolvedValue([])
  mockedSessionRenameWorkspace.mockReset().mockResolvedValue([])
  mockedSessionUpdateWindow.mockReset().mockResolvedValue(undefined)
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
  it('round-trips a legacy session through localStorage', () => {
    persistSession({ roots: ['/a', '/b'], activeRoot: '/b' })
    expect(loadSession()).toEqual({ roots: ['/a', '/b'], activeRoot: '/b' })
  })
})

describe('WorkspaceService session persistence', () => {
  it('does not write an empty session merely by enabling persistence', () => {
    const service = makeService()
    service.enableSessionPersistence()
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()
  })

  it('persists every window state through sessionUpdateWindow once enabled', async () => {
    const service = makeService()
    service.enableSessionPersistence()

    await service.openProject('/a')
    expect(mockedSessionUpdateWindow).toHaveBeenLastCalledWith(['/a'], '/a')

    await service.openProject('/b')
    expect(mockedSessionUpdateWindow).toHaveBeenLastCalledWith(['/a', '/b'], '/b')

    service.switchProject('/a')
    expect(mockedSessionUpdateWindow).toHaveBeenLastCalledWith(['/a', '/b'], '/a')

    await service.closeProject('/a')
    expect(mockedSessionUpdateWindow).toHaveBeenLastCalledWith(['/b'], '/b')

    await service.closeProject('/b')
    expect(mockedSessionUpdateWindow).toHaveBeenLastCalledWith([], null)
  })

  it('persists per-window without any isMainWindow gating', async () => {
    const first = makeService()
    const second = makeService()
    first.enableSessionPersistence()
    second.enableSessionPersistence()

    await first.openProject('/first')
    await second.openProject('/second')

    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/first'], '/first')
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/second'], '/second')
  })

  it('does not wipe the saved window session on closeAllProjects', async () => {
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/a')
    await service.openProject('/b')
    mockedSessionUpdateWindow.mockClear()

    await service.closeAllProjects()

    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()
  })
})

describe('WorkspaceService.restoreSession (legacy localStorage)', () => {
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

  it('skips inaccessible roots and emits a single final session write', async () => {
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

    const restored = await service.restoreSession()

    expect(restored).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/b')
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/b')
  })

  it('defers persistence until enabled after the initial restore', async () => {
    storage.setItem(
      SESSION_KEY,
      JSON.stringify({ roots: ['/a', '/b'], activeRoot: '/a' }),
    )
    const service = makeService()

    const restored = await service.restoreSession()

    expect(restored).toBe(2)
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()

    service.enableSessionPersistence()
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/a')
  })
})

describe('WorkspaceService.restoreWindowSession & migrateLegacySession', () => {
  it('restores a Rust window session once, skipping inaccessible roots', async () => {
    mockedCanonicalizeRoot.mockImplementation(async (root: string) => {
      if (root === '/gone') throw new Error('folder moved')
      return root
    })
    const session: WindowSession = {
      roots: ['/gone', '/a', '/b'],
      activeRoot: '/b',
    }
    const service = makeService()

    const restored = await service.restoreWindowSession(session)

    expect(restored).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/b')
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/b')

    // Enabling persistence afterwards must not duplicate the final write.
    service.enableSessionPersistence()
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
  })

  it('migrates a legacy localStorage session, then persists once enabled', async () => {
    storage.setItem(
      SESSION_KEY,
      JSON.stringify({ roots: ['/a', '/b'], activeRoot: '/b' }),
    )
    const service = makeService()

    const restored = await service.migrateLegacySession()

    expect(restored).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/b')
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()

    service.enableSessionPersistence()
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/b')
  })

  it('migrates a legacy session into an already-enabled service', async () => {
    storage.setItem(
      SESSION_KEY,
      JSON.stringify({ roots: ['/only'], activeRoot: '/only' }),
    )
    const service = makeService()
    service.enableSessionPersistence()

    const restored = await service.migrateLegacySession()

    expect(restored).toBe(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/only'], '/only')
  })

  it('returns zero when there is no legacy session to migrate', async () => {
    const service = makeService()
    expect(await service.migrateLegacySession()).toBe(0)
    service.enableSessionPersistence()
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()
  })
})

describe('WorkspaceService workspaces', () => {
  it('opens all accessible roots of a workspace and notes missing folders', async () => {
    mockedSessionGetWorkspace.mockResolvedValue(
      savedWorkspace({ roots: ['/a', '/gone', '/b'], activeRoot: '/b' }),
    )
    mockedCanonicalizeRoot.mockImplementation(async (root: string) => {
      if (root === '/gone') throw new Error('missing')
      return root
    })
    const service = makeService()
    service.enableSessionPersistence()

    const opened = await service.openWorkspace('ws-1')

    expect(opened).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/b')
    expect(snapshot.workspaceNotice).toContain('1 of 3')
    expect(snapshot.workspaceNotice).toContain('Alpha + Beta')
    expect(mockedSessionRemoveWorkspace).not.toHaveBeenCalled()
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/b')

    service.clearWorkspaceNotice()
    expect(service.getSnapshot().workspaceNotice).toBeNull()
  })

  it('keeps the workspace and shows a notice when every folder is missing', async () => {
    mockedSessionGetWorkspace.mockResolvedValue(
      savedWorkspace({ roots: ['/missing-a', '/missing-b'], activeRoot: '/missing-b' }),
    )
    mockedCanonicalizeRoot.mockRejectedValue(new Error('missing'))
    const service = makeService()

    const opened = await service.openWorkspace('ws-1')

    expect(opened).toBe(0)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects).toEqual([])
    expect(snapshot.workspaceNotice).toContain('None of the folders')
    expect(mockedSessionRemoveWorkspace).not.toHaveBeenCalled()
    expect(mockedSessionRenameWorkspace).not.toHaveBeenCalled()
  })

  it('notices a workspace that no longer exists', async () => {
    mockedSessionGetWorkspace.mockResolvedValue(null)
    const service = makeService()

    expect(await service.openWorkspace('ws-gone')).toBe(0)
    expect(service.getSnapshot().workspaceNotice).toBeTruthy()
  })

  it('refreshes, renames, removes, and opens workspaces through IPC', async () => {
    const initial = savedWorkspace()
    const renamed = savedWorkspace({ name: 'Client Work', pinned: true })
    mockedSessionListWorkspaces.mockResolvedValue([initial])
    const service = makeService()

    await service.refreshWorkspaces()
    expect(service.getSnapshot().workspaces).toEqual([initial])

    mockedSessionRenameWorkspace.mockResolvedValue([renamed])
    await service.renameWorkspace('ws-1', '  Client Work  ')
    expect(mockedSessionRenameWorkspace).toHaveBeenCalledWith('ws-1', 'Client Work')
    expect(service.getSnapshot().workspaces).toEqual([renamed])

    // Empty names are ignored without hitting the backend.
    mockedSessionRenameWorkspace.mockClear()
    await service.renameWorkspace('ws-1', '   ')
    expect(mockedSessionRenameWorkspace).not.toHaveBeenCalled()

    mockedSessionRemoveWorkspace.mockResolvedValue([])
    await service.removeWorkspace('ws-1')
    expect(mockedSessionRemoveWorkspace).toHaveBeenCalledWith('ws-1')
    expect(service.getSnapshot().workspaces).toEqual([])

    await service.openWorkspaceInNewWindow('ws-2')
    expect(mockedSessionOpenWorkspaceInNewWindow).toHaveBeenCalledWith('ws-2')
  })

  it('refreshes workspaces when another window emits workspaces-changed', async () => {
    let onChange: (() => void) | undefined
    mockedListenWorkspacesChanged.mockImplementation(async (handler) => {
      onChange = handler
      return () => undefined
    })
    const first = savedWorkspace()
    const second = [
      savedWorkspace({ id: 'ws-2', name: 'Gamma + Delta', roots: ['/c', '/d'] }),
    ]
    mockedSessionListWorkspaces.mockResolvedValue([first])
    const service = makeService()

    await vi.waitFor(() => expect(onChange).toBeTypeOf('function'))
    mockedSessionListWorkspaces.mockResolvedValue(second)
    onChange?.()

    await vi.waitFor(() => expect(service.getSnapshot().workspaces).toEqual(second))
  })
})

describe('WorkspaceService switcher modal state', () => {
  it('opens, closes, and toggles the switcher', () => {
    const service = makeService()
    expect(service.getSnapshot().switcherOpen).toBe(false)

    service.openSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(true)
    service.openSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(true)

    service.closeSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(false)
    service.closeSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(false)

    service.toggleSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(true)
    service.toggleSwitcher()
    expect(service.getSnapshot().switcherOpen).toBe(false)
  })
})

describe('WorkspaceService.switchToWorkspace', () => {
  it('leaves open projects untouched when every target folder is missing', async () => {
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/open')
    mockedSessionUpdateWindow.mockClear()
    mockedSessionGetWorkspace.mockResolvedValue(
      savedWorkspace({
        id: 'ws-missing',
        name: 'Missing Set',
        roots: ['/gone-a', '/gone-b'],
        activeRoot: '/gone-b',
      }),
    )
    mockedCanonicalizeRoot.mockImplementation(async (root: string) => {
      if (root.startsWith('/gone')) throw new Error('missing')
      return root
    })

    const opened = await service.switchToWorkspace('ws-missing')

    expect(opened).toBe(0)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/open'])
    expect(snapshot.activeRoot).toBe('/open')
    expect(snapshot.workspaceNotice).toContain('None of the folders')
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()
    expect(mockedSessionRemoveWorkspace).not.toHaveBeenCalled()
  })

  it('closes only non-target projects, keeps shared ones, opens new roots, and pushes once', async () => {
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/keep')
    await service.openProject('/drop')
    mockedSessionUpdateWindow.mockClear()
    mockedSessionGetWorkspace.mockResolvedValue(
      savedWorkspace({
        id: 'ws-target',
        name: 'Target',
        roots: ['/keep', '/gone', '/new'],
        activeRoot: '/new',
      }),
    )
    mockedCanonicalizeRoot.mockImplementation(async (root: string) => {
      if (root === '/gone') throw new Error('missing')
      return root
    })

    const opened = await service.switchToWorkspace('ws-target')

    expect(opened).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/keep', '/new'])
    expect(snapshot.activeRoot).toBe('/new')
    expect(snapshot.workspaceNotice).toContain('1 of 3')
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/keep', '/new'], '/new')
    expect(mockedSessionRemoveWorkspace).not.toHaveBeenCalled()
  })

  it('activates the saved activeRoot through canonicalization', async () => {
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/a')
    await service.openProject('/b')
    mockedSessionUpdateWindow.mockClear()
    mockedSessionGetWorkspace.mockResolvedValue(
      savedWorkspace({
        id: 'ws-active',
        name: 'Active Root',
        roots: ['/a', '/b'],
        activeRoot: '/a',
      }),
    )

    const opened = await service.switchToWorkspace('ws-active')

    expect(opened).toBe(2)
    const snapshot = service.getSnapshot()
    expect(snapshot.openProjects.map((project) => project.root)).toEqual(['/a', '/b'])
    expect(snapshot.activeRoot).toBe('/a')
    expect(snapshot.workspaceNotice).toBeNull()
    expect(mockedSessionUpdateWindow).toHaveBeenCalledTimes(1)
    expect(mockedSessionUpdateWindow).toHaveBeenCalledWith(['/a', '/b'], '/a')
  })

  it('notices a missing workspace without changing open projects', async () => {
    mockedSessionGetWorkspace.mockResolvedValue(null)
    const service = makeService()
    service.enableSessionPersistence()
    await service.openProject('/open')
    mockedSessionUpdateWindow.mockClear()

    expect(await service.switchToWorkspace('missing')).toBe(0)
    expect(service.getSnapshot().openProjects.map((project) => project.root)).toEqual(['/open'])
    expect(service.getSnapshot().workspaceNotice).toBeTruthy()
    expect(mockedSessionUpdateWindow).not.toHaveBeenCalled()
  })
})
