import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/index.css'
import { createRootContext } from './core/context'
import { FileHandlerService } from './core/services/fileHandlers'
import { UiSlotService } from './core/services/uiSlots'
import { CommandService } from './core/services/commands'
import { WorkspaceService } from './core/services/workspace'
import { GitService } from './core/services/git'
import { TerminalService } from './core/services/terminal'
import { TabService } from './core/services/tabs'
import { SettingsService } from './core/services/settings'
import { AnnotationService } from './core/services/annotations'
import { CHECKPOINTS_ENABLED } from './core/features'
import { CheckpointService } from './core/services/checkpoints'
import { HistoryService } from './core/services/history'
import { registerCoreCommands } from './core/registerCommands'
import { installControlBridge } from './core/controlBridge'
import { sessionBootstrap, sessionTakeWindowRestore } from './core/ipc/session'
import { CordisProvider } from './core/hooks/useCordis'
import { explorerPlugin } from './plugins/explorer'
import { gitPlugin } from './plugins/git'
import { diffPlugin } from './plugins/diff'
import { terminalPlugin } from './plugins/terminal'
import { markdownPlugin } from './plugins/viewer-markdown'
import { imagePlugin, svgPlugin } from './plugins/viewer-image'
import { codePlugin } from './plugins/viewer-code'
import { pdfPlugin } from './plugins/viewer-pdf'
import { mediaPlugin } from './plugins/viewer-media'
import { tablePlugin } from './plugins/viewer-table'
import { htmlPlugin } from './plugins/viewer-html'
import { fallbackPlugin } from './plugins/viewer-fallback'
import { reviewPlugin } from './plugins/review'
import { checkpointsPlugin } from './plugins/checkpoints'
import { historyPlugin } from './plugins/history'
import { comparePlugin } from './plugins/compare'
import { App } from './App'

async function bootstrap(): Promise<void> {
  const ctx = createRootContext()

  // Core services (registered statically in dependency order).
  await ctx.plugin(FileHandlerService)
  await ctx.plugin(UiSlotService)
  await ctx.plugin(CommandService)
  await ctx.plugin(SettingsService)
  await ctx.plugin(WorkspaceService)
  await ctx.plugin(GitService)
  await ctx.plugin(TerminalService)
  await ctx.plugin(TabService)
  await ctx.plugin(AnnotationService)
  if (CHECKPOINTS_ENABLED) await ctx.plugin(CheckpointService)
  await ctx.plugin(HistoryService)
  registerCoreCommands(ctx)

  // Static plugins: each contributes a sidebar view and/or lazy viewer handlers.
  await ctx.plugin(explorerPlugin)
  await ctx.plugin(gitPlugin)
  await ctx.plugin(historyPlugin)
  if (CHECKPOINTS_ENABLED) await ctx.plugin(checkpointsPlugin)
  await ctx.plugin(diffPlugin)
  if (CHECKPOINTS_ENABLED) await ctx.plugin(comparePlugin)
  await ctx.plugin(terminalPlugin)
  await ctx.plugin(markdownPlugin)
  await ctx.plugin(imagePlugin)
  await ctx.plugin(svgPlugin)
  await ctx.plugin(pdfPlugin)
  await ctx.plugin(mediaPlugin)
  await ctx.plugin(tablePlugin)
  await ctx.plugin(htmlPlugin)
  await ctx.plugin(codePlugin)
  await ctx.plugin(fallbackPlugin)
  await ctx.plugin(reviewPlugin)

  // Local CLI control plane: listens for commands forwarded by Rust.
  const stopControlBridge = await installControlBridge(ctx)

  // Multi-window: URL params decide what this window restores or seeds.
  const params = new URLSearchParams(window.location.search)
  const initialProject = params.get('project')
  const restoreToken = params.get('restore')
  const workspaceId = params.get('workspace')

  if (initialProject) {
    try {
      await ctx.workspace.openProject(initialProject)
    } catch (error) {
      console.error('[farledge] failed to open project from URL', error)
    }
    ctx.workspace.enableSessionPersistence()
  } else if (restoreToken) {
    try {
      const session = await sessionTakeWindowRestore(restoreToken)
      if (session) await ctx.workspace.restoreWindowSession(session)
    } catch (error) {
      console.error('[farledge] failed to restore window session', error)
    }
    ctx.workspace.enableSessionPersistence()
  } else if (workspaceId) {
    try {
      await ctx.workspace.openWorkspace(workspaceId)
    } catch (error) {
      console.error('[farledge] failed to open workspace from URL', error)
    }
    ctx.workspace.enableSessionPersistence()
  } else if (params.get('window') === 'new') {
    // Explicitly requested blank window.
    ctx.workspace.enableSessionPersistence()
  } else {
    try {
      const result = await sessionBootstrap()
      if (result.session) {
        await ctx.workspace.restoreWindowSession(result.session)
      } else if (result.needsLegacyMigration) {
        await ctx.workspace.migrateLegacySession()
      }
    } catch (error) {
      console.error('[farledge] failed to bootstrap window session', error)
    }
    ctx.workspace.enableSessionPersistence()
  }
  void ctx.workspace.refreshWorkspaces()

  const container = document.getElementById('root')
  if (!container) throw new Error('Root element #root not found')

  createRoot(container).render(
    <StrictMode>
      <CordisProvider ctx={ctx}>
        <App />
      </CordisProvider>
    </StrictMode>,
  )

  // Best-effort cleanup of all project scopes; Rust WindowEvent::Destroyed is the safety net.
  window.addEventListener('beforeunload', () => {
    stopControlBridge()
    void ctx.workspace.closeAllProjects()
  })
}

void bootstrap().catch((error) => {
  console.error('[farledge] bootstrap failed', error)
  const container = document.getElementById('root')
  if (container) {
    container.innerHTML =
      '<div style="height:100%;display:flex;align-items:center;justify-content:center;color:#f07178;font:13px -apple-system,sans-serif;padding:24px;text-align:center">Farledge failed to start. See the developer console for details.</div>'
  }
})
