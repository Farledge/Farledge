import { Files } from 'lucide-react'
import type { Context } from 'cordis'
import { ExplorerView } from './ExplorerView'

export const explorerPlugin = {
  name: 'farledge/explorer',
  inject: ['uiSlots', 'workspace', 'tabs'],
  apply(ctx: Context) {
    ctx.uiSlots.registerSidebarView({
      id: 'explorer',
      title: 'Projects',
      icon: Files,
      order: 10,
      component: ExplorerView,
    })
  },
}
