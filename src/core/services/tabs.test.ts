import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import type { DirEntry, FileReadResult, FsChangedPayload } from '../ipc/fs'
import { readTextFile, writeTextFile } from '../ipc/fs'
import { confirmAction } from '../dialog'
import type { FileHandler, MatchInput } from './fileHandlers'
import { TabService, type SelectionProvider } from './tabs'

vi.mock('../ipc/fs', () => ({
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
}))

vi.mock('../dialog', () => ({
  confirmAction: vi.fn(),
}))

const mockedReadTextFile = vi.mocked(readTextFile)
const mockedWriteTextFile = vi.mocked(writeTextFile)
const mockedConfirmAction = vi.mocked(confirmAction)

class FakeWorkspace {
  private readonly activeListeners = new Set<(root: string | null) => void>()
  private readonly closeListeners = new Set<(root: string) => void>()
  private readonly changeListeners = new Set<(payload: FsChangedPayload) => void>()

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

  onChange(listener: (payload: FsChangedPayload) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  emitActive(root: string | null): void {
    for (const listener of [...this.activeListeners]) listener(root)
  }

  emitClose(root: string): void {
    for (const listener of [...this.closeListeners]) listener(root)
  }

  emitChange(root: string, paths: string[]): void {
    for (const listener of [...this.changeListeners]) listener({ root, paths })
  }
}

function makeHandler(overrides: Partial<FileHandler> & Pick<FileHandler, 'id'>): FileHandler {
  return {
    label: overrides.id,
    priority: 0,
    match: () => false,
    loadViewer: () => Promise.reject(new Error('not used in tests')),
    ...overrides,
  }
}

class FakeFileHandlers {
  private readonly handlers = new Map<string, FileHandler>()

  constructor() {
    this.handlers.set('text', makeHandler({ id: 'text', canEdit: true }))
    this.handlers.set('readonly', makeHandler({ id: 'readonly', canEdit: false }))
    this.handlers.set('custom', makeHandler({ id: 'custom', isFile: false }))
  }

  get(id: string): FileHandler | undefined {
    return this.handlers.get(id)
  }

  resolve(entry: MatchInput): FileHandler | undefined {
    if (entry.extension === 'unknown') return undefined
    if (entry.extension === 'bin') return this.handlers.get('readonly')
    return this.handlers.get('text')
  }
}

function makeEntry(root: string, relativePath: string, overrides: Partial<DirEntry> = {}): DirEntry {
  const name = relativePath.split('/').pop() ?? relativePath
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot + 1) : null
  return {
    name,
    path: `${root}/${relativePath}`,
    relativePath,
    isDir: false,
    size: 10,
    modifiedMs: null,
    extension,
    ...overrides,
  }
}

function makeDisk(
  version: string,
  content = 'disk content',
  overrides: Partial<FileReadResult> = {},
): FileReadResult {
  return {
    content,
    size: content.length,
    modifiedMs: null,
    binary: false,
    tooLarge: false,
    version,
    ...overrides,
  }
}

let ctx: Context
let workspace: FakeWorkspace
let fileHandlers: FakeFileHandlers
let service: TabService

