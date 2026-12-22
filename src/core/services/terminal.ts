import { Service, type Context } from 'cordis'
import { decodeBase64ToBytes, ptyAck, ptyKill, ptySpawn, type PtyEvent } from '../ipc/pty'

export interface TerminalSessionMeta {
  id: string
  title: string
  shell: string
  cwd: string
  exited: boolean
  exitCode: number | null
}

export interface TerminalSnapshot {
  /** Active project root. */
  root: string | null
  /** Sessions of the active project (header tabs). */
  sessions: TerminalSessionMeta[]
  activeSessionId: string | null
  /** Every session across all open projects (for kept-alive xterm mounts). */
  allSessions: TerminalSessionMeta[]
}

interface ProjectTerminalBucket {
  sessions: TerminalSessionMeta[]
  activeSessionId: string | null
  spawnInFlight: number
}

/** Max bytes buffered while a freshly spawned session waits for its xterm to mount. */
const MAX_EARLY_OUTPUT_BYTES = 256 * 1024
/**
 * Processed output is reported back in batches of this size. It has to stay
 * below `MAX_UNACKED_OUTPUT` in `pty.rs`, together with the early output above,
 * or the backend would pause for good.
 */
const ACK_BATCH_BYTES = 128 * 1024

/** Receives raw output; must call `done` once the bytes have been processed. */
export type OutputHandler = (bytes: Uint8Array, done: () => void) => void

