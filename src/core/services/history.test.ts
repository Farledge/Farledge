import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import * as ipc from '../ipc/history'
import type {
  HistoryOverview,
  HistoryPlan,
  HistoryVersion,
  NotIncludedList,
} from '../ipc/history'
import { confirmAction } from '../dialog'
import { pickFolder } from '../ipc/fs'
import { HistoryService } from './history'

vi.mock('../dialog', () => ({ confirmAction: vi.fn() }))
vi.mock('../ipc/fs', () => ({ pickFolder: vi.fn() }))
vi.mock('../ipc/history', async (original) => ({
  asHistoryFailure: (await original<typeof ipc>()).asHistoryFailure,
  cancelHistoryOperation: vi.fn(),
  changeDataFolder: vi.fn(),
  checkDataFolder: vi.fn(),
  deleteHistory: vi.fn(),
  dismissHistoryRestore: vi.fn(),
  historyOverview: vi.fn(),
  listenHistoryChanged: vi.fn(),
  loadDataFolder: vi.fn(),
  loadHistorySettings: vi.fn(),
  planRestore: vi.fn(),
  previewHistory: vi.fn(),
  removeOldVersions: vi.fn(),
  restoreFiles: vi.fn(),
  saveHistorySettings: vi.fn(),
  saveVersion: vi.fn(),
  setHistoryOn: vi.fn(),
  versionChanges: vi.fn(),
}))

const api = vi.mocked(ipc)
const confirm = vi.mocked(confirmAction)
const ROOT = '/work/app'
const MB = 1024 ** 2

const active = new Set<(root: string | null) => void>()
const closed = new Set<(root: string) => void>()
const files = new Set<(payload: { root: string; paths: string[] }) => void>()
const dirty = new Set<string>()
const workspace = {
  onActiveChange: (listener: (root: string | null) => void) => {
    active.add(listener)
    return () => active.delete(listener)
  },
  onProjectClose: (listener: (root: string) => void) => {
    closed.add(listener)
    return () => closed.delete(listener)
  },
  onChange: (listener: (payload: { root: string; paths: string[] }) => void) => {
    files.add(listener)
    return () => files.delete(listener)
  },
}
const tabs = {
  showNotice: vi.fn(),
  hasDirtyTabsUnder: (path: string) => dirty.has(path),
}

function version(id: string, savedMs = Date.now()): HistoryVersion {
  return { id, savedMs, reason: 'manual', name: '' }
}

function list(total: number): NotIncludedList {
  return { total, counts: [], items: [] }
}

function overview(patch: Partial<HistoryOverview> = {}): HistoryOverview {
  return {
    isOn: true,
    usesGit: false,
    hasIgnoreFile: true,
    versions: [],
    usedBytes: 0,
    notIncluded: null,
    problem: null,
    restoreInterrupted: false,
    hasTrash: true,
    ...patch,
  }
}

let service: HistoryService
let changed: (root: string | null) => void

beforeEach(async () => {
  vi.resetAllMocks()
  active.clear()
  closed.clear()
  files.clear()
  dirty.clear()
  api.listenHistoryChanged.mockImplementation(async (handler) => {
    changed = handler
    return () => undefined
  })
  api.loadHistorySettings.mockResolvedValue({ maxFile: 50 * MB })
  api.saveHistorySettings.mockImplementation(async (settings) => settings)
  api.historyOverview.mockResolvedValue(overview())
  api.cancelHistoryOperation.mockResolvedValue()
  confirm.mockResolvedValue(true)
  const ctx = new Context()
  ctx.provide('workspace')
  ctx.provide('tabs')
  ctx.set('workspace', workspace as never)
  ctx.set('tabs', tabs as never)
  await ctx.plugin(HistoryService)
  service = ctx.history
  for (const listener of active) listener(ROOT)
})

describe('turning it on', () => {
  it('does nothing to a project that is only opened', () => {
    expect(api.historyOverview).not.toHaveBeenCalled()
    expect(api.setHistoryOn).not.toHaveBeenCalled()
  })

  it('saves a first version', async () => {
    api.saveVersion.mockResolvedValue({ version: version('1'), isNew: true, notIncluded: list(2) })
    await service.turnOn()
    expect(api.setHistoryOn).toHaveBeenCalledWith(ROOT, true)
    expect(api.saveVersion).toHaveBeenCalledTimes(1)
  })

  it('saves none when there are versions from before, or when it failed', async () => {
    api.historyOverview.mockResolvedValue(overview({ versions: [version('1')] }))
    await service.turnOn()
    api.historyOverview.mockResolvedValue(overview({ isOn: false }))
    api.setHistoryOn.mockRejectedValue({ code: 'io', message: 'read-only', paths: [] })
    await service.turnOn()
    expect(api.saveVersion).not.toHaveBeenCalled()
    expect(service.getSnapshot().actionError).toBe('read-only')
  })

  it('forgets a preview when the size limit changes', async () => {
    api.historyOverview.mockResolvedValue(overview({ isOn: false }))
    await service.refresh()
    api.previewHistory.mockResolvedValue(list(3))
    await service.preview()
    expect(service.getSnapshot().notIncluded?.total).toBe(3)
    await service.updateSettings({ maxFile: 10 * MB })
    expect(service.getSnapshot().settings?.maxFile).toBe(10 * MB)
    expect(service.getSnapshot().notIncluded).toBeNull()
  })
})

