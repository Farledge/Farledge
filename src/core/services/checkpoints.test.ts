import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import * as ipc from '../ipc/checkpoints'
import type { ChangeStep, CheckpointChanges, CheckpointOverview } from '../ipc/checkpoints'
import type { FsChangedPayload } from '../ipc/fs'
import { confirmAction } from '../dialog'
import { CheckpointService } from './checkpoints'

vi.mock('../ipc/fs', () => ({ pickFolder: vi.fn() }))
vi.mock('../dialog', () => ({ confirmAction: vi.fn() }))
vi.mock('../ipc/checkpoints', async (original) => ({
  asCheckpointFailure: (await original<typeof ipc>()).asCheckpointFailure,
  cancelCheckpointOperation: vi.fn(),
  checkpointChanges: vi.fn(),
  checkpointOverview: vi.fn(),
  checkpointRecovery: vi.fn(),
  clearCheckpoints: vi.fn(),
  createCheckpoint: vi.fn(),
  dismissInterruptedRestore: vi.fn(),
  listenCheckpointsChanged: vi.fn(),
  loadCheckpointSettings: vi.fn(),
  restoreCheckpoint: vi.fn(),
  saveCheckpointSettings: vi.fn(),
  setProjectCheckpointsEnabled: vi.fn(),
  skipCheckpointFolder: vi.fn(),
  unskipCheckpointFolder: vi.fn(),
}))

const api = vi.mocked(ipc)
const confirm = vi.mocked(confirmAction)
const ROOT = '/work/app'

class FakeWorkspace {
  active = new Set<(root: string | null) => void>()
  closed = new Set<(root: string) => void>()
  changed = new Set<(payload: FsChangedPayload) => void>()
  onActiveChange = (listener: (root: string | null) => void) => this.add(this.active, listener)
  onProjectClose = (listener: (root: string) => void) => this.add(this.closed, listener)
  onChange = (listener: (payload: FsChangedPayload) => void) => this.add(this.changed, listener)

  private add<T>(listeners: Set<T>, listener: T) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  activate(root: string | null) {
    for (const listener of this.active) listener(root)
  }
  close(root: string) {
    for (const listener of this.closed) listener(root)
  }
  change(...paths: string[]) {
    for (const listener of this.changed) listener({ root: ROOT, paths })
  }
}

const dirty = new Set<string>()
const fakeTabs = {
  showNotice: vi.fn(),
  hasDirtyTabs: () => dirty.size > 0,
  hasDirtyTabsUnder: (prefix: string) =>
    [...dirty].some((path) => path === prefix || path.startsWith(`${prefix}/`)),
}

function overview(patch: Partial<CheckpointOverview> = {}): CheckpointOverview {
  return {
    project: { enabled: true, skip: [] },
    checkpoints: [],
    unreadable: 0,
    usedBytes: 0,
    restoreInterrupted: false,
    hasTrash: true,
    ...patch,
  }
}

function changes(steps: ChangeStep[], patch: Partial<CheckpointChanges> = {}): CheckpointChanges {
  return {
    token: 7,
    checkpoint: '1-1',
    isRecovery: false,
    steps,
    blocked: [],
    notProtected: [],
    skipped: [{ path: '.git', reason: 'versionControl' }],
    ...patch,
  }
}

const edited: ChangeStep = { path: 'a.txt', change: 'edited', isDirectory: false }
const other: ChangeStep = { path: 'b.txt', change: 'edited', isDirectory: false }
const done = { undo: '2-2', done: 1, leftInPlace: [], changed: [], failed: [] }

let ctx: Context
let workspace: FakeWorkspace
let service: CheckpointService

beforeEach(async () => {
  vi.resetAllMocks()
  dirty.clear()
  api.listenCheckpointsChanged.mockResolvedValue(() => undefined)
  api.loadCheckpointSettings.mockResolvedValue({
    enabled: true,
    keepDays: 30,
    maxProject: 5,
    maxFile: 5,
  })
  api.saveCheckpointSettings.mockImplementation(async (settings) => settings)
  api.checkpointOverview.mockImplementation(async () => overview())
  api.cancelCheckpointOperation.mockResolvedValue()
  confirm.mockResolvedValue(true)
  workspace = new FakeWorkspace()
  ctx = new Context()
  ctx.provide('workspace')
  ctx.provide('tabs')
  ctx.set('workspace', workspace as never)
  ctx.set('tabs', fakeTabs as never)
  await ctx.plugin(CheckpointService)
  service = ctx.checkpoints
  workspace.activate(ROOT)
  await vi.waitFor(() => expect(service.getSnapshot().overview).not.toBeNull())
})

afterEach(() => {
  workspace.close(ROOT)
})

async function openList(list: CheckpointChanges) {
  api.checkpointChanges.mockResolvedValue(list)
  await service.open({ type: 'checkpoint', id: '1-1' })
}

