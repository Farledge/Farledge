import { GitBranch } from 'lucide-react'
import type { Context } from 'cordis'
import { SourceControlView } from './SourceControlView'
import { BranchStatusItem } from './BranchStatusItem'

export const gitPlugin = {
  name: 'farledge/git',
  inject: ['uiSlots', 'git', 'workspace', 'tabs'],
  apply(ctx: Context) {
    ctx.uiSlots.registerSidebarView({
      id: 'git',
      title: 'Source Control',
      icon: GitBranch,
      order: 20,
      component: SourceControlView,
    })
    ctx.uiSlots.registerStatusItem({
      id: 'git-branch',
      align: 'left',
      order: 20,
      component: BranchStatusItem,
    })
  },
}
