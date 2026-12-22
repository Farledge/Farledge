interface MarkProps {
  size?: number
  className?: string
}

/** Farledge brand mark: dark rounded tile with a quiet "F" and accent ledge. */
export function FarledgeMark({ size = 28, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="farledge-tile" x1="8" y1="4" x2="54" y2="62" gradientUnits="userSpaceOnUse">
          <stop stopColor="#1e232c" />
          <stop offset="1" stopColor="#0f1216" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="58" height="58" rx="14" fill="url(#farledge-tile)" />
      <rect x="3.75" y="3.75" width="56.5" height="56.5" rx="13.25" stroke="rgba(255,255,255,0.10)" strokeWidth="1.5" />
      <rect x="20" y="17" width="5" height="30" rx="2.4" fill="#edeef2" />
      <rect x="20" y="17" width="25" height="5" rx="2.4" fill="#edeef2" />
      <rect x="20" y="29.5" width="18" height="5" rx="2.4" fill="#edeef2" />
      <rect x="39" y="39.5" width="6" height="6" rx="2.2" fill="#6ea8fe" />
    </svg>
  )
}