beforeEach(() => {
  mockedReadTextFile.mockReset()
  mockedWriteTextFile.mockReset()
  mockedConfirmAction.mockReset()
  mockedReadTextFile.mockResolvedValue(makeDisk('v1'))
  mockedWriteTextFile.mockResolvedValue({ conflict: false, version: 'v2', size: 0 })
  mockedConfirmAction.mockResolvedValue(false)

  workspace = new FakeWorkspace()
  fileHandlers = new FakeFileHandlers()
  ctx = new Context()
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide
  provide.call(ctx, 'workspace', workspace)
  provide.call(ctx, 'fileHandlers', fileHandlers)
  service = new TabService(ctx)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

function openTextTab(root: string, relativePath = 'src/app.ts'): { entry: DirEntry; id: string } {
  const entry = makeEntry(root, relativePath)
  const id = service.openFile(root, entry)
  if (!id) throw new Error('failed to open tab')
  return { entry, id }
}

describe('TabService.openFile and openCustom', () => {
  it('rejects directories and unresolved handlers', () => {
    const root = '/project'
    expect(service.openFile(root, makeEntry(root, 'src', { isDir: true }))).toBeNull()
    expect(service.openFile(root, makeEntry(root, 'data.unknown'))).toBeNull()
    expect(service.getSnapshot().tabs).toEqual([])
  })

  it('opens a file tab and deduplicates by path', () => {
    const root = '/project'
    workspace.emitActive(root)
    const entry = makeEntry(root, 'src/app.ts', { size: 42 })
    const id = service.openFile(root, entry)
    expect(id).toBe(entry.path)

    expect(service.getSnapshot().tabs).toHaveLength(1)
    expect(service.getActiveTab()).toMatchObject({
      id: entry.path,
      root,
      path: entry.path,
      relativePath: 'src/app.ts',
      name: 'app.ts',
      extension: 'ts',
      handlerId: 'text',
      mode: 'view',
      dirty: false,
      size: 42,
      kind: 'file',
      externalChange: false,
      externalRevision: 0,
    })

    const second = openTextTab(root, 'src/other.ts')
    expect(service.getActiveTab()?.id).toBe(second.id)

    expect(service.openFile(root, entry)).toBe(id)
    expect(service.getSnapshot().tabs).toHaveLength(2)
    expect(service.getActiveTab()?.id).toBe(id)
  })

  it('opens custom tabs with defaults and explicit options, deduplicating by id', () => {
    const root = '/project'
    workspace.emitActive(root)

    const defaultId = service.openCustom({
      id: 'custom-default',
      root,
      handlerId: 'custom',
      path: `${root}/custom-a`,
      relativePath: 'custom-a',
      name: 'Custom A',
      kind: 'custom',
    })
    expect(defaultId).toBe('custom-default')
    expect(service.getActiveTab()).toMatchObject({
      id: 'custom-default',
      extension: null,
      mode: 'view',
      dirty: false,
      size: 0,
      kind: 'custom',
    })

    const explicitId = service.openCustom({
      id: 'custom-explicit',
      root,
      handlerId: 'custom',
      path: `${root}/custom-b`,
      relativePath: 'custom-b',
      name: 'Custom B',
      extension: 'bin',
      kind: 'diff',
      meta: { side: 'original' },
      badge: 'WT',
      badgeTone: 'info',
      tooltip: 'Working tree diff',
      size: 99,
      mode: 'edit',
    })
    expect(explicitId).toBe('custom-explicit')
    expect(service.getActiveTab()).toMatchObject({
      id: 'custom-explicit',
      extension: 'bin',
      kind: 'diff',
      meta: { side: 'original' },
      badge: 'WT',
      badgeTone: 'info',
      tooltip: 'Working tree diff',
      size: 99,
      mode: 'edit',
    })

    const listener = vi.fn()
    service.subscribe(listener)
    expect(
      service.openCustom({
        id: 'custom-default',
        root,
        handlerId: 'custom',
        path: `${root}/custom-a`,
        relativePath: 'custom-a',
        name: 'Custom A',
        kind: 'custom',
      }),
    ).toBe('custom-default')
    expect(service.getActiveTab()?.id).toBe('custom-default')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('closes tabs and activates a neighbor, respecting dirty confirmation', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const first = openTextTab(root, 'src/a.ts')
    const second = openTextTab(root, 'src/b.ts')
    service.setDraft(second.id, 'draft')
    service.setDirty(second.id, true)

    mockedConfirmAction.mockResolvedValueOnce(false)
    await expect(service.closeTab(second.id, false, root)).resolves.toBe(false)
    expect(service.getTab(second.id, root)).toBeDefined()

    mockedConfirmAction.mockResolvedValueOnce(true)
    await expect(service.closeTab(second.id, false, root)).resolves.toBe(true)
    expect(service.getTab(second.id, root)).toBeUndefined()
    expect(service.getSnapshot().activeTabId).toBe(first.id)

    await expect(service.closeTab(first.id, true, root)).resolves.toBe(true)
    expect(service.getSnapshot().tabs).toEqual([])
    expect(service.getSnapshot().activeTabId).toBeNull()
    await expect(service.closeTab('missing', true, root)).resolves.toBe(false)
  })
})

describe('TabService active tab and modes', () => {
  it('sets the active tab and ignores unknown ids', () => {
    const root = '/project'
    workspace.emitActive(root)
    const first = openTextTab(root, 'src/a.ts')
    const second = openTextTab(root, 'src/b.ts')
    expect(service.getSnapshot().activeTabId).toBe(second.id)

    service.setActive(first.id, root)
    expect(service.getSnapshot().activeTabId).toBe(first.id)

    const listener = vi.fn()
    service.subscribe(listener)
    service.setActive(first.id, root)
    service.setActive('missing', root)
    expect(listener).not.toHaveBeenCalled()
  })

  it('toggles modes only when the handler allows editing', () => {
    const root = '/project'
    workspace.emitActive(root)
    const editable = openTextTab(root, 'src/app.ts')
    service.setMode(editable.id, 'view', root)
    service.setMode(editable.id, 'edit', root)
    expect(service.getTab(editable.id, root)?.mode).toBe('edit')
    service.setMode(editable.id, 'view', root)
    expect(service.getTab(editable.id, root)?.mode).toBe('view')

    service.toggleMode(editable.id, root)
    expect(service.getTab(editable.id, root)?.mode).toBe('edit')
    service.toggleMode(editable.id, root)
    expect(service.getTab(editable.id, root)?.mode).toBe('view')

    service.toggleMode('missing', root)
    expect(service.getTab('missing', root)).toBeUndefined()

    const readonlyEntry = makeEntry(root, 'src/data.bin')
    const readonlyId = service.openFile(root, readonlyEntry)
    expect(readonlyId).not.toBeNull()
    expect(service.getTab(readonlyId!, root)?.handlerId).toBe('readonly')

    service.setMode(readonlyId!, 'edit', root)
    expect(service.getTab(readonlyId!, root)?.mode).toBe('view')
    service.toggleMode(readonlyId!, root)
    expect(service.getTab(readonlyId!, root)?.mode).toBe('view')

    service.setActive(editable.id, root)
    service.toggleActiveMode()
    expect(service.getTab(editable.id, root)?.mode).toBe('edit')
  })
})

describe('TabService selection providers', () => {
  const selection = (text: string) => ({
    startLine: 2,
    endLine: 3,
    column: 5,
    hasSelection: text.length > 0,
    getText: () => text,
  })

  it('registers and reads selections for the active tab or an explicit id/root', () => {
    const rootA = '/a'
    const rootB = '/b'
    workspace.emitActive(rootA)
    const a = openTextTab(rootA, 'src/a.ts')
    workspace.emitActive(rootB)
    const b = openTextTab(rootB, 'src/b.ts')

    const providerA: SelectionProvider = () => selection('selection A')
    const providerB: SelectionProvider = () => selection('selection B')
    const expectSelection = (
      actual: ReturnType<TabService['getSelection']>,
      text: string,
    ): void => {
      expect(actual).toMatchObject({ startLine: 2, endLine: 3, column: 5, hasSelection: true })
      expect(actual?.getText()).toBe(text)
    }

    service.setSelectionProvider(a.id, providerA, rootA)
    service.setSelectionProvider(b.id, providerB, rootB)

    expectSelection(service.getSelection(undefined, rootB), 'selection B')
    expectSelection(service.getSelection(a.id, rootA), 'selection A')
    expectSelection(service.getSelection(b.id), 'selection B')
    expectSelection(service.getSelection(), 'selection B')

    workspace.emitActive(rootA)
    expectSelection(service.getSelection(), 'selection A')

    service.setSelectionProvider(b.id, () => null, rootB)
    expect(service.getSelection(b.id, rootB)).toBeNull()

    service.setSelectionProvider(b.id, () => {
      throw new Error('provider failed')
    }, rootB)
    expect(service.getSelection(b.id, rootB)).toBeNull()

    service.setSelectionProvider(b.id, null, rootB)
    expect(service.getSelection(b.id, rootB)).toBeNull()
    service.setSelectionProvider('missing', providerB, rootB)
    expect(service.getSelection('missing', rootB)).toBeNull()
    expectSelection(service.getSelection(), 'selection A')
  })

  it('clears selection providers on tab close and project close', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const entry = makeEntry(root, 'src/app.ts')
    const id = service.openFile(root, entry)!
    service.setSelectionProvider(id, () => selection('live'), root)
    expect(service.getSelection()?.getText()).toBe('live')

    await service.closeTab(id, true, root)
    expect(service.getSelection(id, root)).toBeNull()

    const reopened = service.openFile(root, entry)!
    expect(service.getSelection(reopened, root)).toBeNull()

    service.setSelectionProvider(reopened, () => selection('reopened'), root)
    expect(service.getSelection(reopened, root)?.getText()).toBe('reopened')

    workspace.emitClose(root)
    workspace.emitActive(root)
    const again = service.openFile(root, entry)!
    expect(service.getSelection(again, root)).toBeNull()
  })
})

describe('TabService reveal handlers and pending reveals', () => {
  it('calls a mounted reveal handler immediately and clears pending state', () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    const handler = vi.fn()
    service.setRevealHandler(id, handler, root)

    service.revealLine(id, 2, 5, root)
    expect(handler).toHaveBeenCalledWith(2, 5)
    expect(service.consumePendingReveal(id, root)).toBeNull()

    service.revealLine(id, 7, undefined, root)
    expect(handler).toHaveBeenLastCalledWith(7, undefined)
  })

  it('queues reveals when no handler is mounted and consumes them once', () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    const listener = vi.fn()
    service.subscribe(listener)

    service.revealLine(id, 10, 12, root)
    expect(service.consumePendingReveal(id, root)).toEqual({ startLine: 10, endLine: 12 })
    expect(service.consumePendingReveal(id, root)).toBeNull()
    expect(listener).not.toHaveBeenCalled()

    service.revealLine(id, 3, undefined, root)
    service.revealLine(id, 4, 6, root)
    expect(service.consumePendingReveal(id, root)).toEqual({ startLine: 4, endLine: 6 })

    service.revealLine(id, 9, undefined, root)
    const handler = vi.fn()
    service.setRevealHandler(id, handler, root)
    service.revealLine(id, 1, 2, root)
    expect(handler).toHaveBeenCalledWith(1, 2)
    expect(service.consumePendingReveal(id, root)).toBeNull()

    service.setRevealHandler(id, null, root)
    service.revealLine(id, 11, undefined, root)
    expect(service.consumePendingReveal(id, root)).toEqual({ startLine: 11, endLine: undefined })
    expect(service.consumePendingReveal('missing', root)).toBeNull()
  })

  it('catches errors from reveal handlers', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setRevealHandler(id, () => {
      throw new Error('reveal failed')
    }, root)
    expect(() => service.revealLine(id, 1, undefined, root)).not.toThrow()
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })

  it('clears pending reveals and handlers on tab close and project close', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { entry, id } = openTextTab(root)
    service.revealLine(id, 8, 9, root)
    await service.closeTab(id, true, root)
    expect(service.consumePendingReveal(id, root)).toBeNull()

    const reopened = service.openFile(root, entry)!
    service.revealLine(reopened, 5, undefined, root)
    workspace.emitClose(root)
    workspace.emitActive(root)
    expect(service.consumePendingReveal(reopened, root)).toBeNull()
    const again = service.openFile(root, entry)!
    expect(service.consumePendingReveal(again, root)).toBeNull()
  })
})

