import { History } from 'lucide-react'
import type { Context } from 'cordis'
import { HistoryView } from './HistoryView'

export const historyPlugin = {
  name: 'farledge/history',
  inject: ['uiSlots', 'commands', 'history', 'workspace'],
  apply(ctx: Context) {
    ctx.uiSlots.registerSidebarView({
      id: 'history',
      title: 'History',
      icon: History,
      order: 25,
      component: HistoryView,
    })
    ctx.commands.register({
      id: 'history.save',
      title: 'Save Version',
      run: async () => {
        if (!ctx.workspace.getSnapshot().activeRoot) return
        // Progress and problems are shown there, and the offer to turn it on.
        ctx.uiSlots.requestSidebarView('history')
        await ctx.history.refresh()
        const overview = ctx.history.getSnapshot().overview
        if (overview?.isOn && !overview.usesGit) await ctx.history.save()
      },
    })
  },
}
