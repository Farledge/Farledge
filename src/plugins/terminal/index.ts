import { createElement, lazy, Suspense, type ComponentType } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { Context } from 'cordis'
import { TerminalStatusItem } from './TerminalStatusItem'

// xterm.js + its CSS live strictly in the lazy TerminalPanel chunk.
const LazyTerminalPanel = lazy(() =>
  import('./TerminalPanel').then((module) => ({ default: module.TerminalPanel })),
)

const TerminalPanelSlot: ComponentType = function TerminalPanelSlot() {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        'div',
        { className: 'flex h-full items-center justify-center gap-2 text-xs text-muted' },
        createElement(LoaderCircle, { size: 14, className: 'animate-spin' }),
        'Loading terminal…',
      ),
    },
    createElement(LazyTerminalPanel),
  )
}

export const terminalPlugin = {
  name: 'farledge/terminal',
  inject: ['uiSlots', 'commands', 'terminal', 'workspace'],
  apply(ctx: Context) {
    ctx.uiSlots.registerBottomPanel({
      id: 'terminal',
      title: 'Terminal',
      order: 10,
      component: TerminalPanelSlot,
    })
    ctx.uiSlots.registerStatusItem({
      id: 'terminal',
      align: 'left',
      order: 30,
      component: TerminalStatusItem,
    })
    ctx.commands.register({
      id: 'terminal.toggle',
      title: 'Toggle Terminal',
      shortcut: 'Mod+`',
      run: () => {
        ctx.uiSlots.toggleBottomPanel('terminal')
      },
    })
    ctx.commands.register({
      id: 'terminal.newSession',
      title: 'New Terminal Session',
      run: async () => {
        if (!ctx.workspace.getSnapshot().activeRoot) return
        ctx.uiSlots.openBottomPanel('terminal')
        await ctx.terminal.createSession()
      },
    })
  },
}