describe('TabService.showNotice', () => {
  it('sets a notice and auto-clears it after the timeout', () => {
    vi.useFakeTimers()
    service.showNotice('Saved', 1000)
    expect(service.getSnapshot().notice).toBe('Saved')
    vi.advanceTimersByTime(999)
    expect(service.getSnapshot().notice).toBe('Saved')
    vi.advanceTimersByTime(1)
    expect(service.getSnapshot().notice).toBeNull()
  })

  it('uses the default duration and replaces earlier notices and timers', () => {
    vi.useFakeTimers()
    service.showNotice('Default')
    vi.advanceTimersByTime(2399)
    expect(service.getSnapshot().notice).toBe('Default')
    vi.advanceTimersByTime(1)
    expect(service.getSnapshot().notice).toBeNull()

    service.showNotice('First', 1000)
    vi.advanceTimersByTime(500)
    service.showNotice('Second', 2000)
    vi.advanceTimersByTime(1000)
    expect(service.getSnapshot().notice).toBe('Second')
    vi.advanceTimersByTime(999)
    expect(service.getSnapshot().notice).toBe('Second')
    vi.advanceTimersByTime(1)
    expect(service.getSnapshot().notice).toBeNull()
  })
})

describe('TabService external changes', () => {
  it('bumps externalRevision for a clean tab and ignores unrelated paths', () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    expect(service.getTab(id, root)?.externalRevision).toBe(0)

    workspace.emitChange(root, [`${root}/src/app.ts`])
    expect(service.getTab(id, root)).toMatchObject({
      externalRevision: 1,
      externalChange: false,
      content: 'v1 content',
      version: 'v1',
    })

    workspace.emitChange(root, [`${root}/src/other.ts`])
    workspace.emitChange('/other-project', [`${root}/src/app.ts`])
    expect(service.getTab(id, root)?.externalRevision).toBe(1)

    workspace.emitChange(root, [`${root}/src/app.ts`])
    expect(service.getTab(id, root)?.externalRevision).toBe(2)
  })

  it('raises externalChange for a dirty tab without discarding its draft or content', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'my unsaved draft', root)
    service.setDirty(id, true, root)

    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk changed'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()

    expect(mockedReadTextFile).toHaveBeenCalledWith(root, `${root}/src/app.ts`)
    expect(service.getTab(id, root)).toMatchObject({
      externalChange: true,
      dirty: true,
      content: 'v1 content',
      version: 'v1',
    })
    expect(service.getDraft(id, root)).toBe('my unsaved draft')
  })

  it('clears externalChange when compareWithDisk finds the tab version on disk', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'my unsaved draft', root)
    service.setDirty(id, true, root)

    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk changed'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(service.getTab(id, root)?.externalChange).toBe(true)

    mockedReadTextFile.mockResolvedValue(makeDisk('v1', 'v1 content'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(service.getTab(id, root)).toMatchObject({
      externalChange: false,
      dirty: true,
      content: 'v1 content',
      version: 'v1',
    })
    expect(service.getDraft(id, root)).toBe('my unsaved draft')

    const listener = vi.fn()
    service.subscribe(listener)
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(listener).not.toHaveBeenCalled()
  })

  it('does not reopen externalChange after a failed disk read', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'draft', root)
    service.setDirty(id, true, root)

    mockedReadTextFile.mockRejectedValue(new Error('deleted'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(service.getTab(id, root)?.externalChange).toBe(true)
  })

  it('reloadTab clears drafts, dirty, and externalChange while bumping externalRevision', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'draft', root)
    service.setDirty(id, true, root)
    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk changed'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(service.getTab(id, root)).toMatchObject({
      dirty: true,
      externalChange: true,
      externalRevision: 0,
    })

    service.reloadTab(id, root)
    expect(service.getTab(id, root)).toMatchObject({
      dirty: false,
      externalChange: false,
      externalRevision: 1,
    })
    expect(service.getDraft(id, root)).toBeUndefined()

    const customId = service.openCustom({
      id: 'custom-tab',
      root,
      handlerId: 'custom',
      path: `${root}/custom`,
      relativePath: 'custom',
      name: 'custom',
      kind: 'custom',
    })
    service.setDraft(customId, 'keep', root)
    service.reloadTab(customId, root)
    expect(service.getDraft(customId, root)).toBe('keep')
  })

  it('dismissExternalChange rebases onto disk and clears dirty when the draft matches disk', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'same content', root)
    service.setDirty(id, true, root)
    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk v2'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()
    expect(service.getTab(id, root)?.externalChange).toBe(true)

    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'same content'))
    await service.dismissExternalChange(id, root)
    expect(service.getTab(id, root)).toMatchObject({
      content: 'same content',
      size: 'same content'.length,
      version: 'v2',
      dirty: false,
      externalChange: false,
    })
    expect(service.getDraft(id, root)).toBeUndefined()
  })

  it('dismissExternalChange keeps dirty when the draft differs from disk', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'local edit', root)
    service.setDirty(id, true, root)
    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk v2'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()

    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk v2'))
    await service.dismissExternalChange(id, root)
    expect(service.getTab(id, root)).toMatchObject({
      content: 'disk v2',
      version: 'v2',
      dirty: true,
      externalChange: false,
    })
    expect(service.getDraft(id, root)).toBe('local edit')
  })

  it('dismissExternalChange handles unreadable or binary disk and missing externalChange', async () => {
    const root = '/project'
    workspace.emitActive(root)
    const { id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'v1 content'), root)
    service.setDraft(id, 'draft', root)
    service.setDirty(id, true, root)
    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'disk v2'))
    workspace.emitChange(root, [`${root}/src/app.ts`])
    await flushMicrotasks()

    mockedReadTextFile.mockResolvedValue(makeDisk('v2', 'binary', { binary: true }))
    await service.dismissExternalChange(id, root)
    expect(service.getTab(id, root)).toMatchObject({
      externalChange: false,
      dirty: true,
      content: 'v1 content',
      version: 'v1',
    })
    expect(service.getDraft(id, root)).toBe('draft')

    mockedReadTextFile.mockClear()
    await service.dismissExternalChange(id, root)
    expect(mockedReadTextFile).not.toHaveBeenCalled()
  })
})

