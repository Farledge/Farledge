import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyToClipboard } from '../lib/contextFormat'

export interface CopyRefButtonProps {
  /** Static text to copy; ignored when `getText` is provided. */
  text?: string
  /** Read the text on demand (e.g. live editor selection). */
  getText?: () => string | Promise<string>
  /** Optional visible label; the button is icon-only when omitted. */
  label?: string
  title?: string
  className?: string
  iconSize?: number
  disabled?: boolean
  onCopied?: (ok: boolean, text: string) => void
}

/**
 * Compact copy button with a transient Check confirmation. Stops click
 * propagation so it can sit inside clickable explorer rows.
 */
export function CopyRefButton({
  text,
  getText,
  label,
  title,
  className,
  iconSize = 12.5,
  disabled = false,
  onCopied,
}: CopyRefButtonProps) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  const handleClick = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (disabled) return
    let value = text ?? ''
    if (getText) {
      try {
        value = await getText()
      } catch {
        onCopied?.(false, '')
        return
      }
    }
    const ok = await copyToClipboard(value)
    onCopied?.(ok, value)
    if (!ok) return
    setCopied(true)
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, 1500)
  }

  const baseClass =
    className ??
    (label
      ? 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-text'
      : 'icon-button h-7 w-7')

  return (
    <button
      type="button"
      disabled={disabled}
      title={title ?? label ?? 'Copy reference'}
      aria-label={label ?? title ?? 'Copy reference'}
      onClick={(event) => void handleClick(event)}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
      }}
      className={baseClass}
    >
      {copied ? (
        <Check size={iconSize} className="shrink-0 text-success" />
      ) : (
        <Copy size={iconSize} className="shrink-0" />
      )}
      {label && <span>{copied ? 'Copied' : label}</span>}
    </button>
  )
}
