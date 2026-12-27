import { useEffect, useState } from 'react'
import type { Context } from 'cordis'
import type { Tab } from '../../core/services/tabs'

/**
 * Subscribe to non-reactive live draft updates for a tab so preview viewers
 * stay synced while the same file is edited in another split pane.
 */
export function useLiveDraft(ctx: Context, tab: Tab, enabled: boolean): string | undefined {
  const [liveDraft, setLiveDraft] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) {
      setLiveDraft(null)
      return
    }
    let frame = 0
    let latest: string | null = null
    let cancelled = false

    const off = ctx.tabs.onDraftChange((payload) => {
      if (payload.root !== tab.root || payload.tabId !== tab.id) return
      latest = payload.text
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (!cancelled) setLiveDraft(latest)
      })
    })

    return () => {
      cancelled = true
      if (frame) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      off()
    }
  }, [ctx, enabled, tab.root, tab.id])

  useEffect(() => {
    if (!tab.dirty) setLiveDraft(null)
  }, [tab.dirty, tab.externalRevision])

  if (!tab.dirty) return undefined
  return liveDraft ?? ctx.tabs.getDraft(tab.id, tab.root)
}