describe('saving', () => {
  it('says so when nothing changed, and shows the newer list', async () => {
    api.historyOverview.mockResolvedValue(
      overview({ versions: [version('1')], notIncluded: list(1) }),
    )
    api.saveVersion.mockResolvedValue({ version: version('1'), isNew: false, notIncluded: list(5) })
    expect(await service.save('Draft')).toBe(true)
    expect(api.saveVersion.mock.calls[0].slice(0, 2)).toEqual([ROOT, 'Draft'])
    expect(tabs.showNotice).toHaveBeenCalledWith('Nothing changed since the latest version')
    expect(service.getSnapshot().notIncluded?.total).toBe(5)

    // Another window saved one.
    api.historyOverview.mockResolvedValue(
      overview({ versions: [version('2'), version('1')], notIncluded: list(6) }),
    )
    changed(ROOT)
    await vi.waitFor(() => expect(service.getSnapshot().notIncluded?.total).toBe(6))
  })

  it('reports a failure, but not a cancellation', async () => {
    api.saveVersion.mockRejectedValue({ code: 'noSpace', message: 'Full', paths: [] })
    expect(await service.save()).toBe(false)
    expect(service.getSnapshot().actionError).toBe('Full')
    api.saveVersion.mockRejectedValue({ code: 'cancelled', message: 'Cancelled', paths: [] })
    expect(await service.save()).toBe(false)
    expect(service.getSnapshot().actionError).toBeNull()
  })

  it('stops when the project is closed', async () => {
    let fail: (reason: unknown) => void = () => undefined
    api.saveVersion.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    const saving = service.save()
    for (const listener of closed) listener(ROOT)
    expect(api.cancelHistoryOperation).toHaveBeenCalledTimes(1)
    fail({ code: 'cancelled', message: '', paths: [] })
    expect(await saving).toBe(false)
  })
})

describe('deleting', () => {
  const old = [version('3'), version('2', 2), version('1', 1)]

  it('removes nothing without an answer', async () => {
    api.historyOverview.mockResolvedValue(overview({ versions: old }))
    await service.refresh()
    confirm.mockResolvedValue(false)
    await service.removeOld('allButLatest')
    await service.deleteAll()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(api.removeOldVersions).not.toHaveBeenCalled()
    expect(api.deleteHistory).not.toHaveBeenCalled()
  })

  it('says how many versions go', async () => {
    api.historyOverview.mockResolvedValue(overview({ versions: old }))
    await service.refresh()
    api.removeOldVersions.mockResolvedValue({ versions: 2, bytes: 3 * MB })
    service.chooseOld(true)
    await service.removeOld('allButLatest')
    expect(confirm.mock.calls[0][0]).toContain('Delete 2 old versions?')
    expect(api.removeOldVersions).toHaveBeenCalledWith(ROOT, null)
    expect(tabs.showNotice).toHaveBeenCalledWith('Deleted 2 versions, freed 3 MB')
    expect(service.getSnapshot().isChoosingOld).toBe(false)
  })
})