describe('TabService.saveTab conflicts', () => {
  async function dirtyTab(root = '/project') {
    workspace.emitActive(root)
    const { entry, id } = openTextTab(root)
    service.setLoadedContent(id, makeDisk('v1', 'original'), root)
    service.setDraft(id, 'new content', root)
    service.setDirty(id, true, root)
    return { entry, id, root }
  }

  it('refuses to overwrite when the user cancels the conflict dialog', async () => {
    const { id, root } = await dirtyTab()
    mockedWriteTextFile.mockResolvedValueOnce({ conflict: true, version: 'disk-v2', size: 50 })
    mockedConfirmAction.mockResolvedValueOnce(false)

    await expect(service.saveTab(id, root)).resolves.toBe(false)
    expect(mockedWriteTextFile).toHaveBeenCalledTimes(1)
    expect(mockedWriteTextFile).toHaveBeenCalledWith(
      root,
      `${root}/src/app.ts`,
      'new content',
      'v1',
    )
    expect(mockedConfirmAction).toHaveBeenCalledTimes(1)
    expect(String(mockedConfirmAction.mock.calls[0]?.[0])).toContain('app.ts')
    expect(mockedConfirmAction.mock.calls[0]?.[1]).toMatchObject({
      title: 'File Changed on Disk',
      danger: true,
      okLabel: 'Overwrite',
    })
    expect(service.getTab(id, root)).toMatchObject({
      dirty: true,
      externalChange: true,
      content: 'original',
      version: 'v1',
    })
    expect(service.getDraft(id, root)).toBe('new content')
  })

  it('overwrites after confirmation using the updated conflict version', async () => {
    const { id, root } = await dirtyTab()
    mockedWriteTextFile
      .mockResolvedValueOnce({ conflict: true, version: 'disk-v2', size: 50 })
      .mockResolvedValueOnce({ conflict: false, version: 'v3', size: 11 })
    mockedConfirmAction.mockResolvedValueOnce(true)

    await expect(service.saveTab(id, root)).resolves.toBe(true)
    expect(mockedWriteTextFile).toHaveBeenCalledTimes(2)
    expect(mockedWriteTextFile.mock.calls[0]).toEqual([
      root,
      `${root}/src/app.ts`,
      'new content',
      'v1',
    ])
    expect(mockedWriteTextFile.mock.calls[1]).toEqual([
      root,
      `${root}/src/app.ts`,
      'new content',
      'disk-v2',
    ])
    expect(mockedConfirmAction).toHaveBeenCalledTimes(1)
    expect(service.getTab(id, root)).toMatchObject({
      content: 'new content',
      dirty: false,
      externalChange: false,
      size: 11,
      version: 'v3',
    })
    expect(service.getDraft(id, root)).toBeUndefined()
    expect(service.getSnapshot().saveError).toBeNull()
    expect(service.getSnapshot().lastSavedAt).toEqual(expect.any(Number))
  })

  it('reports write errors through saveError and does not write clean tabs', async () => {
    const { id, root } = await dirtyTab()
    mockedWriteTextFile.mockRejectedValueOnce(new Error('disk full'))
    await expect(service.saveTab(id, root)).resolves.toBe(false)
    expect(service.getSnapshot().saveError).toBe('disk full')
    expect(service.getTab(id, root)?.dirty).toBe(true)

    service.clearSaveError()
    expect(service.getSnapshot().saveError).toBeNull()

    service.reloadTab(id, root)
    mockedWriteTextFile.mockClear()
    await expect(service.saveTab(id, root)).resolves.toBe(false)
    expect(mockedWriteTextFile).not.toHaveBeenCalled()
    await expect(service.saveTab('missing', root)).resolves.toBe(false)
  })
})

