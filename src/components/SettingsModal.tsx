import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Minus, Plus, RotateCcw, X } from 'lucide-react'
import { useCordis, useSettings } from '../core/hooks/useCordis'
import { confirmAction } from '../core/dialog'
import {
  DEFAULT_MONO_STACK,
  DEFAULT_SANS_STACK,
  WATCHER_IGNORE_PRESETS,
  normalizeIgnorePattern,
  normalizeIgnorePatternList,
  resolveActiveIgnorePatterns,
  resolveFontStack,
  resolveMarkdownFontStack,
  terminalLineHeightFromMono,
  type DiffDefaultMode,
  type MarkdownMaxWidth,
  type PartialSettingsPatch,
  type TerminalCursorStyle,
} from '../core/services/settings'
import { shortcutLabel } from '../lib/format'

const CUSTOM_FONT = '__custom__'

interface FontPreset {
  value: string
  label: string
}

const UI_FONT_PRESETS: readonly FontPreset[] = [
  { value: '', label: 'System Default' },
  { value: 'Inter', label: 'Inter' },
  { value: 'SF Pro Text', label: 'SF Pro Text' },
  { value: 'PingFang SC', label: 'PingFang SC' },
  { value: 'system-ui', label: 'System UI' },
]

const MONO_FONT_PRESETS: readonly FontPreset[] = [
  { value: '', label: 'Default Mono' },
  { value: 'SF Mono', label: 'SF Mono' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono' },
  { value: 'Fira Code', label: 'Fira Code' },
  { value: 'Geist Mono', label: 'Geist Mono' },
  { value: 'Maple Mono', label: 'Maple Mono' },
  { value: 'Menlo', label: 'Menlo' },
]

const MARKDOWN_FONT_PRESETS: readonly FontPreset[] = [
  { value: '', label: 'Follow Interface' },
  { value: 'Georgia, serif', label: 'Georgia / Serif' },
  { value: 'New York', label: 'New York' },
  { value: 'LXGW WenKai', label: 'LXGW WenKai' },
]

const READING_WIDTH_OPTIONS: readonly { value: MarkdownMaxWidth; label: string }[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'wide', label: 'Wide' },
  { value: 'full', label: 'Full' },
]

const DIFF_MODE_OPTIONS: readonly { value: DiffDefaultMode; label: string }[] = [
  { value: 'split', label: 'Side by Side' },
  { value: 'unified', label: 'Unified' },
]

const CURSOR_STYLE_OPTIONS: readonly { value: TerminalCursorStyle; label: string }[] = [
  { value: 'bar', label: 'Bar' },
  { value: 'block', label: 'Block' },
  { value: 'underline', label: 'Underline' },
]

function formatNumber(value: number): string {
  return String(Number(value.toFixed(2)))
}

