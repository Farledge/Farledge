import { Terminal } from 'lucide-react'
import { useCordis, useUiSlots } from '../../core/hooks/useCordis'
import { shortcutLabel } from '../../lib/format'

/** Status bar terminal toggle; highlighted while the bottom panel is open. */
export function TerminalStatusItem() {
  const ctx = useCordis()
  const slots = useUiSlots()
  const active = slots.bottomOpen && slots.activeBottomId === 'terminal'
  return (
    <button
      type="button"
      title={`Toggle terminal (${shortcutLabel('Mod+`')})`}
      aria-pressed={active}
      onClick={() => ctx.uiSlots.toggleBottomPanel('terminal')}
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors ${
        active
          ? 'bg-accent-soft text-accent'
          : 'text-muted hover:bg-hover hover:text-text'
      }`}
    >
      <Terminal size={11.5} />
      <span>Terminal</span>
      {active && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
    </button>
  )
}