function shellDisplayName(shell: string): string {
  const normalized = shell.replace(/[\\/]+$/, '')
  const parts = normalized.split(/[\\/]/)
  const base = parts[parts.length - 1]
  return base || 'shell'
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function createBucket(): ProjectTerminalBucket {
  return { sessions: [], activeSessionId: null, spawnInFlight: 0 }
}

export class TerminalService extends Service {
  static inject = ['workspace']

  private readonly host: Context
  private readonly buckets = new Map<string, ProjectTerminalBucket>()
  private activeRoot: string | null = null

  /** Direct output sinks per session (never routed through snapshots or events). */
  private readonly outputSinks = new Map<string, (bytes: Uint8Array) => void>()
  private readonly earlyOutput = new Map<string, Uint8Array[]>()
  private readonly earlyOutputBytes = new Map<string, number>()
  /** Processed bytes not yet reported to the backend. */
  private readonly unreportedBytes = new Map<string, number>()

  private snapshot: TerminalSnapshot = {
    root: null,
    sessions: [],
    activeSessionId: null,
    allSessions: [],
  }
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'terminal')
    this.host = ctx
    this.host.effect(() => {
      const offOpen = this.host.workspace.onProjectOpen((root) => {
        this.ensureBucket(root)
      })
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.activeRoot = root
        if (root) this.ensureBucket(root)
        this.publish()
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        this.handleProjectClose(root)
      })
      return () => {
        offOpen()
        offActive()
        offClose()
        const ids: string[] = []
        for (const bucket of this.buckets.values()) {
          for (const session of bucket.sessions) ids.push(session.id)
        }
        this.buckets.clear()
        this.activeRoot = null
        this.clearOutputRouting()
        void Promise.all(
          ids.map((id) => ptyKill(id).catch(() => undefined)),
        )
      }
    }, 'terminal:follow-workspace')
  }

  // ---- reactive metadata store -------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): TerminalSnapshot => this.snapshot

  private ensureBucket(root: string): ProjectTerminalBucket {
    let bucket = this.buckets.get(root)
    if (!bucket) {
      bucket = createBucket()
      this.buckets.set(root, bucket)
    }
    return bucket
  }

  private publish(): void {
    const active = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const allSessions: TerminalSessionMeta[] = []
    for (const bucket of this.buckets.values()) {
      for (const session of bucket.sessions) allSessions.push(session)
    }
    this.snapshot = {
      root: this.activeRoot,
      sessions: active?.sessions ?? [],
      activeSessionId: active?.activeSessionId ?? null,
      allSessions,
    }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('[farledge] terminal listener failed', error)
      }
    }
  }

  private locateSession(
    id: string,
  ): { root: string; bucket: ProjectTerminalBucket; session: TerminalSessionMeta } | null {
    for (const [root, bucket] of this.buckets) {
      const session = bucket.sessions.find((item) => item.id === id)
      if (session) return { root, bucket, session }
    }
    return null
  }

  private clearOutputFor(id: string): void {
    this.outputSinks.delete(id)
    this.earlyOutput.delete(id)
    this.earlyOutputBytes.delete(id)
    this.unreportedBytes.delete(id)
  }

  private clearOutputRouting(): void {
    this.outputSinks.clear()
    this.earlyOutput.clear()
    this.earlyOutputBytes.clear()
    this.unreportedBytes.clear()
  }

  private handleProjectClose(root: string): void {
    const bucket = this.buckets.get(root)
    if (!bucket) return
    const ids = bucket.sessions.map((session) => session.id)
    this.buckets.delete(root)
    for (const id of ids) this.clearOutputFor(id)
    if (this.activeRoot === root) this.activeRoot = null
    this.publish()
    if (ids.length > 0) {
      // Only this project's tracked sessions are killed. Never use an unscoped
      // cwd kill in multi-window mode: another window may own a shell in the
      // same project directory.
      void Promise.all(
        ids.map(async (id) => {
          try {
            await ptyKill(id)
          } catch (error) {
            console.warn('[farledge] failed to kill terminal session', id, error)
          }
        }),
      )
    }
  }

  // ---- output routing (direct callbacks, never reactive) ------------------

  /**
   * Every byte received has to end up here, shown or not: the backend stops
   * reading while too much output is unaccounted for.
   */
  private consumed(id: string, bytes: number): void {
    if (bytes <= 0 || !this.locateSession(id)) return
    const total = (this.unreportedBytes.get(id) ?? 0) + bytes
    if (total < ACK_BATCH_BYTES) {
      this.unreportedBytes.set(id, total)
      return
    }
    this.unreportedBytes.set(id, 0)
    // Fails only if the session was closed meanwhile.
    void ptyAck(id, total).catch(() => undefined)
  }

  private deliverOutput(id: string, bytes: Uint8Array): void {
    const sink = this.outputSinks.get(id)
    if (sink) {
      sink(bytes)
      return
    }
    if (!this.locateSession(id)) return

    let chunks = this.earlyOutput.get(id)
    if (!chunks) {
      chunks = []
      this.earlyOutput.set(id, chunks)
    }
    let total = (this.earlyOutputBytes.get(id) ?? 0) + bytes.byteLength
    if (total > MAX_EARLY_OUTPUT_BYTES) {
      const overflow = total - MAX_EARLY_OUTPUT_BYTES
      let excess = overflow
      while (excess > 0 && chunks.length > 0) {
        const first = chunks[0]
        if (first.byteLength <= excess) {
          chunks.shift()
          excess -= first.byteLength
        } else {
          chunks[0] = first.subarray(excess)
          excess = 0
        }
      }
      this.consumed(id, overflow - excess)
      total = MAX_EARLY_OUTPUT_BYTES + excess
      chunks.push(bytes)
    } else {
      chunks.push(bytes)
    }
    this.earlyOutputBytes.set(id, total)
  }

  /**
   * Attach an xterm sink for a session's raw output bytes. Any output that
   * arrived before mount is flushed synchronously. Returns a detach function.
   */
  attachOutput(id: string, handler: OutputHandler): () => void {
    if (!this.locateSession(id)) return () => undefined
    let attached = true
    let inFlight = 0
    const sink = (bytes: Uint8Array) => {
      let pending = true
      inFlight += bytes.byteLength
      const done = () => {
        if (!pending || !attached) return
        pending = false
        inFlight -= bytes.byteLength
        this.consumed(id, bytes.byteLength)
      }
      try {
        handler(bytes, done)
      } catch (error) {
        console.error('[farledge] terminal output sink failed', error)
        done()
      }
    }
    this.outputSinks.set(id, sink)
    const buffered = this.earlyOutput.get(id)
    if (buffered) {
      this.earlyOutput.delete(id)
      this.earlyOutputBytes.delete(id)
      for (const chunk of buffered) sink(chunk)
    }
    return () => {
      if (!attached) return
      attached = false
      if (this.outputSinks.get(id) === sink) this.outputSinks.delete(id)
      // A disposed view never finishes what it was still working on.
      this.consumed(id, inFlight)
    }
  }

  // ---- session lifecycle --------------------------------------------------

  private async createSessionForRoot(root: string): Promise<TerminalSessionMeta | null> {
    const bucket = this.ensureBucket(root)
    bucket.spawnInFlight += 1
    try {
      let assignedId: string | null = null
      const pendingOutput: Uint8Array[] = []
      let earlyExitCode: number | null | undefined

      const handleEvent = (event: PtyEvent) => {
        if (event.type === 'output') {
          const bytes = decodeBase64ToBytes(event.dataBase64)
          if (assignedId) this.deliverOutput(assignedId, bytes)
          else pendingOutput.push(bytes)
        } else if (assignedId) {
          this.markExited(assignedId, event.code)
        } else {
          earlyExitCode = event.code
        }
      }

      let spawned
      try {
        spawned = await ptySpawn(root, 80, 24, handleEvent)
      } catch (reason) {
        throw new Error(`Failed to start terminal: ${errorText(reason)}`)
      }

      // The project may have been closed while spawning.
      if (this.buckets.get(root) !== bucket) {
        void ptyKill(spawned.id).catch(() => undefined)
        return null
      }

      assignedId = spawned.id
      const meta: TerminalSessionMeta = {
        id: spawned.id,
        title: shellDisplayName(spawned.shell),
        shell: spawned.shell,
        cwd: spawned.cwd,
        exited: earlyExitCode !== undefined,
        exitCode: earlyExitCode ?? null,
      }
      bucket.sessions = [...bucket.sessions, meta]
      bucket.activeSessionId = meta.id
      this.publish()

      // Route any output that raced ahead of the session id.
      for (const chunk of pendingOutput.splice(0)) {
        this.deliverOutput(meta.id, chunk)
      }
      return meta
    } finally {
      bucket.spawnInFlight -= 1
    }
  }

  /** Create a new terminal session in the active project. */
  async createSession(): Promise<TerminalSessionMeta | null> {
    const root = this.activeRoot
    if (!root) return null
    return this.createSessionForRoot(root)
  }

  /**
   * Auto-create helper for the panel: creates only when the active project has
   * no sessions and no spawn already in flight, avoiding double-spawn races.
   */
  async ensureSession(): Promise<TerminalSessionMeta | null> {
    const root = this.activeRoot
    if (!root) return null
    const bucket = this.ensureBucket(root)
    if (bucket.sessions.length > 0) {
      return (
        bucket.sessions.find((session) => session.id === bucket.activeSessionId) ??
        bucket.sessions[0]
      )
    }
    if (bucket.spawnInFlight > 0) return null
    return this.createSessionForRoot(root)
  }

  async closeSession(id: string): Promise<void> {
    const located = this.locateSession(id)
    if (!located) return
    const { bucket } = located
    const index = bucket.sessions.findIndex((session) => session.id === id)
    bucket.sessions = bucket.sessions.filter((session) => session.id !== id)
    this.clearOutputFor(id)
    if (bucket.activeSessionId === id) {
      const next = bucket.sessions[Math.min(index, bucket.sessions.length - 1)]
      bucket.activeSessionId = next ? next.id : null
    }
    this.publish()
    try {
      await ptyKill(id)
    } catch (error) {
      console.warn('[farledge] failed to kill terminal session', id, error)
    }
  }

  async restartSession(id: string): Promise<TerminalSessionMeta | null> {
    const located = this.locateSession(id)
    if (!located) return null
    const { root } = located
    await this.closeSession(id)
    if (!this.buckets.has(root)) return null
    return this.createSessionForRoot(root)
  }

  setActive(id: string): void {
    const located = this.locateSession(id)
    if (!located || located.root !== this.activeRoot) return
    if (located.bucket.activeSessionId === id) return
    located.bucket.activeSessionId = id
    this.publish()
  }

  markExited(id: string, code: number | null): void {
    const located = this.locateSession(id)
    if (!located) return
    const { bucket, session } = located
    if (session.exited && session.exitCode === code) return
    bucket.sessions = bucket.sessions.map((item) =>
      item.id === id ? { ...item, exited: true, exitCode: code } : item,
    )
    this.publish()
  }
}
