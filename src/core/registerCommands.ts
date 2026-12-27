import type { Context } from 'cordis'
import { confirmAction } from './dialog'
import { pickFolder } from './ipc/fs'
import {
  copyToClipboard,
  formatFileRef,
  formatSelectionSnippet,
} from '../lib/contextFormat'

/** Register shell-level commands (open folder, windows, save, close tab, toggle mode). */
export function registerCoreCommands(ctx: Context): void {
  ctx.commands.register({
    id: 'workspace.openFolder',
    title: 'Open Folder…',
    shortcut: 'Mod+O',
    run: async () => {
      let folder: string | null
      try {
        folder = await pickFolder()
      } catch (error) {
        console.error('[farledge] folder picker failed', error)
        return
      }
      if (!folder) return
      // Projects coexist in the same window; no other project's state is discarded.
      await ctx.workspace.openProject(folder)
    },
  })

  ctx.commands.register({
    id: 'workspace.openSwitcher',
    title: 'Workspaces…',
    shortcut: 'Mod+Shift+W',
    run: async () => {
      const snapshot = ctx.workspace.getSnapshot()
      if (!snapshot.activeRoot) {
        ctx.workspace.closeSwitcher()
        ctx.workspace.refreshRecent()
        await ctx.workspace.refreshWorkspaces()
        return
      }
      ctx.workspace.toggleSwitcher()
    },
  })

  ctx.commands.register({
    id: 'workspace.closeProject',
    title: 'Close Project',
    run: async () => {
      const activeRoot = ctx.workspace.getSnapshot().activeRoot
      if (!activeRoot) return
      if (
        ctx.tabs.hasDirtyTabs(activeRoot) &&
        !(await confirmAction('Close this project and discard its unsaved changes?', {
          title: 'Close Project',
          okLabel: 'Discard & Close',
        }))
      ) {
        return
      }
      await ctx.workspace.closeProject(activeRoot)
    },
  })

  ctx.commands.register({
    id: 'workspace.newWindow',
    title: 'New Window',
    shortcut: 'Mod+Shift+N',
    run: async () => {
      await ctx.workspace.openInNewWindow()
    },
  })

  ctx.commands.register({
    id: 'workspace.openActiveInNewWindow',
    title: 'Open Project in New Window',
    run: async () => {
      const activeRoot = ctx.workspace.getSnapshot().activeRoot
      if (!activeRoot) return
      await ctx.workspace.openInNewWindow(activeRoot)
    },
  })

  ctx.commands.register({
    id: 'tabs.saveActive',
    title: 'Save File',
    shortcut: 'Mod+S',
    run: async () => {
      await ctx.tabs.saveActive()
    },
  })

  ctx.commands.register({
    id: 'tabs.closeActive',
    title: 'Close Tab',
    shortcut: 'Mod+W',
    run: async () => {
      await ctx.tabs.closeActive()
    },
  })

  ctx.commands.register({
    id: 'tabs.toggleMode',
    title: 'Toggle Read / Edit',
    shortcut: 'Mod+E',
    run: () => {
      ctx.tabs.toggleActiveMode()
    },
  })

  ctx.commands.register({
    id: 'tabs.splitRight',
    title: 'Split Editor Right',
    shortcut: 'Mod+\\',
    run: () => {
      ctx.tabs.splitPane('horizontal')
    },
  })

  ctx.commands.register({
    id: 'tabs.splitDown',
    title: 'Split Editor Down',
    shortcut: 'Mod+Shift+\\',
    run: () => {
      ctx.tabs.splitPane('vertical')
    },
  })

  ctx.commands.register({
    id: 'tabs.focusNextPane',
    title: 'Focus Next Pane',
    shortcut: 'Mod+Alt+ArrowRight',
    run: () => {
      ctx.tabs.focusAdjacentPane(1)
    },
  })

  ctx.commands.register({
    id: 'tabs.focusPrevPane',
    title: 'Focus Previous Pane',
    shortcut: 'Mod+Alt+ArrowLeft',
    run: () => {
      ctx.tabs.focusAdjacentPane(-1)
    },
  })

  ctx.commands.register({
    id: 'tabs.closePane',
    title: 'Close Active Pane',
    run: async () => {
      const snapshot = ctx.tabs.getSnapshot()
      if (snapshot.panes.length <= 1) return
      await ctx.tabs.closePane(snapshot.activePaneId)
    },
  })

  ctx.commands.register({
    id: 'context.copyReference',
    title: 'Copy Reference (@path:L…)',
    shortcut: 'Mod+Shift+C',
    run: async () => {
      const tab = ctx.tabs.getActiveTab()
      if (!tab) return
      const selection = ctx.tabs.getSelection(tab.id, tab.root)
      const ref = formatFileRef(tab.relativePath, selection)
      const ok = await copyToClipboard(ref)
      ctx.tabs.showNotice(ok ? `Copied ${ref}` : 'Could not copy to clipboard')
    },
  })

  ctx.commands.register({
    id: 'context.copySelection',
    title: 'Copy Selection with Path',
    shortcut: 'Mod+Shift+Alt+C',
    run: async () => {
      const tab = ctx.tabs.getActiveTab()
      if (!tab) return
      const selection = ctx.tabs.getSelection(tab.id, tab.root)
      if (selection && selection.hasSelection) {
        const ref = formatFileRef(tab.relativePath, selection)
        const snippet = formatSelectionSnippet(
          tab.relativePath,
          tab.extension,
          tab.name,
          selection,
        )
        const ok = await copyToClipboard(snippet)
        ctx.tabs.showNotice(ok ? `Copied snippet (${ref})` : 'Could not copy to clipboard')
        return
      }
      const ref = formatFileRef(tab.relativePath, selection)
      const ok = await copyToClipboard(ref)
      ctx.tabs.showNotice(ok ? `Copied ${ref}` : 'Could not copy to clipboard')
    },
  })

  ctx.commands.register({
    id: 'settings.open',
    title: 'Settings…',
    shortcut: 'Mod+,',
    run: () => {
      ctx.settings.open()
    },
  })
}
