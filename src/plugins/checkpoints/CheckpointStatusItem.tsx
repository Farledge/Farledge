import { useEffect } from 'react'
import { LoaderCircle, TriangleAlert } from 'lucide-react'
import { useCheckpoints, useCordis } from '../../core/hooks/useCordis'
import { progressFraction } from '../../lib/checkpointText'

/** Shown only while something is running or needs a decision. */
export function CheckpointStatusItem() {
  const ctx = useCordis()
  const { operation, overview, root } = useCheckpoints()
  const isInterrupted = overview?.restoreInterrupted === true && operation === null

  // Half-restored files must not go unnoticed, so bring up the choice once.
  useEffect(() => {
    if (!isInterrupted) return
    const timer = setTimeout(() => ctx.uiSlots.requestSidebarView('checkpoints'), 0)
    return () => clearTimeout(timer)
  }, [ctx, isInterrupted, root])

  const open = () => ctx.uiSlots.requestSidebarView('checkpoints')

  if (isInterrupted) {
    return (
      <button
        type="button"
        title="A restore was interrupted. Click to finish or undo it."
        onClick={open}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-warning transition-colors hover:bg-hover"
      >
        <TriangleAlert size={11} />
        Restore interrupted
      </button>
    )
  }

  if (!operation || operation.kind === 'comparing') return null
  const fraction = progressFraction(operation.progress)
  return (
    <button
      type="button"
      title="Show checkpoints"
      onClick={open}
      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-muted transition-colors hover:bg-hover hover:text-text"
    >
      <LoaderCircle size={11} className="animate-spin" />
      {operation.kind === 'saving' ? 'Saving checkpoint' : 'Restoring'}
      {fraction !== null && (
        <span className="tabular-nums">{Math.floor(fraction * 100)}%</span>
      )}
    </button>
  )
}
