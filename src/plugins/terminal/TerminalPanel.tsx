import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal as XTerminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  ChevronDown,
  Plus,
  RotateCcw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react'
import { useCordis, useSettings, useTerminal, useUiSlots, useWorkspace } from '../../core/hooks/useCordis'
import { ptyResize, ptyWrite } from '../../core/ipc/pty'
import type { TerminalSessionMeta } from '../../core/services/terminal'
import {
  DEFAULT_MONO_STACK,
  resolveFontStack,
  terminalLineHeightFromMono,
} from '../../core/services/settings'
import { shortcutLabel } from '../../lib/format'

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

const TERMINAL_THEME = {
  background: '#0c0d10',
  foreground: '#d7dae0',
  cursor: '#6ea8fe',
  cursorAccent: '#0c0d10',
  selectionBackground: 'rgba(110, 168, 254, 0.28)',
  selectionInactiveBackground: 'rgba(110, 168, 254, 0.16)',
  black: '#1b1f27',
  red: '#f07178',
  green: '#6fcf97',
  yellow: '#e6b450',
  blue: '#6ea8fe',
  magenta: '#c792ea',
  cyan: '#7fd1b9',
  white: '#d7dae0',
  brightBlack: '#5f6570',
  brightRed: '#ff8a90',
  brightGreen: '#8ee0ae',
  brightYellow: '#f2c97d',
  brightBlue: '#8fb9ff',
  brightMagenta: '#d9a9f0',
  brightCyan: '#9be3ce',
  brightWhite: '#f1f2f5',
} as const

interface TerminalSessionViewProps {
  session: TerminalSessionMeta
  visible: boolean
}

/**
 * One xterm.js instance per PTY session. Mounted inside a kept-alive wrapper
 * (hidden when inactive), so scrollback and running programs survive tab and
 * panel toggles.
 */
