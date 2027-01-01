import type { ReactNode } from 'react'

export function SettingsSection({
  title,
  description,
  badge,
  children,
}: {
  title: string
  description: string
  badge?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="rounded-2xl border border-border bg-white/[0.018] p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[12px] font-semibold tracking-[0.02em] text-text">{title}</h2>
          <p className="mt-0.5 text-[11px] text-faint">{description}</p>
        </div>
        {badge && <div className="shrink-0">{badge}</div>}
      </div>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  )
}

export function FieldRow({
  label,
  description,
  children,
}: {
  label: string
  description?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-[140px] flex-1">
        <div className="text-[12px] font-medium text-text/90">{label}</div>
        {description && (
          <div className="mt-0.5 text-[10.5px] leading-relaxed text-faint">{description}</div>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  )
}

export function ToggleSwitch({
  checked,
  label,
  onChange,
}: {
  checked: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
        checked
          ? 'border-accent/60 bg-accent/80'
          : 'border-border-strong bg-white/[0.07] hover:bg-white/[0.1]'
      }`}
    >
      <span
        className="absolute top-1/2 left-0 h-[16px] w-[16px] rounded-full bg-white shadow-sm transition-transform duration-150"
        style={{ transform: `translate(${checked ? 19 : 3}px, -50%)` }}
      />
    </button>
  )
}

export function SegmentedControl<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T
  options: readonly { value: T; label: string }[]
  label: string
  onChange: (next: T) => void
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex items-center rounded-lg border border-border bg-app/60 p-0.5"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
            value === option.value
              ? 'bg-white/[0.09] text-text'
              : 'text-muted hover:text-text'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
