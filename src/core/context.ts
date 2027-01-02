import { Context } from 'cordis'
import type { WorkspaceService } from './services/workspace'
import type { FileHandlerService } from './services/fileHandlers'
import type { UiSlotService } from './services/uiSlots'
import type { CommandService } from './services/commands'
import type { TabService } from './services/tabs'
import type { GitService } from './services/git'
import type { TerminalService } from './services/terminal'
import type { SettingsService } from './services/settings'
import type { AnnotationService } from './services/annotations'
import type { CheckpointService } from './services/checkpoints'
import type { HistoryService } from './services/history'

declare module 'cordis' {
  interface Context {
    workspace: WorkspaceService
    fileHandlers: FileHandlerService
    uiSlots: UiSlotService
    commands: CommandService
    tabs: TabService
    git: GitService
    terminal: TerminalService
    settings: SettingsService
    annotations: AnnotationService
    checkpoints: CheckpointService
    history: HistoryService
  }
}

/** Create a fresh Cordis root context for the Farledge webview. */
export function createRootContext(): Context {
  return new Context()
}
