import {
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { Context } from 'cordis'
import type { WorkspaceSnapshot } from '../services/workspace'
import type { TabsSnapshot } from '../services/tabs'
import type { UiSlotsSnapshot } from '../services/uiSlots'
import type { CommandSnapshotItem } from '../services/commands'
import type { FileHandler } from '../services/fileHandlers'
import type { GitSnapshot } from '../services/git'
import type { TerminalSnapshot } from '../services/terminal'
import type { SettingsSnapshot } from '../services/settings'
import type { AnnotationsSnapshot } from '../services/annotations'
import type { CheckpointsSnapshot } from '../services/checkpoints'
import type { HistorySnapshot } from '../services/history'

const CordisContext = createContext<Context | null>(null)

export function CordisProvider({ ctx, children }: { ctx: Context; children: ReactNode }) {
  return <CordisContext.Provider value={ctx}>{children}</CordisContext.Provider>
}

export function useCordis(): Context {
  const ctx = useContext(CordisContext)
  if (!ctx) throw new Error('useCordis must be used inside <CordisProvider>')
  return ctx
}

/** Subscribe to an external store bound to a Cordis service snapshot. */
export function useServiceSnapshot<T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => T,
): T {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useWorkspace(): WorkspaceSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.workspace.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.workspace.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useTabs(): TabsSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.tabs.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.tabs.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useUiSlots(): UiSlotsSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.uiSlots.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.uiSlots.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useCommands(): readonly CommandSnapshotItem[] {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.commands.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.commands.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useFileHandlers(): readonly FileHandler[] {
  const ctx = useCordis()
  const subscribe = useCallback(
    (listener: () => void) => ctx.fileHandlers.subscribe(listener),
    [ctx],
  )
  const getSnapshot = useCallback(() => ctx.fileHandlers.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useGit(): GitSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.git.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.git.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useTerminal(): TerminalSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.terminal.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.terminal.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useSettings(): SettingsSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.settings.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.settings.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useAnnotations(): AnnotationsSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.annotations.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.annotations.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useCheckpoints(): CheckpointsSnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.checkpoints.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.checkpoints.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}

export function useHistory(): HistorySnapshot {
  const ctx = useCordis()
  const subscribe = useCallback((listener: () => void) => ctx.history.subscribe(listener), [ctx])
  const getSnapshot = useCallback(() => ctx.history.getSnapshot(), [ctx])
  return useServiceSnapshot(subscribe, getSnapshot)
}