function TerminalSessionView({ session, visible }: TerminalSessionViewProps) {
  const ctx = useCordis()
  const settings = useSettings().settings
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const visibleRef = useRef(visible)
  const exitedRef = useRef(session.exited)
  const [restarting, setRestarting] = useState(false)

  const fontFamily = resolveFontStack(settings.mono.fontFamily, DEFAULT_MONO_STACK)
  const fontSize = settings.mono.fontSize
  const lineHeight = terminalLineHeightFromMono(settings.mono.lineHeight)
  const cursorStyle = settings.terminal.cursorStyle
  const cursorBlink = settings.terminal.cursorBlink
  const scrollback = settings.terminal.scrollback

  visibleRef.current = visible
  exitedRef.current = session.exited

  const fitNow = useCallback(() => {
    const container = containerRef.current
    const term = termRef.current
    const fit = fitRef.current
    if (!container || !term || !fit) return
    if (!visibleRef.current) return
    if (container.clientWidth <= 0 || container.clientHeight <= 0) return
    try {
      fit.fit()
    } catch (error) {
      console.warn('[farledge] terminal fit failed', error)
    }
  }, [])

  // Mount xterm once per session id, streaming PTY bytes directly into it.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new XTerminal({
      cursorBlink,
      cursorStyle,
      fontFamily,
      fontSize,
      lineHeight,
      letterSpacing: 0,
      scrollback,
      allowTransparency: false,
      theme: TERMINAL_THEME,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    termRef.current = term
    fitRef.current = fit

    const detach = ctx.terminal.attachOutput(session.id, (bytes, done) => {
      term.write(bytes, done)
    })

    const dataSubscription = term.onData((data) => {
      if (exitedRef.current) return
      void ptyWrite(session.id, data).catch((error) => {
        if (!exitedRef.current) {
          console.warn('[farledge] terminal write failed', error)
        }
      })
    })

    const resizeSubscription = term.onResize(({ cols, rows }) => {
      if (exitedRef.current) return
      if (cols < 2 || rows < 2) return
      void ptyResize(session.id, cols, rows).catch((error) => {
        if (!exitedRef.current) {
          console.warn('[farledge] terminal resize failed', error)
        }
      })
    })

    const observer = new ResizeObserver(() => {
      fitNow()
    })
    observer.observe(container)

    // Fit as soon as the renderer has measured cell dimensions. Do not rely on
    // rAF alone (background/hidden webviews throttle frames).
    fitNow()
    let firstRenderFit = false
    const renderSubscription = term.onRender(() => {
      if (firstRenderFit) return
      firstRenderFit = true
      fitNow()
    })
    const timer = window.setTimeout(() => fitNow(), 0)
    const raf = requestAnimationFrame(() => fitNow())

    return () => {
      window.clearTimeout(timer)
      cancelAnimationFrame(raf)
      observer.disconnect()
      renderSubscription.dispose()
      detach()
      dataSubscription.dispose()
      resizeSubscription.dispose()
      termRef.current = null
      fitRef.current = null
      term.dispose()
    }
    // Mount once per session id; ctx is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, ctx, fitNow])

  // Apply live setting changes to the already-running xterm instance.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontFamily = fontFamily
    term.options.fontSize = fontSize
    term.options.lineHeight = lineHeight
    term.options.cursorStyle = cursorStyle
    term.options.cursorBlink = cursorBlink
    term.options.scrollback = scrollback
    if (!visibleRef.current) return
    fitNow()
    const raf = requestAnimationFrame(() => fitNow())
    return () => cancelAnimationFrame(raf)
  }, [fontFamily, fontSize, lineHeight, cursorStyle, cursorBlink, scrollback, fitNow])

  // Re-fit and focus whenever this session becomes the visible one again.
  useEffect(() => {
    if (!visible) return
    const focusAndFit = () => {
      fitNow()
      termRef.current?.focus()
    }
    const timer = window.setTimeout(focusAndFit, 0)
    const raf = requestAnimationFrame(focusAndFit)
    return () => {
      window.clearTimeout(timer)
      cancelAnimationFrame(raf)
    }
  }, [visible, fitNow])

  const restart = async () => {
    if (restarting) return
    setRestarting(true)
    try {
      await ctx.terminal.restartSession(session.id)
      setRestarting(false)
    } catch (error) {
      console.error('[farledge] failed to restart terminal', error)
      setRestarting(false)
    }
  }

  return (
    <div className="relative flex h-full w-full flex-col bg-app">
      <div
        ref={containerRef}
        className="terminal-surface min-h-0 flex-1 overflow-hidden bg-app"
      />

      {session.exited && (
        <div className="animate-fade-in absolute inset-x-0 bottom-0 z-20 flex items-center justify-between gap-3 border-t border-border bg-panel/95 px-3 py-2 text-[11.5px] backdrop-blur-sm">
          <div className="flex min-w-0 items-center gap-2 text-muted">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning/90" />
            <span className="truncate">
              Process exited
              {session.exitCode !== null && (
                <span className="text-faint"> · exit code {session.exitCode}</span>
              )}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={restarting}
              onClick={() => void restart()}
              className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-1 text-[11px] font-medium text-text transition-colors hover:bg-white/[0.11] disabled:opacity-50"
            >
              <RotateCcw size={11} className={restarting ? 'animate-spin' : ''} />
              Restart
            </button>
            <button
              type="button"
              onClick={() => void ctx.terminal.closeSession(session.id)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text"
            >
              <X size={11} />
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export function TerminalPanel() {
  const ctx = useCordis()
  const terminal = useTerminal()
  const slots = useUiSlots()
  const workspace = useWorkspace()
  const root = workspace.activeRoot
  const panelVisible = slots.bottomOpen && slots.activeBottomId === 'terminal'
  const sessions = terminal.sessions
  const activeSessionId = terminal.activeSessionId
  const allSessions = terminal.allSessions
  const [spawnError, setSpawnError] = useState<string | null>(null)
  const autoCreateRef = useRef(false)

  useEffect(() => {
    setSpawnError(null)
  }, [root])

  // Auto-create the first session when the terminal panel is opened (or when a
  // new project becomes active while the panel stays open) and none exists.
  useEffect(() => {
    if (!panelVisible || !root) return
    if (ctx.terminal.getSnapshot().sessions.length > 0) return
    if (autoCreateRef.current) return
    autoCreateRef.current = true
    setSpawnError(null)
    void ctx.terminal
      .ensureSession()
      .catch((reason) => {
        setSpawnError(errorText(reason))
      })
      .finally(() => {
        autoCreateRef.current = false
      })
  }, [panelVisible, root, ctx])

  const createNew = async () => {
    if (!root) return
    setSpawnError(null)
    try {
      await ctx.terminal.createSession()
    } catch (reason) {
      setSpawnError(errorText(reason))
    }
  }

  return (
    <div className="flex h-full w-full flex-col bg-app">
      {/* Header: session tabs + new + collapse */}
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-[#0f1115] px-2">
        <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sessions.map((session, index) => {
            const active = session.id === activeSessionId
            return (
              <div
                key={session.id}
                role="tab"
                aria-selected={active}
                title={`${session.shell}${session.exited ? ' — exited' : ''}`}
                onClick={() => ctx.terminal.setActive(session.id)}
                className={`group flex h-6 max-w-[190px] shrink-0 cursor-default items-center gap-1.5 rounded-md px-2 text-[11.5px] transition-colors ${
                  active
                    ? 'bg-white/[0.08] text-text'
                    : 'text-muted hover:bg-hover hover:text-text'
                }`}
              >
                <TerminalIcon
                  size={11.5}
                  className={`shrink-0 ${session.exited ? 'text-faint' : 'text-success'}`}
                />
                <span className="truncate font-medium">{session.title}</span>
                {sessions.length > 1 && (
                  <span className="shrink-0 text-[10px] text-faint">#{index + 1}</span>
                )}
                {session.exited && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning/80"
                    title="Process exited"
                  />
                )}
                <button
                  type="button"
                  title={`Close ${session.title}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    void ctx.terminal.closeSession(session.id)
                  }}
                  className="icon-button h-4 w-4 shrink-0 opacity-60 group-hover:opacity-100"
                >
                  <X size={10} />
                </button>
              </div>
            )
          })}
          {sessions.length === 0 && (
            <span className="px-1 text-[11px] text-faint">Terminal</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title="New terminal session"
            disabled={!root}
            onClick={() => void createNew()}
            className="icon-button h-6 w-6 disabled:opacity-40"
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            title={`Collapse terminal (${shortcutLabel('Mod+`')})`}
            onClick={() => ctx.uiSlots.closeBottomPanel()}
            className="icon-button h-6 w-6"
          >
            <ChevronDown size={13} />
          </button>
        </div>
      </div>

      {spawnError && (
        <div className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-danger/25 bg-danger/10 px-2.5 py-2 text-[11.5px] leading-snug text-danger">
          <span className="min-w-0 flex-1 break-words">{spawnError}</span>
          <button
            type="button"
            title="Dismiss"
            onClick={() => setSpawnError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-danger/15"
          >
            <X size={11} />
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden bg-app">
        {sessions.length === 0 && (
          <div className="animate-fade-in flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/[0.045] text-muted">
              <TerminalIcon size={18} strokeWidth={1.7} />
            </div>
            <div className="text-[12.5px] font-medium text-text/90">
              {root ? 'No terminal sessions' : 'Open a folder to use the terminal'}
            </div>
            {root && (
              <button
                type="button"
                onClick={() => void createNew()}
                className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-2.5 py-1.5 text-[11.5px] font-medium text-text transition-colors hover:bg-white/[0.11]"
              >
                <Plus size={12} />
                New Terminal
              </button>
            )}
          </div>
        )}

        {allSessions.map((session) => {
          // Keep every open project's xterm mounted; only the active session of
          // the active project is visible.
          const visible = panelVisible && session.cwd === root && session.id === activeSessionId
          return (
            <div
              key={session.id}
              className={visible ? 'h-full w-full' : 'hidden'}
              aria-hidden={!visible}
            >
              <TerminalSessionView session={session} visible={visible} />
            </div>
          )
        })}
      </div>
    </div>
  )
}