describe('TabService multi-project isolation', () => {
  it('closing project A leaves project B tabs, drafts, selection providers, and pending reveals intact', async () => {
    const rootA = '/project-a'
    const rootB = '/project-b'
    workspace.emitActive(rootA)
    const a = openTextTab(rootA, 'src/a.ts')
    service.setDraft(a.id, 'draft A', rootA)
    service.setDirty(a.id, true, rootA)
    service.setSelectionProvider(a.id, () => ({
      startLine: 1,
      endLine: 1,
      column: 1,
      hasSelection: true,
      getText: () => 'selection A',
    }), rootA)
    service.revealLine(a.id, 5, 6, rootA)

    workspace.emitActive(rootB)
    const b = openTextTab(rootB, 'src/b.ts')
    service.setDraft(b.id, 'draft B', rootB)
    service.setDirty(b.id, true, rootB)
    const providerB: SelectionProvider = () => ({
      startLine: 3,
      endLine: 4,
      column: 2,
      hasSelection: true,
      getText: () => 'selection B',
    })
    service.setSelectionProvider(b.id, providerB, rootB)
    service.revealLine(b.id, 8, 9, rootB)

    workspace.emitClose(rootA)

    expect(service.getTab(a.id, rootA)).toBeUndefined()
    expect(service.getDraft(a.id, rootA)).toBeUndefined()
    expect(service.getSelection(a.id, rootA)).toBeNull()
    expect(service.consumePendingReveal(a.id, rootA)).toBeNull()

    expect(service.getTab(b.id, rootB)).toMatchObject({ dirty: true, path: `${rootB}/src/b.ts` })
    expect(service.getDraft(b.id, rootB)).toBe('draft B')
    const selectionB = service.getSelection(b.id, rootB)
    expect(selectionB).toMatchObject({
      startLine: 3,
      endLine: 4,
      column: 2,
      hasSelection: true,
    })
    expect(selectionB?.getText()).toBe('selection B')
    expect(service.consumePendingReveal(b.id, rootB)).toEqual({ startLine: 8, endLine: 9 })
    expect(service.getSnapshot()).toMatchObject({
      root: rootB,
      activeTabId: b.id,
      tabs: [expect.objectContaining({ id: b.id })],
    })
    expect(service.getSnapshot().dirtyCounts.get(rootA)).toBeUndefined()
    expect(service.getSnapshot().dirtyCounts.get(rootB)).toBe(1)
  })
})

