import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { CommandService, matchesShortcut } from './commands'

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')

function stubGlobal(name: 'navigator' | 'window' | 'Element', value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  })
}

function restoreGlobal(
  name: 'navigator' | 'window' | 'Element',
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor)
  else delete (globalThis as Record<string, unknown>)[name]
}

function setPlatform(opts: { userAgent?: string; platform?: string }): void {
  stubGlobal('navigator', {
    userAgent: opts.userAgent ?? '',
    platform: opts.platform ?? '',
  })
}

function keyEvent(
  overrides: Partial<Omit<KeyboardEvent, 'target'>> & { target?: unknown } = {},
): KeyboardEvent {
  return {
    key: 's',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent
}

afterEach(() => {
  restoreGlobal('navigator', originalNavigator)
  restoreGlobal('window', originalWindow)
  restoreGlobal('Element', originalElement)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('matchesShortcut on macOS', () => {
  beforeEach(() => {
    setPlatform({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
    })
  })

  it('requires Meta for Mod', () => {
    expect(matchesShortcut('Mod+S', keyEvent({ metaKey: true, key: 's' }))).toBe(true)
    expect(matchesShortcut('Mod+S', keyEvent({ ctrlKey: true, key: 's' }))).toBe(false)
    expect(matchesShortcut('Mod+S', keyEvent({ key: 's' }))).toBe(false)
  })

  it('supports Shift and Alt modifiers', () => {
    expect(
      matchesShortcut('Mod+Shift+P', keyEvent({ metaKey: true, shiftKey: true, key: 'p' })),
    ).toBe(true)
    expect(matchesShortcut('Mod+Shift+P', keyEvent({ metaKey: true, key: 'p' }))).toBe(false)
    expect(
      matchesShortcut(
        'Mod+Alt+ArrowLeft',
        keyEvent({ metaKey: true, altKey: true, key: 'ArrowLeft' }),
      ),
    ).toBe(true)
    expect(matchesShortcut('Mod+Alt+ArrowLeft', keyEvent({ metaKey: true, key: 'ArrowLeft' }))).toBe(
      false,
    )
    expect(
      matchesShortcut('Mod+Shift+P', keyEvent({ metaKey: true, shiftKey: true, altKey: true, key: 'p' })),
    ).toBe(false)
  })

  it('rejects stray Ctrl or Meta when Mod is not requested', () => {
    expect(matchesShortcut('Shift+S', keyEvent({ shiftKey: true, key: 's' }))).toBe(true)
    expect(matchesShortcut('S', keyEvent({ key: 's' }))).toBe(true)
    expect(matchesShortcut('S', keyEvent({ metaKey: true, key: 's' }))).toBe(false)
    expect(matchesShortcut('S', keyEvent({ ctrlKey: true, key: 's' }))).toBe(false)
  })

  it('is case-insensitive for both shortcut and event key', () => {
    expect(matchesShortcut('mod+shift+p', keyEvent({ metaKey: true, shiftKey: true, key: 'P' }))).toBe(
      true,
    )
    expect(matchesShortcut('MOD+S', keyEvent({ metaKey: true, key: 'S' }))).toBe(true)
  })
})

describe('matchesShortcut on non-macOS', () => {
  beforeEach(() => {
    setPlatform({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      platform: 'Linux x86_64',
    })
  })

  it('requires Ctrl for Mod', () => {
    expect(matchesShortcut('Mod+S', keyEvent({ ctrlKey: true, key: 's' }))).toBe(true)
    expect(matchesShortcut('Mod+S', keyEvent({ metaKey: true, key: 's' }))).toBe(false)
    expect(matchesShortcut('Mod+S', keyEvent({ metaKey: true, ctrlKey: true, key: 's' }))).toBe(
      true,
    )
  })

  it('rejects stray Meta or Ctrl when Mod is not requested', () => {
    expect(matchesShortcut('Shift+S', keyEvent({ shiftKey: true, metaKey: true, key: 's' }))).toBe(
      false,
    )
    expect(matchesShortcut('Shift+S', keyEvent({ shiftKey: true, key: 's' }))).toBe(true)
    expect(matchesShortcut('S', keyEvent({ ctrlKey: true, key: 's' }))).toBe(false)
  })

  it('returns false for empty or invalid shortcuts', () => {
    expect(matchesShortcut('', keyEvent())).toBe(false)
    expect(matchesShortcut(' + ', keyEvent())).toBe(false)
  })

  it('matches without a navigator (treated as non-macOS)', () => {
    delete (globalThis as Record<string, unknown>).navigator
    expect(matchesShortcut('Mod+S', keyEvent({ ctrlKey: true, key: 's' }))).toBe(true)
  })
})

describe('CommandService', () => {
  let ctx: Context
  let service: CommandService

  beforeEach(() => {
    ctx = new Context()
    service = new CommandService(ctx)
  })

  afterEach(() => {
    // Avoid leaking shortcut listeners between tests.
    restoreGlobal('window', originalWindow)
  })

  it('registers commands and exposes a snapshot', async () => {
    const listener = vi.fn()
    const unsubscribe = service.subscribe(listener)
    const run = vi.fn()

    const dispose = service.register({
      id: 'demo.run',
      title: 'Run Demo',
      shortcut: 'Mod+S',
      run,
    })

    expect(service.get('demo.run')).toMatchObject({ id: 'demo.run', title: 'Run Demo' })
    expect(service.getSnapshot()).toEqual([
      { id: 'demo.run', title: 'Run Demo', shortcut: 'Mod+S' },
    ])
    expect(listener).toHaveBeenCalledTimes(1)

    await dispose()
    expect(service.get('demo.run')).toBeUndefined()
    expect(service.getSnapshot()).toEqual([])
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('executes a command with the host context', async () => {
    const run = vi.fn()
    service.register({ id: 'demo.execute', title: 'Execute', run })
    await service.execute('demo.execute')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(ctx)
  })

  it('disposing a replaced command does not remove the newer registration', async () => {
    const first = service.register({ id: 'demo.same', title: 'First', run: vi.fn() })
    service.register({ id: 'demo.same', title: 'Second', run: vi.fn() })
    await first()
    expect(service.get('demo.same')?.title).toBe('Second')
  })

  it('catches a throwing command without crashing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const success = vi.fn()
    service.register({
      id: 'demo.boom',
      title: 'Boom',
      run: () => {
        throw new Error('exploded')
      },
    })
    service.register({ id: 'demo.after', title: 'After', run: success })

    await expect(service.execute('demo.boom')).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('demo.boom')

    await service.execute('demo.after')
    expect(success).toHaveBeenCalledTimes(1)
  })

  it('handles unknown commands gracefully', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(service.execute('missing.command')).resolves.toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('missing.command')
  })
})

describe('CommandService terminal focus guard', () => {
  let keydownListeners: Array<(event: KeyboardEvent) => void>
  let fakeWindow: {
    addEventListener: ReturnType<typeof vi.fn>
    removeEventListener: ReturnType<typeof vi.fn>
  }
  let service: CommandService
  let runs: Record<string, ReturnType<typeof vi.fn>>

  beforeEach(() => {
    setPlatform({ userAgent: 'X11; Linux x86_64', platform: 'Linux x86_64' })
    keydownListeners = []
    runs = {}
    fakeWindow = {
      addEventListener: vi.fn((type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === 'keydown') keydownListeners.push(listener)
      }),
      removeEventListener: vi.fn(),
    }
    stubGlobal('window', fakeWindow)
    class FakeElement {
      constructor(private readonly terminal: boolean) {}
      closest(selector: string): FakeElement | null {
        return selector === '.xterm' && this.terminal ? this : null
      }
    }
    stubGlobal('Element', FakeElement)
    ;(globalThis as { FakeElement?: typeof FakeElement }).FakeElement = FakeElement

    service = new CommandService(new Context())
    const definitions: Array<{ id: string; shortcut: string }> = [
      { id: 'terminal.toggle', shortcut: 'Mod+K' },
      { id: 'settings.open', shortcut: 'Mod+J' },
      { id: 'context.copyReference', shortcut: 'Mod+C' },
      { id: 'context.copySelection', shortcut: 'Mod+Shift+C' },
      { id: 'review.addAnnotation', shortcut: 'Mod+Alt+M' },
    ]
    for (const definition of definitions) {
      const run = vi.fn()
      runs[definition.id] = run
      service.register({
        id: definition.id,
        title: definition.id,
        shortcut: definition.shortcut,
        run,
      })
    }
  })

  afterEach(() => {
    delete (globalThis as { FakeElement?: unknown }).FakeElement
  })

  function terminalTarget(): unknown {
    const FakeElement = globalThis as unknown as {
      FakeElement: new (terminal: boolean) => unknown
    }
    return new FakeElement.FakeElement(true)
  }

  function dispatch(event: KeyboardEvent): void {
    for (const listener of [...keydownListeners]) listener(event)
  }

  function commandEvent(
    key: string,
    options: { terminal: boolean; shiftKey?: boolean; altKey?: boolean },
  ): KeyboardEvent {
    const target = options.terminal ? terminalTarget() : {}
    return keyEvent({
      key,
      ctrlKey: true,
      shiftKey: options.shiftKey ?? false,
      altKey: options.altKey ?? false,
      target,
    })
  }

  it('captures a keydown listener on window', () => {
    expect(fakeWindow.addEventListener).toHaveBeenCalledWith('keydown', expect.any(Function), true)
    expect(keydownListeners).toHaveLength(1)
  })

  it('allows terminal.toggle and settings.open inside xterm', () => {
    const toggleEvent = commandEvent('k', { terminal: true })
    dispatch(toggleEvent)
    expect(runs['terminal.toggle']).toHaveBeenCalledTimes(1)
    expect(toggleEvent.preventDefault).toHaveBeenCalled()
    expect(toggleEvent.stopPropagation).toHaveBeenCalled()

    const settingsEvent = commandEvent('j', { terminal: true })
    dispatch(settingsEvent)
    expect(runs['settings.open']).toHaveBeenCalledTimes(1)
    expect(settingsEvent.preventDefault).toHaveBeenCalled()
  })

  it('does not hijack context or review commands inside xterm', () => {
    const copyRef = commandEvent('c', { terminal: true })
    dispatch(copyRef)
    expect(runs['context.copyReference']).not.toHaveBeenCalled()
    expect(copyRef.preventDefault).not.toHaveBeenCalled()

    const copySel = commandEvent('c', { terminal: true, shiftKey: true })
    dispatch(copySel)
    expect(runs['context.copySelection']).not.toHaveBeenCalled()
    expect(copySel.preventDefault).not.toHaveBeenCalled()

    const annotate = commandEvent('m', { terminal: true, altKey: true })
    dispatch(annotate)
    expect(runs['review.addAnnotation']).not.toHaveBeenCalled()
    expect(annotate.preventDefault).not.toHaveBeenCalled()
  })

  it('runs context and review commands when focus is outside the terminal', () => {
    const copyRef = commandEvent('c', { terminal: false })
    dispatch(copyRef)
    expect(runs['context.copyReference']).toHaveBeenCalledTimes(1)
    expect(copyRef.preventDefault).toHaveBeenCalled()

    const copySel = commandEvent('c', { terminal: false, shiftKey: true })
    dispatch(copySel)
    expect(runs['context.copySelection']).toHaveBeenCalledTimes(1)

    const annotate = commandEvent('m', { terminal: false, altKey: true })
    dispatch(annotate)
    expect(runs['review.addAnnotation']).toHaveBeenCalledTimes(1)
  })

  it('ignores composing, repeat, and unmatched key events', () => {
    dispatch(keyEvent({ isComposing: true, ctrlKey: true, key: 'c', target: {} }))
    dispatch(keyEvent({ repeat: true, ctrlKey: true, key: 'c', target: {} }))
    dispatch(keyEvent({ ctrlKey: true, key: 'z', target: {} }))
    expect(runs['context.copyReference']).not.toHaveBeenCalled()
  })

  it('routes to the first matching command only', () => {
    service.register({
      id: 'duplicate.copy',
      title: 'Duplicate Copy',
      shortcut: 'Mod+C',
      run: vi.fn(),
    })
    dispatch(commandEvent('c', { terminal: false }))
    expect(runs['context.copyReference']).toHaveBeenCalledTimes(1)
  })

  it('matches Mod+Shift+\\ when US keyboards report key="|" and code="Backslash"', () => {
    const splitDown = vi.fn()
    service.register({
      id: 'tabs.splitDown',
      title: 'Split Down',
      shortcut: 'Mod+Shift+\\',
      run: splitDown,
    })
    dispatch(
      keyEvent({
        ctrlKey: true,
        shiftKey: true,
        key: '|',
        code: 'Backslash',
        target: {},
      }),
    )
    expect(splitDown).toHaveBeenCalledTimes(1)
  })
})
