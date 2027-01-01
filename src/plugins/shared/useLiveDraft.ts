import { useEffect, useRef, useState } from 'react'
import type { Context } from 'cordis'
import type { Tab } from '../../core/services/tabs'

/**
 * Subscribe to non-reactive live draft updates for a tab so preview viewers
 * stay synced while the same file is edited in another split pane.
 */
export function useLiveDraft(ctx: Context, tab: Tab, enabled: boolean): string | undefined {
  const [, setTick] = useState(0)
  const latestDraft = enabled && tab.dirty ? ctx.tabs.getDraft(tab.id, tab.root) : undefined
  const renderedDraftRef = useRef(latestDraft)
  renderedDraftRef.current = latestDraft

  useEffect(() => {
    if (!enabled) return
    let frame = 0
    let cancelled = false

    const off = ctx.tabs.onDraftChange((payload) => {
      if (payload.root !== tab.root || payload.tabId !== tab.id) return
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (!cancelled) setTick((value) => value + 1)
      })
    })

    // Close the tiny window where a draft changes between render and subscribing.
    if (tab.dirty && ctx.tabs.getDraft(tab.id, tab.root) !== renderedDraftRef.current) {
      setTick((value) => value + 1)
    }

    return () => {
      cancelled = true
      if (frame) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      off()
    }
  }, [ctx, enabled, tab.root, tab.id, tab.dirty])

  return latestDraft
}