describe('saving', () => {
  it('runs one operation at a time, shows progress and can be cancelled', async () => {
    let fail: (reason: unknown) => void = () => undefined
    let report: (progress: ipc.CheckpointProgress) => void = () => undefined
    api.createCheckpoint.mockImplementation((_root, handle) => {
      report = handle.onProgress
      return new Promise((_, reject) => {
        fail = reject
      })
    })
    const saving = service.save()
    void service.save()
    expect(api.createCheckpoint).toHaveBeenCalledTimes(1)
    const progress = { phase: 'saving', items: 1, totalItems: 2, bytes: 0, totalBytes: 0 } as const
    report(progress)
    expect(service.getSnapshot().operation?.progress).toEqual(progress)

    service.cancel()
    expect(service.getSnapshot().operation?.cancelling).toBe(true)
    expect(api.cancelCheckpointOperation).toHaveBeenCalledTimes(1)
    fail({ code: 'cancelled', message: 'Cancelled', paths: [] })
    expect(await saving).toBe(false)
    expect(service.getSnapshot().operation).toBeNull()
    expect(service.getSnapshot().actionError).toBeNull()
  })

  it('mentions files that are not protected', async () => {
    api.createCheckpoint.mockResolvedValue({
      id: '1-1',
      createdMs: 1,
      origin: 'manual',
      protected: 3,
      notProtected: 2,
      skipped: 0,
    })
    expect(await service.save()).toBe(true)
    expect(fakeTabs.showNotice).toHaveBeenCalledWith('Checkpoint saved, 2 items not protected')
  })
})

describe('restoring', () => {
  it('refuses while an affected file has unsaved edits', async () => {
    await openList(changes([edited, other]))
    dirty.add(`${ROOT}/a.txt`)
    expect(await service.restore(null)).toBe(false)
    expect(service.getSnapshot().actionError).toContain('a.txt')
    expect(api.restoreCheckpoint).not.toHaveBeenCalled()

    // A different file is fine.
    api.restoreCheckpoint.mockResolvedValue(done)
    expect(await service.restore([1])).toBe(true)
    expect(api.restoreCheckpoint.mock.calls[0].slice(0, 4)).toEqual([ROOT, 7, [1], false])
  })

  it('notices unsaved edits inside an added folder', async () => {
    await openList(changes([{ path: 'new', change: 'added', isDirectory: true }]))
    dirty.add(`${ROOT}/new/deep/x.txt`)
    expect(await service.restore(null)).toBe(false)
    expect(api.restoreCheckpoint).not.toHaveBeenCalled()
  })

  it('does nothing unless the user agrees', async () => {
    await openList(changes([edited]))
    confirm.mockResolvedValue(false)
    expect(await service.restore(null)).toBe(false)
    expect(api.restoreCheckpoint).not.toHaveBeenCalled()
  })

  it('asks again before losing a version that cannot be saved', async () => {
    await openList(changes([edited]))
    const refused = { code: 'cannotUndo', message: 'x', paths: ['a.txt'] }
    api.restoreCheckpoint.mockRejectedValueOnce(refused)
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await service.restore(null)).toBe(false)
    expect(api.restoreCheckpoint).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[1][0]).toContain('a.txt')
    expect(service.getSnapshot().actionError).toBeNull()

    api.restoreCheckpoint.mockRejectedValueOnce(refused).mockResolvedValueOnce(done)
    expect(await service.restore(null)).toBe(true)
    expect(api.restoreCheckpoint.mock.calls.map((call) => call[3])).toEqual([false, false, true])
  })

  it('shows the result and compares again', async () => {
    await openList(changes([edited]))
    api.restoreCheckpoint.mockResolvedValue(done)
    api.checkpointChanges.mockResolvedValue(changes([], { token: 8 }))
    expect(await service.restore(null)).toBe(true)
    const snapshot = service.getSnapshot()
    expect(snapshot.result).toEqual(done)
    expect(snapshot.changes?.token).toBe(8)
    // The watcher reports our own writes late.
    workspace.change(`${ROOT}/a.txt`)
    expect(service.getSnapshot().isOutdated).toBe(false)
  })

  it('marks the list as outdated when files moved on', async () => {
    await openList(changes([edited]))
    api.restoreCheckpoint.mockRejectedValue({ code: 'changed', message: 'changed', paths: [] })
    expect(await service.restore(null)).toBe(false)
    expect(service.getSnapshot().isOutdated).toBe(true)
    expect(service.getSnapshot().actionError).toBe('changed')
  })

  it('closes the list after settling an interrupted restore', async () => {
    api.checkpointRecovery.mockResolvedValue(changes([], { isRecovery: true }))
    await service.open({ type: 'recovery', choice: 'finish' })
    api.restoreCheckpoint.mockResolvedValue({ ...done, done: 0 })
    expect(await service.restore(null)).toBe(true)
    expect(service.getSnapshot().target).toBeNull()
  })
})

describe('staying up to date', () => {
  it('marks an open list as outdated, but not for skipped folders', async () => {
    await openList(changes([edited]))
    workspace.change(`${ROOT}/.git/index`)
    expect(service.getSnapshot().isOutdated).toBe(false)
    workspace.change(`${ROOT}/c.txt`)
    expect(service.getSnapshot().isOutdated).toBe(true)
  })

  it('ignores answers for a project that was closed', async () => {
    let finish: (value: CheckpointChanges) => void = () => undefined
    api.checkpointChanges.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const opening = service.open({ type: 'checkpoint', id: '1-1' })
    workspace.close(ROOT)
    expect(api.cancelCheckpointOperation).toHaveBeenCalledTimes(1)
    finish(changes([edited]))
    await opening
    expect(service.getSnapshot().changes).toBeNull()
  })
})

describe('settings', () => {
  it('asks before keeping checkpoints for less time', async () => {
    confirm.mockResolvedValueOnce(false)
    await service.updateSettings({ keepDays: 7 })
    expect(api.saveCheckpointSettings).not.toHaveBeenCalled()
    await service.updateSettings({ keepDays: 90 })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot().settings?.keepDays).toBe(90)
  })
})
