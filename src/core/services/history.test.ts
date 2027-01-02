import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import * as ipc from '../ipc/history'
import type { HistoryOverview, HistoryVersion, NotIncludedList } from '../ipc/history'
import { confirmAction } from '../dialog'
import { HistoryService } from './history'

vi.mock('../dialog', () => ({ confirmAction: vi.fn() }))
vi.mock('../ipc/history', async (original) => ({
  asHistoryFailure: (await original<typeof ipc>()).asHistoryFailure,
  cancelHistoryOperation: vi.fn(),
  deleteHistory: vi.fn(),
  historyOverview: vi.fn(),
  listenHistoryChanged: vi.fn(),
  loadHistorySettings: vi.fn(),
  previewHistory: vi.fn(),
  removeOldVersions: vi.fn(),
  saveHistorySettings: vi.fn(),
  saveVersion: vi.fn(),
  setHistoryOn: vi.fn(),
}))

const api = vi.mocked(ipc)
const confirm = vi.mocked(confirmAction)
const ROOT = '/work/app'
const MB = 1024 ** 2

const active = new Set<(root: string | null) => void>()
const closed = new Set<(root: string) => void>()
const workspace = {
  onActiveChange: (listener: (root: string | null) => void) => {
    active.add(listener)
    return () => active.delete(listener)
  },
  onProjectClose: (listener: (root: string) => void) => {
    closed.add(listener)
    return () => closed.delete(listener)
  },
}
const tabs = { showNotice: vi.fn() }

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
    ...patch,
  }
}

let service: HistoryService
let changed: (root: string | null) => void

beforeEach(async () => {
  vi.resetAllMocks()
  active.clear()
  closed.clear()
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