describe('TabService split panes', () => {
  beforeEach(() => {
    workspace.emitActive('/repo')
  })

  it('duplicates the active tab when splitting and closes shared tab without prompting', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    service.setDraft(a.id, 'unsaved', '/repo')
    service.setDirty(a.id, true, '/repo')

    const rightPaneId = service.splitPane('horizontal')
    expect(rightPaneId).not.toBeNull()
    const afterSplit = service.getSnapshot()
    expect(afterSplit.panes).toHaveLength(2)
    expect(afterSplit.activePaneId).toBe(rightPaneId)
    expect(afterSplit.layout.type).toBe('split')
    expect(afterSplit.panes[0].tabs.map((t) => t.id)).toEqual([a.id])
    expect(afterSplit.panes[1].tabs.map((t) => t.id)).toEqual([a.id])

    // Closing the duplicate in the second pane must not prompt or drop the draft.
    const closed = await service.closeTab(a.id, false, '/repo', rightPaneId!)
    expect(closed).toBe(true)
    expect(mockedConfirmAction).not.toHaveBeenCalled()
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().activeTabId).toBe(a.id)
    expect(service.getDraft(a.id, '/repo')).toBe('unsaved')
    expect(service.getTab(a.id, '/repo')?.dirty).toBe(true)
  })

  it('keeps independent Read/Edit modes and selection providers per pane', () => {
    const a = openTextTab('/repo', 'docs/note.md')
    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal')!

    service.setMode(a.id, 'edit', '/repo', rightPaneId)
    const snap = service.getSnapshot()
    expect(snap.panes[0].tabs[0].mode).toBe('view')
    expect(snap.panes[1].tabs[0].mode).toBe('edit')
    expect(service.getActiveTab()?.mode).toBe('edit')

    service.setSelectionProvider(
      a.id,
      () => ({ startLine: 1, endLine: 2, hasSelection: false, getText: () => '' }),
      '/repo',
      leftPaneId,
    )
    service.setSelectionProvider(
      a.id,
      () => ({ startLine: 10, endLine: 12, hasSelection: true, getText: () => 'right' }),
      '/repo',
      rightPaneId,
    )
    expect(service.getSelection(a.id, '/repo')?.startLine).toBe(10)

    service.focusPane(leftPaneId)
    expect(service.getActiveTab()?.mode).toBe('view')
    expect(service.getSelection(a.id, '/repo')?.startLine).toBe(1)
  })

  it('emits live draft changes to listeners with sourcePaneId', () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const seen: Array<{ tabId: string; text: string; sourcePaneId?: string }> = []
    const off = service.onDraftChange((payload) => {
      seen.push({ tabId: payload.tabId, text: payload.text, sourcePaneId: payload.sourcePaneId })
    })
    service.setDraft(a.id, 'hello', '/repo', 'pane-1')
    off()
    service.setDraft(a.id, 'world', '/repo', 'pane-1')

    expect(seen).toEqual([{ tabId: a.id, text: 'hello', sourcePaneId: 'pane-1' }])
  })

  it('reorders tabs, moves across panes, splits on drop, and collapses empty source panes', () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    const leftPaneId = service.getSnapshot().activePaneId

    // Reorder b before a in the same pane.
    service.moveTabToPane(b.id, leftPaneId, { sourcePaneId: leftPaneId, targetIndex: 0 })
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([b.id, a.id])

    // Split by dragging a to the right edge of leftPaneId.
    service.moveTabToPane(a.id, leftPaneId, {
      sourcePaneId: leftPaneId,
      splitDirection: 'horizontal',
      splitSide: 'second',
    })
    const splitSnap = service.getSnapshot()
    expect(splitSnap.panes).toHaveLength(2)
    expect(splitSnap.panes[0].tabs.map((t) => t.id)).toEqual([b.id])
    expect(splitSnap.panes[1].tabs.map((t) => t.id)).toEqual([a.id])

    // Moving the sole tab back collapses the second pane.
    const rightPaneId = splitSnap.panes[1].id
    service.moveTabToPane(a.id, leftPaneId, { sourcePaneId: rightPaneId, targetIndex: 1 })
    const collapsed = service.getSnapshot()
    expect(collapsed.panes).toHaveLength(1)
    expect(collapsed.panes[0].tabs.map((t) => t.id)).toEqual([b.id, a.id])
  })

  it('prompts once when closing a pane with unique dirty tabs, and skips prompt for shared dirty tabs', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    service.setDraft(a.id, 'dirty a', '/repo')
    service.setDirty(a.id, true, '/repo')
    service.setDraft(b.id, 'dirty b', '/repo')
    service.setDirty(b.id, true, '/repo')

    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: b.id, mode: 'move' })!

    mockedConfirmAction.mockResolvedValueOnce(false)
    expect(await service.closePane(rightPaneId)).toBe(false)
    expect(service.getSnapshot().panes).toHaveLength(2)

    mockedConfirmAction.mockResolvedValueOnce(true)
    expect(await service.closePane(rightPaneId)).toBe(true)
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().activePaneId).toBe(leftPaneId)
    expect(service.getTab(b.id, '/repo')).toBeUndefined()
    expect(service.getTab(a.id, '/repo')?.dirty).toBe(true)

    // Duplicate a into a new pane and close it -> no prompt.
    mockedConfirmAction.mockClear()
    const dupPaneId = service.splitPane('vertical')!
    expect(await service.closePane(dupPaneId)).toBe(true)
    expect(mockedConfirmAction).not.toHaveBeenCalled()
    expect(service.getTab(a.id, '/repo')?.dirty).toBe(true)
  })

  it('resyncs base tab.mode when a shared tab collapses back to one pane', async () => {
    const a = openTextTab('/repo', 'docs/readme.md')
    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal')!

    service.setMode(a.id, 'edit', '/repo', rightPaneId)
    expect(service.getSnapshot().panes[0].tabs[0].mode).toBe('view')
    expect(service.getSnapshot().panes[1].tabs[0].mode).toBe('edit')

    // Closing left pane leaves right pane (edit) as sole holder -> base tab.mode syncs to edit.
    await service.closeTab(a.id, false, '/repo', leftPaneId)
    expect(service.getTab(a.id, '/repo')?.mode).toBe('edit')
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getActiveTab()?.mode).toBe('edit')
  })

  it('re-validates state in closeOthers after async confirm and ignores stale sourcePaneId', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    service.setDraft(b.id, 'dirty b', '/repo')
    service.setDirty(b.id, true, '/repo')

    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: b.id, mode: 'move' })!

    // Passing a wrong sourcePaneId should still resolve the actual holder cleanly.
    service.moveTabToPane(b.id, leftPaneId, { sourcePaneId: leftPaneId, targetIndex: 1 })
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([a.id, b.id])

    // If the project closes while closeOthers awaits confirmation, it must not throw or resurrect state.
    mockedConfirmAction.mockImplementationOnce(async () => {
      workspace.emitClose('/repo')
      return true
    })
    await service.closeOthers(a.id, '/repo', leftPaneId)
    expect(service.getTab(a.id, '/repo')).toBeUndefined()
    expect(service.getTab(b.id, '/repo')).toBeUndefined()
    expect(rightPaneId).not.toBe(leftPaneId)
  })

  it('scopes pending reveals per pane and cycles focus with focusAdjacentPane', () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal')!

    service.revealLine(a.id, 42, 44, '/repo', rightPaneId)
    expect(service.consumePendingReveal(a.id, '/repo', leftPaneId)).toBeNull()
    expect(service.consumePendingReveal(a.id, '/repo', rightPaneId)).toEqual({
      startLine: 42,
      endLine: 44,
    })

    expect(service.getSnapshot().activePaneId).toBe(rightPaneId)
    service.focusAdjacentPane(1)
    expect(service.getSnapshot().activePaneId).toBe(leftPaneId)
    service.focusAdjacentPane(-1)
    expect(service.getSnapshot().activePaneId).toBe(rightPaneId)
  })

  it('closes tabs to the left and right within the target pane and preserves dirty prompts', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    const c = openTextTab('/repo', 'src/c.ts')
    const d = openTextTab('/repo', 'src/d.ts')
    const paneId = service.getSnapshot().activePaneId

    service.setDraft(a.id, 'dirty a', '/repo')
    service.setDirty(a.id, true, '/repo')
    service.setDraft(d.id, 'dirty d', '/repo')
    service.setDirty(d.id, true, '/repo')

    mockedConfirmAction.mockResolvedValueOnce(false)
    await service.closeLeft(c.id, '/repo', paneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([a.id, b.id, c.id, d.id])

    mockedConfirmAction.mockResolvedValueOnce(true)
    await service.closeLeft(c.id, '/repo', paneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([c.id, d.id])

    mockedConfirmAction.mockResolvedValueOnce(true)
    await service.closeRight(c.id, '/repo', paneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([c.id])
  })

  it('closes all tabs in a pane without prompting for shared dirty tabs and collapses empty split panes', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    service.setDraft(a.id, 'dirty a', '/repo')
    service.setDirty(a.id, true, '/repo')

    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: a.id, mode: 'duplicate' })!

    mockedConfirmAction.mockClear()
    await service.closeAll('/repo', rightPaneId)
    expect(mockedConfirmAction).not.toHaveBeenCalled()
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().activePaneId).toBe(leftPaneId)
    expect(service.getTab(a.id, '/repo')?.dirty).toBe(true)

    mockedConfirmAction.mockResolvedValueOnce(false)
    await service.closeAll('/repo', leftPaneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([a.id, b.id])

    mockedConfirmAction.mockResolvedValueOnce(true)
    await service.closeAll('/repo', leftPaneId)
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().panes[0].tabs).toEqual([])
    expect(service.getSnapshot().tabs).toEqual([])
  })

  it('ignores stale or deleted paneId in closeOthers, closeLeft, and closeRight', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    const c = openTextTab('/repo', 'src/c.ts')
    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: b.id, mode: 'move' })!

    await service.closeOthers(b.id, '/repo', 'deleted-pane')
    await service.closeLeft(b.id, '/repo', leftPaneId)
    await service.closeRight(b.id, '/repo', leftPaneId)

    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([a.id, c.id])
    expect(service.getSnapshot().panes[1].tabs.map((t) => t.id)).toEqual([b.id])
    expect(rightPaneId).not.toBe(leftPaneId)
  })

  it('skips confirm for shared dirty tabs in closeLeft/closeRight and protects tabs added or dirtied mid-prompt', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    const c = openTextTab('/repo', 'src/c.ts')
    service.setDraft(a.id, 'dirty a', '/repo')
    service.setDirty(a.id, true, '/repo')

    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: a.id, mode: 'duplicate' })!

    // Shared dirty tab `a` is kept in right pane, so closeLeft in left pane must not prompt.
    mockedConfirmAction.mockClear()
    await service.closeLeft(b.id, '/repo', leftPaneId)
    expect(mockedConfirmAction).not.toHaveBeenCalled()
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([b.id, c.id])
    expect(service.getSnapshot().panes[1].tabs.map((t) => t.id)).toEqual([a.id])
    expect(service.getTab(a.id, '/repo')?.dirty).toBe(true)

    // Move `a` back to left pane; while confirming closeRight(b), `c` stays dirty (approved)
    // while a newly opened tab `d` in the left pane must NOT be silently closed.
    service.setDraft(c.id, 'dirty c', '/repo')
    service.setDirty(c.id, true, '/repo')
    let newlyOpenedId = ''
    mockedConfirmAction.mockImplementationOnce(async () => {
      newlyOpenedId = service.openFile('/repo', makeEntry('/repo', 'src/d.ts'), leftPaneId)!
      return true
    })
    await service.closeRight(b.id, '/repo', leftPaneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([b.id, newlyOpenedId])

    // A clean tab that turns dirty while the dialog is open must also be kept.
    const eId = service.openFile('/repo', makeEntry('/repo', 'src/e.ts'), leftPaneId)!
    const fId = service.openFile('/repo', makeEntry('/repo', 'src/f.ts'), leftPaneId)!
    service.setDraft(eId, 'dirty e', '/repo')
    service.setDirty(eId, true, '/repo')
    mockedConfirmAction.mockImplementationOnce(async () => {
      service.setDraft(fId, 'dirty f mid-prompt', '/repo')
      service.setDirty(fId, true, '/repo')
      return true
    })
    await service.closeRight(b.id, '/repo', leftPaneId)
    expect(service.getSnapshot().panes[0].tabs.map((t) => t.id)).toEqual([b.id, fId])
    expect(service.getTab(fId, '/repo')?.dirty).toBe(true)
    expect(rightPaneId).not.toBe(leftPaneId)
  })

  it('closes all tabs across all panes when paneId is omitted in closeAll', async () => {
    const a = openTextTab('/repo', 'src/a.ts')
    const b = openTextTab('/repo', 'src/b.ts')
    service.setDraft(a.id, 'dirty a', '/repo')
    service.setDirty(a.id, true, '/repo')
    service.splitPane('horizontal', { tabId: b.id, mode: 'move' })

    mockedConfirmAction.mockResolvedValueOnce(false)
    await service.closeAll('/repo')
    expect(service.getSnapshot().tabs.map((t) => t.id)).toEqual([a.id, b.id])

    mockedConfirmAction.mockResolvedValueOnce(true)
    await service.closeAll('/repo')
    expect(service.getSnapshot().panes).toHaveLength(1)
    expect(service.getSnapshot().tabs).toEqual([])
  })

  it('preserves per-pane modes and target order across moveTabToPane splits and drops', () => {
    const a = openTextTab('/repo', 'docs/a.md')
    const b = openTextTab('/repo', 'docs/b.md')
    const pane1 = service.getSnapshot().activePaneId

    // Split a.md into pane2: pane1 stays view, pane2 switches to edit.
    const pane2 = service.splitPane('horizontal', { tabId: a.id, mode: 'duplicate' })!
    service.setMode(a.id, 'edit', '/repo', pane2)
    expect(service.getSnapshot().panes.find((p) => p.id === pane1)?.tabs.find((t) => t.id === a.id)?.mode).toBe('view')
    expect(service.getSnapshot().panes.find((p) => p.id === pane2)?.tabs.find((t) => t.id === a.id)?.mode).toBe('edit')

    // Drag a.md (view) from pane1 to split pane2 vertically -> new pane3 must stay view.
    service.moveTabToPane(a.id, pane2, {
      sourcePaneId: pane1,
      splitDirection: 'vertical',
      splitSide: 'second',
    })
    const pane3 = service.getSnapshot().activePaneId
    expect(service.getSnapshot().panes.find((p) => p.id === pane3)?.tabs[0].mode).toBe('view')
    expect(service.getSnapshot().panes.find((p) => p.id === pane2)?.tabs[0].mode).toBe('edit')

    // Moving a.md (view) from pane3 onto pane2 keeps pane2's existing edit mode.
    service.moveTabToPane(a.id, pane2, { sourcePaneId: pane3 })
    expect(service.getSnapshot().panes.find((p) => p.id === pane2)?.tabs.find((t) => t.id === a.id)?.mode).toBe('edit')

    // Same-pane body-center drop (no targetIndex) must not reorder b.md to the end.
    const c = openTextTab('/repo', 'docs/c.md')
    service.moveTabToPane(a.id, pane1, { sourcePaneId: pane2, targetIndex: 0 })
    const leftPane = service.getSnapshot().panes.find((p) => p.id === pane1)!
    expect(leftPane.tabs.map((t) => t.id)).toEqual([a.id, b.id])
    service.moveTabToPane(a.id, pane1, { sourcePaneId: pane1 })
    expect(service.getSnapshot().panes.find((p) => p.id === pane1)?.tabs.map((t) => t.id)).toEqual([a.id, b.id])

    // Moving a duplicate tab after its own position in targetPane inserts accurately.
    const pane4 = service.splitPane('horizontal', { tabId: a.id, mode: 'duplicate' })!
    service.moveTabToPane(c.id, pane1, { sourcePaneId: pane2, targetIndex: 2 })
    // pane1 now has [a, b, c]; drop pane4's duplicate `a` at index 2 (after `b`).
    service.moveTabToPane(a.id, pane1, { sourcePaneId: pane4, targetIndex: 2 })
    expect(service.getSnapshot().panes.find((p) => p.id === pane1)?.tabs.map((t) => t.id)).toEqual([b.id, a.id, c.id])

    // Moving a non-duplicate tab (edit) into a pane without it must keep edit even when a third pane holds it as view.
    const d = openTextTab('/repo', 'docs/d.md')
    const dPane1 = service.getSnapshot().activePaneId
    const dPane2 = service.splitPane('horizontal', { paneId: dPane1, tabId: d.id, mode: 'duplicate' })!
    const dPane3 = service.splitPane('vertical', { paneId: dPane2, mode: 'empty' })!
    service.setMode(d.id, 'edit', '/repo', dPane1)
    service.setMode(d.id, 'view', '/repo', dPane2)
    service.moveTabToPane(d.id, dPane3, { sourcePaneId: dPane1 })
    expect(service.getSnapshot().panes.find((p) => p.id === dPane3)?.tabs.find((t) => t.id === d.id)?.mode).toBe('edit')
    expect(service.getSnapshot().panes.find((p) => p.id === dPane2)?.tabs.find((t) => t.id === d.id)?.mode).toBe('view')
  })

  it('never falls back to another pane selection provider or reveal handler', () => {
    const a = openTextTab('/repo', 'docs/note.md')
    const leftPaneId = service.getSnapshot().activePaneId
    const rightPaneId = service.splitPane('horizontal', { tabId: a.id, mode: 'duplicate' })!

    const leftReveal = vi.fn()
    service.setRevealHandler(a.id, leftReveal, '/repo', leftPaneId)
    service.setSelectionProvider(
      a.id,
      () => ({ startLine: 12, endLine: 14, hasSelection: true, getText: () => 'left' }),
      '/repo',
      leftPaneId,
    )

    // rightPane has no handler/provider yet: must not borrow leftPane's.
    expect(service.getSelection(a.id, '/repo', rightPaneId)).toBeNull()
    expect(service.getSelection(a.id, '/repo')).toBeNull()

    service.revealLine(a.id, 30, 32, '/repo', rightPaneId)
    expect(leftReveal).not.toHaveBeenCalled()
    expect(service.consumePendingReveal(a.id, '/repo', rightPaneId)).toEqual({
      startLine: 30,
      endLine: 32,
    })

    // Omitted paneId while active pane holds the tab without a handler must queue for active pane.
    service.revealLine(a.id, 50, 52, '/repo')
    expect(leftReveal).not.toHaveBeenCalled()
    expect(service.consumePendingReveal(a.id, '/repo', rightPaneId)).toEqual({
      startLine: 50,
      endLine: 52,
    })

    // Active pane does NOT hold the tab, holder (rightPane) has no provider: must not borrow leftPane's.
    const emptyPaneId = service.splitPane('vertical', { paneId: rightPaneId, mode: 'empty' })!
    service.focusPane(emptyPaneId)
    // Make rightPane the first non-active holder without a scoped provider while leftPane has one.
    expect(service.getSelection(a.id, '/repo', rightPaneId)).toBeNull()
    expect(service.getSelection(a.id, '/repo', emptyPaneId)).toBeNull()
  })
})
