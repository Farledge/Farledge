import type { ReactNode } from 'react'
import { LoaderCircle, TriangleAlert, X } from 'lucide-react'
import type { RestoreProblem } from '../../core/ipc/checkpoints'
import type { RunningOperation } from '../../core/services/checkpoints'
import { progressFraction, progressText } from '../../lib/checkpointText'

const BUTTON =
  'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] transition-all disabled:cursor-default'

export function PrimaryButton(props: {
  type?: 'button' | 'submit'
  disabled?: boolean
  onClick?: () => void
  children: ReactNode
}) {
  return (
    <button
      type={props.type ?? 'button'}
      disabled={props.disabled}
      onClick={props.onClick}
      className={`${BUTTON} bg-accent font-semibold text-[#08111f] enabled:hover:brightness-110 disabled:bg-white/[0.05] disabled:text-faint`}
    >
      {props.children}
    </button>
  )
}

export function QuietButton(props: {
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className={`${BUTTON} bg-white/[0.07] font-medium text-text enabled:hover:bg-white/[0.11] disabled:text-faint`}
    >
      {props.children}
    </button>
  )
}

/** A message with optional actions below it. */
export function Notice({
  tone,
  onDismiss,
  children,
  actions,
}: {
  tone: 'neutral' | 'warning' | 'danger'
  onDismiss?: () => void
  children: ReactNode
  actions?: ReactNode
}) {
  const colors = {
    neutral: 'bg-white/[0.035] text-text/90',
    warning: 'bg-warning/10 text-warning',
    danger: 'bg-danger/10 text-danger',
  }[tone]
  return (
    <div
      role={tone === 'neutral' ? 'status' : 'alert'}
      className={`shrink-0 border-b border-border px-3 py-2 text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed ${colors}`}
    >
      <div className="flex items-start gap-2">
        {tone !== 'neutral' && <TriangleAlert size={13} className="mt-[3px] shrink-0" />}
        <div className="selectable min-w-0 flex-1 break-words">{children}</div>
        {onDismiss && (
          <button
            type="button"
            title="Dismiss"
            aria-label="Dismiss"
            onClick={onDismiss}
            className="icon-button -mr-1 h-5 w-5 shrink-0"
          >
            <X size={12} />
          </button>
        )}
      </div>
      {actions && <div className="mt-2 flex flex-wrap gap-1.5">{actions}</div>}
    </div>
  )
}

export function OperationProgress({
  operation,
  label,
  onCancel,
}: {
  operation: Pick<RunningOperation, 'progress' | 'cancelling'>
  /** For operations that do not report progress. */
  label?: string
  onCancel?: () => void
}) {
  const fraction = progressFraction(operation.progress)
  const text = operation.cancelling ? 'Stopping' : (label ?? progressText(operation.progress))
  return (
    <div className="shrink-0 border-b border-border px-3 py-2.5">
      <div className="flex items-center gap-2 text-[calc(11.5px*var(--ui-scale,1))] text-muted">
        <LoaderCircle size={12} className="shrink-0 animate-spin" />
        <span className="min-w-0 flex-1 truncate tabular-nums" title={text}>
          {text}
        </span>
        {onCancel && (
          <button
            type="button"
            disabled={operation.cancelling}
            onClick={onCancel}
            className="shrink-0 rounded px-1.5 py-0.5 text-muted transition-colors enabled:hover:bg-hover enabled:hover:text-text disabled:text-faint"
          >
            Cancel
          </button>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={text}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fraction === null ? undefined : Math.floor(fraction * 100)}
        className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.06]"
      >
        <div
          className={`h-full rounded-full bg-accent/80 ${fraction === null ? 'animate-soft-pulse w-full opacity-40' : 'transition-[width] duration-150'}`}
          style={fraction === null ? undefined : { width: `${fraction * 100}%` }}
        />
      </div>
    </div>
  )
}

const PROBLEMS_SHOWN = 20

export function ProblemList({ title, items }: { title: string; items: RestoreProblem[] }) {
  if (items.length === 0) return null
  return (
    <div className="mt-1.5">
      <div className="text-muted">{title}:</div>
      <ul className="max-h-40 overflow-y-auto">
        {items.slice(0, PROBLEMS_SHOWN).map((item) => (
          <li key={item.path} className="break-words">
            {item.path}
            {item.message && <span className="text-muted"> — {item.message}</span>}
          </li>
        ))}
      </ul>
      {items.length > PROBLEMS_SHOWN && (
        <div className="text-muted">
          …and {(items.length - PROBLEMS_SHOWN).toLocaleString()} more
        </div>
      )}
    </div>
  )
}
