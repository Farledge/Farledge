import { Service, type Context, type Disposable } from 'cordis'
import type { ComponentType } from 'react'
import { SnapshotNotifier } from '../store'
import type { Tab } from './tabs'

export interface MatchInput {
  name: string
  path: string
  relativePath: string
  extension: string | null
  isDir: boolean
  size: number
}

export interface ViewerProps {
  ctx: Context
  tab: Tab
}

export interface ViewerModule {
  default: ComponentType<ViewerProps>
}

export interface HandlerIconProps {
  size?: number
  strokeWidth?: number
  className?: string
}

export interface SaveResult {
  content?: string
  size?: number
  /** Disk version after the save, if known (see `FileReadResult.version`). */
  version?: string
}

export interface FileHandler {
  id: string
  label: string
  /** Higher priority wins. Specialised viewers sit above generic text and fallback. */
  priority: number
  match(entry: MatchInput): boolean
  /** Must resolve via dynamic `import()` so heavy viewers stay out of the startup chunk. */
  loadViewer(): Promise<ViewerModule>
  /** Whether this handler supports toggling into Edit mode. */
  canEdit?: boolean
  /**
   * Whether tabs opened with this handler represent a regular file on disk
   * (enables external-change watching and default text saving). Defaults to `true`.
   */
  isFile?: boolean
  /** Optional custom icon for tabs / status bar (keeps shell free of plugin imports). */
  icon?: ComponentType<HandlerIconProps>
  /** Optional custom Tailwind color class for the handler icon. */
  iconClassName?: string
  /** Optional custom status-bar label for tabs owned by this handler. */
  statusLabel?: (tab: Tab) => string | null
  /**
   * Optional custom save implementation for non-plain-text editors (CSV, canvas,
   * structured configs, binary files, etc.). When omitted, file tabs fall back to
   * writing the UTF-8 draft stored in `TabService`.
   */
  save?: (ctx: Context, tab: Tab) => Promise<SaveResult | void>
}

export class FileHandlerService extends Service {
  private readonly handlers = new Map<string, FileHandler>()
  private snapshot: readonly FileHandler[] = []
  private readonly notifier = new SnapshotNotifier('fileHandlers')

  constructor(ctx: Context) {
    super(ctx, 'fileHandlers')
  }

  /**
   * Register a handler. The disposer is tied to the calling plugin's Cordis
   * fiber through `ctx.effect`, so unloading the plugin removes it cleanly.
   */
  register(handler: FileHandler): Disposable {
    return this.ctx.effect(() => {
      this.handlers.set(handler.id, handler)
      this.bump()
      return () => {
        if (this.handlers.get(handler.id) === handler) this.handlers.delete(handler.id)
        this.bump()
      }
    }, `fileHandler(${handler.id})`)
  }

  resolve(entry: MatchInput): FileHandler | undefined {
    if (entry.isDir) return undefined
    let best: FileHandler | undefined
    for (const handler of this.handlers.values()) {
      if (!handler.match(entry)) continue
      if (!best || handler.priority > best.priority) best = handler
    }
    return best
  }

  get(id: string): FileHandler | undefined {
    return this.handlers.get(id)
  }

  private bump(): void {
    this.snapshot = [...this.handlers.values()].sort((a, b) => b.priority - a.priority)
    this.notifier.emit()
  }

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): readonly FileHandler[] => this.snapshot
}
