import { MessageSquareText } from 'lucide-react'
import { useAnnotations, useCordis } from '../../core/hooks/useCordis'

/** Quiet right-aligned status pill; hidden when the active project has no notes. */
export function ReviewStatusItem() {
  const ctx = useCordis()
  const annotations = useAnnotations()
  const count = annotations.root ? annotations.items.length : 0
  if (count === 0) return null

  return (
    <button
      type="button"
      title={`${count} review note${count === 1 ? '' : 's'} — open Review`}
      onClick={() => ctx.uiSlots.requestSidebarView('review')}
      className="inline-flex items-center gap-1 rounded-md bg-white/[0.045] px-1.5 py-0.5 text-muted transition-colors hover:bg-hover hover:text-text"
    >
      <MessageSquareText size={11} className="shrink-0 text-accent/90" />
      <span className="tabular-nums font-medium text-text/85">{count}</span>
    </button>
  )
}