describe('putting files back', () => {
  const steps = ['a', 'b'].map((path) => ({
    path,
    change: 'edited' as const,
    isDirectory: false,
    changedLater: path === 'b',
  }))
  const plan: HistoryPlan = { token: 7, version: '1', isRecovery: false, steps, blocked: [] }
  const done = { undo: '3', done: 1, leftInPlace: [], changed: [], failed: [] }
  const target = { type: 'undo', id: '2' } as const

  beforeEach(async () => {
    const versions = [version('3'), version('2'), version('1')]
    api.historyOverview.mockResolvedValue(overview({ versions }))
    api.versionChanges.mockResolvedValue({ previous: '1', steps, blocked: [], fileCount: 2 })
    api.planRestore.mockResolvedValue(plan)
    api.restoreFiles.mockResolvedValue(done)
    await service.refresh()
    await service.open('2')
    await service.openPlan(target)
  })

  it('restores only what was chosen, after asking', async () => {
    expect(await service.restore([1])).toBe(true)
    expect(confirm.mock.calls[0][0]).toContain('“b” changed again after that')
    expect(api.restoreFiles.mock.calls[0].slice(0, 3)).toEqual([ROOT, 7, [1]])
    expect(service.getSnapshot().result).toEqual(done)
    confirm.mockResolvedValue(false)
    expect(await service.restore(null)).toBe(false)
    expect(api.restoreFiles).toHaveBeenCalledTimes(1)
  })

  it('does not start with unsaved edits in an open tab', async () => {
    dirty.add(`${ROOT}/a`)
    expect(await service.restore(null)).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(service.getSnapshot().actionError).toContain('unsaved edits')
    expect(await service.restore([1])).toBe(true)
  })

  it('marks the list when files change, except by itself', async () => {
    await service.restore([0])
    const change = () => files.forEach((listener) => listener({ root: ROOT, paths: [`${ROOT}/a`] }))
    change()
    expect(service.getSnapshot().isOutdated).toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000)
    change()
    expect(service.getSnapshot().isOutdated).toBe(true)
    vi.restoreAllMocks()
  })

  it('goes back step by step', () => {
    service.back()
    expect(service.getSnapshot()).toMatchObject({ opened: '2', target: null, plan: null })
    service.back()
    expect(service.getSnapshot().opened).toBeNull()
  })

  it('offers to undo it', async () => {
    await service.restore(null)
    await service.openUndo()
    expect(service.getSnapshot()).toMatchObject({
      opened: '3',
      target: { type: 'return', id: '3' },
      result: null,
    })
  })

  it('closes a version that was deleted elsewhere', async () => {
    api.historyOverview.mockResolvedValue(overview({ versions: [version('3')] }))
    await service.refresh()
    expect(service.getSnapshot()).toMatchObject({ opened: null, target: null, plan: null })
  })

  it('finishes putting files back when the project is closed', async () => {
    let finish: (value: typeof done) => void = () => undefined
    api.restoreFiles.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const restoring = service.restore(null)
    await vi.waitFor(() => expect(api.restoreFiles).toHaveBeenCalled())
    for (const listener of closed) listener(ROOT)
    expect(api.cancelHistoryOperation).not.toHaveBeenCalled()
    finish(done)
    await restoring
  })
})

describe('the data folder', () => {
  const folder = { path: '/default', isDefault: true, isMissing: false, leftover: null }
  const candidate = { path: '/drive/Farledge', hasData: false, warning: null }

  beforeEach(async () => {
    api.loadDataFolder.mockResolvedValue(folder)
    api.checkDataFolder.mockResolvedValue(candidate)
    api.changeDataFolder.mockResolvedValue()
    vi.mocked(pickFolder).mockResolvedValue('/drive')
    await service.refreshDataFolder()
  })

  it('moves the data after asking', async () => {
    await service.chooseDataFolder()
    expect(confirm.mock.calls[0][0]).toContain('Move Farledge’s data to “/drive/Farledge”?')
    expect(api.changeDataFolder.mock.calls[0].slice(0, 2)).toEqual(['/drive', 'move'])
    expect(service.getSnapshot().move).toBeNull()
    confirm.mockResolvedValue(false)
    await service.resetDataFolder()
    expect(api.changeDataFolder).toHaveBeenCalledTimes(1)
  })

  it('leaves the current data when there is some already, or none can be read', async () => {
    api.checkDataFolder.mockResolvedValue({ ...candidate, hasData: true, warning: 'synced' })
    await service.chooseDataFolder()
    expect(confirm.mock.calls[0][0]).toContain('already has histories')
    expect(confirm.mock.calls[0][0]).toContain('synced with other computers')
    api.loadDataFolder.mockResolvedValue({ ...folder, isMissing: true })
    await service.refreshDataFolder()
    api.checkDataFolder.mockResolvedValue(candidate)
    await service.chooseDataFolder()
    expect(confirm.mock.calls[1][0]).toContain('Start with empty histories')
    expect(api.changeDataFolder.mock.calls.map((call) => call[1])).toEqual(['leave', 'leave'])
  })

  it('keeps showing why it failed', async () => {
    api.checkDataFolder.mockRejectedValue({ code: 'unsuitable', message: 'In a project', paths: [] })
    await service.chooseDataFolder()
    expect(confirm).not.toHaveBeenCalled()
    expect(service.getSnapshot()).toMatchObject({ move: null, moveError: 'In a project' })
  })

  it('loads the history again when the folder is back', async () => {
    api.loadDataFolder.mockResolvedValue({ ...folder, isMissing: true })
    await service.refreshDataFolder()
    api.historyOverview.mockClear()
    api.loadDataFolder.mockResolvedValue(folder)
    await service.refreshDataFolder()
    expect(api.historyOverview).toHaveBeenCalledTimes(1)
  })
})
