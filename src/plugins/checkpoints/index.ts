import { History } from 'lucide-react'
import type { Context } from 'cordis'
import { CheckpointsView } from './CheckpointsView'
import { CheckpointStatusItem } from './CheckpointStatusItem'

export const checkpointsPlugin = {
  name: 'farledge/checkpoints',
  inject: ['uiSlots', 'commands', 'checkpoints', 'tabs', 'workspace'],
  apply(ctx: Context) {
    ctx.uiSlots.registerSidebarView({
      id: 'checkpoints',
      title: 'Checkpoints',
      icon: History,
      order: 25,
      component: CheckpointsView,
    })
    ctx.uiSlots.registerStatusItem({
      id: 'checkpoints',
      align: 'right',
      order: 10,
      component: CheckpointStatusItem,
    })
    ctx.commands.register({
      id: 'checkpoints.save',
      title: 'Save Checkpoint',
      run: async () => {
        if (!ctx.workspace.getSnapshot().activeRoot) return
        // Progress and problems are shown there.
        ctx.uiSlots.requestSidebarView('checkpoints')
        await ctx.checkpoints.save()
      },
    })
  },
}
