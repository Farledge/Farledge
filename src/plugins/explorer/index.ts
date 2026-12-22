import { Files } from 'lucide-react'
import type { Context } from 'cordis'
import { ExplorerView } from './ExplorerView'
import { followWorkspace } from './treeCache'

export const explorerPlugin = {
  name: 'farledge/explorer',
  inject: ['uiSlots', 'workspace', 'tabs'],
  apply(ctx: Context) {
    followWorkspace(ctx)
    ctx.uiSlots.registerSidebarView({
      id: 'explorer',
      title: 'Projects',
      icon: Files,
      order: 10,
      component: ExplorerView,
    })
  },
}