function SettingsSection({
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

function FieldRow({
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

function ToggleSwitch({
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

function SegmentedControl<T extends string>({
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

function NumberControl({
  label,
  value,
  min,
  max,
  step,
  suffix = '',
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  suffix?: string
  onChange: (next: number) => void
}) {
  const decimals = step < 0.1 ? 2 : step < 1 ? 1 : 0
  const commit = (next: number) => {
    const clamped = Math.min(max, Math.max(min, next))
    onChange(Number(clamped.toFixed(decimals)))
  }
  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        aria-label={`Decrease ${label}`}
        disabled={value <= min}
        onClick={() => commit(value - step)}
        className="icon-button h-6 w-6 border border-border bg-white/[0.025] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
      >
        <Minus size={11.5} />
      </button>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => commit(Number(event.target.value))}
        className="h-1.5 w-24 cursor-pointer accent-[#6ea8fe]"
      />
      <button
        type="button"
        aria-label={`Increase ${label}`}
        disabled={value >= max}
        onClick={() => commit(value + step)}
        className="icon-button h-6 w-6 border border-border bg-white/[0.025] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent"
      >
        <Plus size={11.5} />
      </button>
      <span className="w-[58px] shrink-0 text-right text-[11.5px] tabular-nums text-muted">
        {formatNumber(value)}
        {suffix ? ` ${suffix}` : ''}
      </span>
    </div>
  )
}

function FontFamilySelector({
  value,
  presets,
  placeholder,
  onChange,
}: {
  value: string
  presets: readonly FontPreset[]
  placeholder: string
  onChange: (next: string) => void
}) {
  const isPreset = presets.some((preset) => preset.value === value)
  const [customMode, setCustomMode] = useState(() => value.trim() !== '' && !isPreset)
  const typedRef = useRef(false)
  const previousRef = useRef(value)

  useEffect(() => {
    if (previousRef.current === value) return
    previousRef.current = value
    if (typedRef.current) {
      typedRef.current = false
      return
    }
    const presetValue = presets.some((preset) => preset.value === value)
    if (!presetValue && value.trim() !== '') setCustomMode(true)
    else if (presetValue) setCustomMode(false)
  }, [value, presets])

  const selected = customMode || (!isPreset && value.trim() !== '') ? CUSTOM_FONT : value

  return (
    <div className="flex flex-col items-end gap-1.5">
      <select
        aria-label="Font family"
        value={selected}
        onChange={(event) => {
          const next = event.target.value
          if (next === CUSTOM_FONT) {
            setCustomMode(true)
            return
          }
          setCustomMode(false)
          onChange(next)
        }}
        className="w-[168px] rounded-lg border border-border bg-app/70 px-2.5 py-1.5 text-[12px] text-text outline-none focus:border-accent/50"
      >
        {presets.map((preset) => (
          <option key={preset.value || 'default'} value={preset.value}>
            {preset.label}
          </option>
        ))}
        <option value={CUSTOM_FONT}>Custom…</option>
      </select>
      {customMode && (
        <input
          type="text"
          aria-label="Custom font family"
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(event) => {
            typedRef.current = true
            onChange(event.target.value)
          }}
          className="w-[220px] rounded-lg border border-border bg-app/70 px-2.5 py-1.5 text-[12px] text-text outline-none placeholder:text-faint focus:border-accent/50"
        />
      )}
    </div>
  )
}

function ScrollbackInput({
  value,
  min,
  max,
  onChange,
}: {
  value: number
  min: number
  max: number
  onChange: (next: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setDraft(String(value))
  }, [value, focused])

  const clamp = (next: number) => Math.min(max, Math.max(min, Math.round(next)))
  const commit = (raw: string) => {
    const parsed = Number(raw.trim())
    if (raw.trim() === '' || !Number.isFinite(parsed)) {
      setDraft(String(value))
      return
    }
    const clamped = clamp(parsed)
    onChange(clamped)
    setDraft(String(clamped))
  }

  return (
    <input
      type="number"
      aria-label="Scrollback lines"
      min={min}
      max={max}
      step={100}
      value={draft}
      onFocus={(event) => {
        setFocused(true)
        event.currentTarget.select()
      }}
      onChange={(event) => {
        const raw = event.target.value
        setDraft(raw)
        const parsed = Number(raw)
        if (raw.trim() !== '' && Number.isFinite(parsed)) {
          onChange(clamp(parsed))
        }
      }}
      onBlur={(event) => {
        setFocused(false)
        commit(event.target.value)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commit(draft)
          event.currentTarget.blur()
        }
      }}
      className="w-[108px] rounded-lg border border-border bg-app/70 px-2.5 py-1.5 text-right text-[12px] tabular-nums text-text outline-none focus:border-accent/50"
    />
  )
}

function samePatternList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every(
    (pattern, index) =>
      normalizeIgnorePattern(pattern).toLowerCase() ===
      normalizeIgnorePattern(b[index] ?? '').toLowerCase(),
  )
}

function sameExactPatternList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((pattern, index) => pattern === b[index])
}

function PatternChips({
  patterns,
  dimmed = false,
  addLabel,
  onChange,
}: {
  patterns: string[]
  dimmed?: boolean
  addLabel: string
  onChange: (next: string[]) => void
}) {
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const editingIndexRef = useRef<number | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [addDraft, setAddDraft] = useState('')
  const skipAddBlurRef = useRef(false)

  useEffect(() => {
    if (editingIndex !== null && editingIndex >= patterns.length) {
      editingIndexRef.current = null
      setEditingIndex(null)
    }
  }, [editingIndex, patterns.length])

  const startEdit = (index: number) => {
    editingIndexRef.current = index
    setEditingIndex(index)
    setEditDraft(patterns[index] ?? '')
  }

  const cancelEdit = () => {
    editingIndexRef.current = null
    setEditingIndex(null)
  }

  const commitEdit = () => {
    const index = editingIndexRef.current
    if (index === null) return
    editingIndexRef.current = null
    setEditingIndex(null)
    const normalized = normalizeIgnorePattern(editDraft)
    if (!normalized) return
    const next = patterns.map((pattern, i) => (i === index ? normalized : pattern))
    const deduped = normalizeIgnorePatternList(next, patterns)
    if (!sameExactPatternList(deduped, patterns)) onChange(deduped)
  }

  const removePattern = (index: number) => {
    const current = editingIndexRef.current
    if (current === index) cancelEdit()
    else if (current !== null && current > index) {
      editingIndexRef.current = current - 1
      setEditingIndex(current - 1)
    }
    onChange(patterns.filter((_, i) => i !== index))
  }

  const addPatterns = (raw: string[]) => {
    const next = normalizeIgnorePatternList([...patterns, ...raw], patterns)
    if (!sameExactPatternList(next, patterns)) onChange(next)
  }

  const commitAdd = () => {
    if (!addDraft.trim()) {
      setAddDraft('')
      return
    }
    addPatterns(addDraft.split(','))
    setAddDraft('')
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className={`flex flex-wrap items-center gap-1.5 ${dimmed ? 'opacity-50' : ''}`}>
        {patterns.map((pattern, index) =>
          editingIndex === index ? (
            <input
              key={`edit-${index}`}
              type="text"
              aria-label={`Edit ${pattern}`}
              data-watcher-pattern-editor="true"
              value={editDraft}
              autoFocus
              spellCheck={false}
              onChange={(event) => setEditDraft(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onBlur={commitEdit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.stopPropagation()
                  commitEdit()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  cancelEdit()
                }
              }}
              className="h-6 w-[140px] rounded-md border border-accent/50 bg-app/70 px-2 font-mono text-[10.5px] text-text outline-none"
            />
          ) : (
            <span
              key={`${pattern}-${index}`}
              className="inline-flex h-6 max-w-full items-center gap-0.5 rounded-md border border-border bg-app/60 pr-0.5 pl-2 font-mono text-[10.5px] text-text/85"
            >
              <button
                type="button"
                title="Click to edit"
                onClick={() => startEdit(index)}
                className="cursor-text truncate font-mono text-[10.5px] text-text/85"
              >
                {pattern}
              </button>
              <button
                type="button"
                aria-label={`Remove ${pattern}`}
                title="Remove pattern"
                onClick={() => removePattern(index)}
                className="rounded p-0.5 text-faint transition-colors hover:bg-white/[0.08] hover:text-text"
              >
                <X size={10} />
              </button>
            </span>
          ),
        )}
        {patterns.length === 0 && editingIndex === null && (
          <span className="text-[10.5px] text-faint">No patterns</span>
        )}
      </div>
      <div>
        <input
          type="text"
          aria-label={addLabel}
          value={addDraft}
          placeholder="+ Add pattern"
          spellCheck={false}
          data-watcher-pattern-editor="true"
          onChange={(event) => {
            const raw = event.target.value
            if (raw.includes(',')) {
              const parts = raw.split(',')
              const rest = parts.pop() ?? ''
              addPatterns(parts)
              setAddDraft(rest)
            } else {
              setAddDraft(raw)
            }
          }}
          onBlur={() => {
            if (skipAddBlurRef.current) {
              skipAddBlurRef.current = false
              return
            }
            commitAdd()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              commitAdd()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              skipAddBlurRef.current = true
              setAddDraft('')
              event.currentTarget.blur()
            }
          }}
          className="h-6 w-[150px] rounded-md border border-dashed border-border bg-transparent px-2 font-mono text-[10.5px] text-text outline-none placeholder:text-faint focus:border-accent/50"
        />
      </div>
    </div>
  )
}

export function SettingsModal() {
  const ctx = useCordis()
  const { isOpen, settings } = useSettings()
  const [resetKey, setResetKey] = useState(0)

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('[data-watcher-pattern-editor]')) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      ctx.settings.close()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [isOpen, ctx])

  if (!isOpen) return null

  const update = (patch: PartialSettingsPatch) => ctx.settings.update(patch)
  const uiFontStack = resolveFontStack(settings.ui.fontFamily, DEFAULT_SANS_STACK)
  const monoFontStack = resolveFontStack(settings.mono.fontFamily, DEFAULT_MONO_STACK)
  const markdownFontStack = resolveMarkdownFontStack(settings.markdown.fontFamily)
  const terminalLineHeight = terminalLineHeightFromMono(settings.mono.lineHeight)
  const activeIgnorePatterns = resolveActiveIgnorePatterns(settings.watcher)

  const handleReset = async () => {
    const ok = await confirmAction('Reset all settings to their defaults?', {
      title: 'Reset Settings',
      okLabel: 'Reset',
    })
    if (ok) {
      ctx.settings.reset()
      setResetKey((key) => key + 1)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1.5px]"
      onClick={() => ctx.settings.close()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(event) => event.stopPropagation()}
        style={{ colorScheme: 'dark' }}
        className="animate-fade-in flex max-h-[min(780px,calc(100vh-32px))] w-full max-w-[740px] flex-col overflow-hidden rounded-2xl border border-border-strong bg-panel/95 text-[13px] text-text shadow-2xl shadow-black/50 backdrop-blur-xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-[15px] font-semibold tracking-tight text-text">Settings</h1>
              <kbd className="rounded border border-border-strong bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-faint">
                {shortcutLabel('Mod+,')}
              </kbd>
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
              Appearance, editor, terminal and workspace preferences — changes apply live.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleReset()}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.06] hover:text-text"
            >
              <RotateCcw size={11.5} />
              Reset defaults
            </button>
            <button
              type="button"
              title="Close (Esc)"
              aria-label="Close settings"
              onClick={() => ctx.settings.close()}
              className="icon-button h-7 w-7"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div key={resetKey} className="flex flex-col gap-4">
            <SettingsSection
              title="Typography"
              description="Three independent type groups. Each updates its area immediately."
            >
              <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
                <div className="mb-3 flex items-baseline justify-between gap-2">
                  <h3 className="text-[12px] font-semibold text-text">Interface</h3>
                  <span className="text-[10.5px] text-faint">UI chrome</span>
                </div>
                <div className="flex flex-col gap-2.5">
                  <FieldRow label="Font">
                    <FontFamilySelector
                      value={settings.ui.fontFamily}
                      presets={UI_FONT_PRESETS}
                      placeholder="e.g. Inter, PingFang SC"
                      onChange={(fontFamily) => update({ ui: { fontFamily } })}
                    />
                  </FieldRow>
                  <FieldRow label="Font size">
                    <NumberControl
                      label="Interface font size"
                      value={settings.ui.fontSize}
                      min={11}
                      max={18}
                      step={0.5}
                      suffix="px"
                      onChange={(fontSize) => update({ ui: { fontSize } })}
                    />
                  </FieldRow>
                  <div className="rounded-lg border border-border/70 bg-app/60 px-3 py-2">
                    <div
                      className="truncate text-text/90"
                      style={{ fontFamily: uiFontStack, fontSize: settings.ui.fontSize }}
                    >
                      The quick brown fox jumps over the lazy dog.
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
                <div className="mb-3 flex items-baseline justify-between gap-2">
                  <h3 className="text-[12px] font-semibold text-text">
                    Code &amp; Terminal (Monospace)
                  </h3>
                  <span className="text-[10.5px] text-faint">Editors, diffs, terminal</span>
                </div>
                <div className="flex flex-col gap-2.5">
                  <FieldRow label="Font">
                    <FontFamilySelector
                      value={settings.mono.fontFamily}
                      presets={MONO_FONT_PRESETS}
                      placeholder="e.g. JetBrains Mono, Fira Code"
                      onChange={(fontFamily) => update({ mono: { fontFamily } })}
                    />
                  </FieldRow>
                  <FieldRow label="Font size">
                    <NumberControl
                      label="Monospace font size"
                      value={settings.mono.fontSize}
                      min={10}
                      max={22}
                      step={0.5}
                      suffix="px"
                      onChange={(fontSize) => update({ mono: { fontSize } })}
                    />
                  </FieldRow>
                  <FieldRow label="Line height">
                    <NumberControl
                      label="Monospace line height"
                      value={settings.mono.lineHeight}
                      min={1.2}
                      max={2.2}
                      step={0.05}
                      onChange={(lineHeight) => update({ mono: { lineHeight } })}
                    />
                  </FieldRow>
                  <p className="text-[10.5px] text-faint">
                    Terminal line height scales slightly tighter — currently{' '}
                    {formatNumber(terminalLineHeight)}.
                  </p>
                  <div className="rounded-lg border border-border/70 bg-app/60 px-3 py-2">
                    <div
                      className="truncate text-text/90"
                      style={{
                        fontFamily: monoFontStack,
                        fontSize: settings.mono.fontSize,
                        lineHeight: settings.mono.lineHeight,
                      }}
                    >
                      const settings = await readSettings()
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
                <div className="mb-3 flex items-baseline justify-between gap-2">
                  <h3 className="text-[12px] font-semibold text-text">Markdown Preview</h3>
                  <span className="text-[10.5px] text-faint">Reading view</span>
                </div>
                <div className="flex flex-col gap-2.5">
                  <FieldRow label="Font">
                    <FontFamilySelector
                      value={settings.markdown.fontFamily}
                      presets={MARKDOWN_FONT_PRESETS}
                      placeholder="e.g. LXGW WenKai, PingFang SC"
                      onChange={(fontFamily) => update({ markdown: { fontFamily } })}
                    />
                  </FieldRow>
                  <FieldRow label="Font size">
                    <NumberControl
                      label="Markdown font size"
                      value={settings.markdown.fontSize}
                      min={11}
                      max={24}
                      step={0.5}
                      suffix="px"
                      onChange={(fontSize) => update({ markdown: { fontSize } })}
                    />
                  </FieldRow>
                  <FieldRow label="Line height">
                    <NumberControl
                      label="Markdown line height"
                      value={settings.markdown.lineHeight}
                      min={1.2}
                      max={2.2}
                      step={0.05}
                      onChange={(lineHeight) => update({ markdown: { lineHeight } })}
                    />
                  </FieldRow>
                  <FieldRow label="Reading width">
                    <SegmentedControl
                      label="Markdown reading width"
                      value={settings.markdown.maxWidth}
                      options={READING_WIDTH_OPTIONS}
                      onChange={(maxWidth) => update({ markdown: { maxWidth } })}
                    />
                  </FieldRow>
                  <div className="rounded-lg border border-border/70 bg-app/60 px-3 py-2">
                    <div
                      className="truncate text-text/90"
                      style={{
                        fontFamily: markdownFontStack,
                        fontSize: settings.markdown.fontSize,
                        lineHeight: settings.markdown.lineHeight,
                      }}
                    >
                      A quiet workbench for browsing, reading and lightly editing a project.
                    </div>
                  </div>
                </div>
              </div>
            </SettingsSection>

            <SettingsSection
              title="Editor & Diff"
              description="Code editing comfort and how new diff tabs open."
            >
              <FieldRow
                label="Code editor word wrap"
                description="Wrap long lines in code editors without resetting open drafts."
              >
                <ToggleSwitch
                  label="Code editor word wrap"
                  checked={settings.editor.wordWrap}
                  onChange={(wordWrap) => update({ editor: { wordWrap } })}
                />
              </FieldRow>
              <FieldRow
                label="Default diff view"
                description="New diff tabs open in this layout; per-tab toggles stay local."
              >
                <SegmentedControl
                  label="Default diff view"
                  value={settings.diff.defaultMode}
                  options={DIFF_MODE_OPTIONS}
                  onChange={(defaultMode) => update({ diff: { defaultMode } })}
                />
              </FieldRow>
              <FieldRow
                label="Collapse unchanged sections by default"
                description="Hide long unchanged regions when a diff opens."
              >
                <ToggleSwitch
                  label="Collapse unchanged sections by default"
                  checked={settings.diff.collapseUnchanged}
                  onChange={(collapseUnchanged) => update({ diff: { collapseUnchanged } })}
                />
              </FieldRow>
            </SettingsSection>

            <SettingsSection
              title="Terminal"
              description="Live settings for every open terminal session."
            >
              <FieldRow label="Cursor style">
                <SegmentedControl
                  label="Terminal cursor style"
                  value={settings.terminal.cursorStyle}
                  options={CURSOR_STYLE_OPTIONS}
                  onChange={(cursorStyle) => update({ terminal: { cursorStyle } })}
                />
              </FieldRow>
              <FieldRow label="Cursor blink">
                <ToggleSwitch
                  label="Terminal cursor blink"
                  checked={settings.terminal.cursorBlink}
                  onChange={(cursorBlink) => update({ terminal: { cursorBlink } })}
                />
              </FieldRow>
              <FieldRow
                label="Scrollback lines"
                description="Lines kept per session (500–50000)."
              >
                <ScrollbackInput
                  value={settings.terminal.scrollback}
                  min={500}
                  max={50000}
                  onChange={(scrollback) => update({ terminal: { scrollback } })}
                />
              </FieldRow>
            </SettingsSection>

            <SettingsSection
              title="Explorer"
              description="File tree display in every open project."
            >
              <FieldRow
                label="Show hidden files"
                description="Include dotfiles and dotfolders in the file tree."
              >
                <ToggleSwitch
                  label="Show hidden files"
                  checked={settings.explorer.showHiddenFiles}
                  onChange={(showHiddenFiles) => update({ explorer: { showHiddenFiles } })}
                />
              </FieldRow>
            </SettingsSection>

            <SettingsSection
              title="File Watcher"
              description="Ignore high-churn folders and files by type or custom rule. Applies live to open projects without hiding items from the Explorer."
              badge={
                <span className="rounded-full border border-border bg-app/40 px-2 py-0.5 text-[10.5px] tabular-nums text-faint">
                  {activeIgnorePatterns.length}{' '}
                  {activeIgnorePatterns.length === 1 ? 'active rule' : 'active rules'}
                </span>
              }
            >
              {WATCHER_IGNORE_PRESETS.map((preset) => {
                const state = settings.watcher.presets[preset.id]
                const customized =
                  state.enabled !== preset.defaultEnabled ||
                  !samePatternList(state.patterns, preset.defaultPatterns)
                return (
                  <div
                    key={preset.id}
                    className="rounded-xl border border-border/80 bg-app/35 p-3.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[12px] font-semibold text-text">{preset.label}</h3>
                          <span className="rounded-full border border-border bg-white/[0.03] px-1.5 py-0.5 text-[10px] tabular-nums text-faint">
                            {state.patterns.length}{' '}
                            {state.patterns.length === 1 ? 'pattern' : 'patterns'}
                          </span>
                          {customized && (
                            <button
                              type="button"
                              onClick={() =>
                                update({
                                  watcher: {
                                    presets: {
                                      [preset.id]: {
                                        enabled: preset.defaultEnabled,
                                        patterns: [...preset.defaultPatterns],
                                      },
                                    },
                                  },
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-border bg-white/[0.03] px-1.5 py-0.5 text-[10px] font-medium text-muted transition-colors hover:bg-white/[0.06] hover:text-text"
                            >
                              <RotateCcw size={9} />
                              Reset
                            </button>
                          )}
                        </div>
                        <p className="mt-0.5 text-[10.5px] leading-relaxed text-faint">
                          {preset.description}
                        </p>
                      </div>
                      <ToggleSwitch
                        label={`${preset.label} ignore rules`}
                        checked={state.enabled}
                        onChange={(enabled) =>
                          update({ watcher: { presets: { [preset.id]: { enabled } } } })
                        }
                      />
                    </div>
                    <div className="mt-2.5">
                      <PatternChips
                        patterns={state.patterns}
                        dimmed={!state.enabled}
                        addLabel={`Add ${preset.label} pattern`}
                        onChange={(patterns) =>
                          update({ watcher: { presets: { [preset.id]: { patterns } } } })
                        }
                      />
                    </div>
                  </div>
                )
              })}

              <div className="rounded-xl border border-border/80 bg-app/35 p-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[12px] font-semibold text-text">Custom Rules</h3>
                  <span className="rounded-full border border-border bg-white/[0.03] px-1.5 py-0.5 text-[10px] tabular-nums text-faint">
                    {settings.watcher.customPatterns.length}
                  </span>
                  <span className="text-[10px] text-faint">
                    {settings.watcher.customPatterns.length > 0 ? 'Always active' : 'None yet'}
                  </span>
                </div>
                <p className="mt-0.5 text-[10.5px] leading-relaxed text-faint">
                  Your own folder names, relative paths (e.g. logs/archive), or globs (e.g.
                  *.log). Case-insensitive at any nesting depth.
                </p>
                <div className="mt-2.5">
                  <PatternChips
                    patterns={settings.watcher.customPatterns}
                    addLabel="Add custom ignore pattern"
                    onChange={(customPatterns) => update({ watcher: { customPatterns } })}
                  />
                </div>
              </div>
            </SettingsSection>
          </div>
        </div>
      </div>
    </div>
  )
}
