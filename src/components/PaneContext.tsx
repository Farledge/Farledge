import { createContext, useContext } from 'react'

export const PaneIdContext = createContext<string | undefined>(undefined)

/** Returns the split pane id enclosing the current viewer, when rendered in a pane. */
export function usePaneId(): string | undefined {
  return useContext(PaneIdContext)
}
