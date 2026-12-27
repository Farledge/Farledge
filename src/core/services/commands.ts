import { Service, type Context, type Disposable } from 'cordis'

export interface CommandDef {
  id: string
  title: string
  /** e.g. `Mod+S`, `Mod+Shift+P` (`Mod` = Cmd on macOS, Ctrl elsewhere). */
  shortcut?: string
  run(ctx: Context): void | Promise<void>
}

export interface CommandSnapshotItem {
  id: string
  title: string
  shortcut?: string
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac/i.test(navigator.userAgent) || /mac/i.test(navigator.platform ?? '')
}

/** Commands that stay active even while keyboard focus is inside xterm. */
const TERMINAL_ALLOWED_COMMANDS = new Set(['terminal.toggle', 'settings.open'])

function isInsideTerminal(event: KeyboardEvent): boolean {
  const target = event.target
  if (target instanceof Element && target.closest('.xterm')) return true
  const active = typeof document !== 'undefined' ? document.activeElement : null
  return active instanceof Element && active.closest('.xterm') !== null
}

export function matchesShortcut(shortcut: string, event: KeyboardEvent): boolean {
  const parts = shortcut
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return false
  const key = parts[parts.length - 1]
  const wantsMod = parts.includes('mod')
  const wantsShift = parts.includes('shift')
  const wantsAlt = parts.includes('alt')
  const isMac = isMacPlatform()

  if (wantsMod) {
    if (isMac) {
      if (!event.metaKey) return false
    } else if (!event.ctrlKey) {
      return false
    }
  } else if (event.metaKey || event.ctrlKey) {
    return false
  }
  if (event.shiftKey !== wantsShift) return false
  if (event.altKey !== wantsAlt) return false
  const eventKey = event.key.toLowerCase()
  if (eventKey !== key) {
    // On US keyboards, Shift+\ reports key="|" with code="Backslash".
    if (key === '\\' && wantsShift && event.code === 'Backslash') return true
    return false
  }
  return true
}

export class CommandService extends Service {
  private readonly host: Context
  private readonly commands = new Map<string, CommandDef>()
  private snapshot: readonly CommandSnapshotItem[] = []
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'commands')
    this.host = ctx
    this.host.effect(() => {
      if (typeof window === 'undefined') return () => undefined
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || event.repeat) return
        const inTerminal = isInsideTerminal(event)
        for (const command of this.commands.values()) {
          if (!command.shortcut) continue
          if (inTerminal && !TERMINAL_ALLOWED_COMMANDS.has(command.id)) continue
          if (!matchesShortcut(command.shortcut, event)) continue
          event.preventDefault()
          event.stopPropagation()
          void this.execute(command.id)
          return
        }
      }
      window.addEventListener('keydown', onKeyDown, true)
      return () => window.removeEventListener('keydown', onKeyDown, true)
    }, 'commands:shortcuts')
  }

  /** Register a command; disposed automatically with the calling plugin's fiber. */
  register(command: CommandDef): Disposable {
    return this.ctx.effect(() => {
      this.commands.set(command.id, command)
      this.bump()
      return () => {
        if (this.commands.get(command.id) === command) this.commands.delete(command.id)
        this.bump()
      }
    }, `command(${command.id})`)
  }

  get(id: string): CommandDef | undefined {
    return this.commands.get(id)
  }

  async execute(id: string): Promise<void> {
    const command = this.commands.get(id)
    if (!command) {
      console.warn(`[farledge] unknown command: ${id}`)
      return
    }
    try {
      await command.run(this.host)
    } catch (error) {
      console.error(`[farledge] command "${id}" failed`, error)
    }
  }

  private bump(): void {
    this.snapshot = [...this.commands.values()].map(({ id, title, shortcut }) => ({
      id,
      title,
      shortcut,
    }))
    for (const listener of [...this.listeners]) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): readonly CommandSnapshotItem[] => this.snapshot
}
