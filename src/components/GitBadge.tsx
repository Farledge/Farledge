export type GitBadgeCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '!' | string

export function gitBadgeColor(code: string): string {
  switch (code) {
    case 'M':
      return 'text-warning'
    case 'A':
      return 'text-success'
    case 'D':
      return 'text-danger'
    case 'R':
    case 'C':
      return 'text-accent'
    case 'U':
      return 'text-sky-300'
    case '!':
      return 'text-danger'
    default:
      return 'text-muted'
  }
}

interface GitBadgeProps {
  code: string
  label: string
  className?: string
}

/** Compact single-letter Git status badge used in Explorer and Source Control. */
export function GitBadge({ code, label, className = '' }: GitBadgeProps) {
  return (
    <span
      title={label}
      aria-label={label}
      className={`inline-flex h-[15px] min-w-[15px] shrink-0 items-center justify-center rounded bg-white/[0.05] px-0.5 font-mono text-[9.5px] leading-none font-bold ${gitBadgeColor(code)} ${className}`}
    >
      {code}
    </span>
  )
}
