import { Service, type Context } from 'cordis'
import { SnapshotNotifier } from '../store'

export type MarkdownMaxWidth = 'comfortable' | 'wide' | 'full'
export type DiffDefaultMode = 'split' | 'unified'
export type TerminalCursorStyle = 'bar' | 'block' | 'underline'

export type WatcherIgnorePresetId =
  | 'general'
  | 'javascript'
  | 'rust'
  | 'python'
  | 'jvm'
  | 'swift_cpp'
  | 'dotnet_go'

export interface WatcherIgnorePreset {
  id: WatcherIgnorePresetId
  label: string
  description: string
  defaultEnabled: boolean
  defaultPatterns: readonly string[]
}

export const WATCHER_IGNORE_PRESETS: readonly WatcherIgnorePreset[] = [
  {
    id: 'general',
    label: 'System & VCS',
    description: 'Git internals, OS metadata, and generic cache folders.',
    defaultEnabled: true,
    defaultPatterns: ['.git/objects', '.git/logs', '.DS_Store', 'Thumbs.db', '.cache'],
  },
  {
    id: 'javascript',
    label: 'JavaScript / TypeScript',
    description: 'Dependencies, build output, bundler and test caches.',
    defaultEnabled: true,
    defaultPatterns: [
      'node_modules',
      'dist',
      '.next',
      '.nuxt',
      '.turbo',
      '.pnpm-store',
      '.vite',
      '.output',
      'coverage',
    ],
  },
  {
    id: 'rust',
    label: 'Rust',
    description: 'Cargo build artifacts.',
    defaultEnabled: true,
    defaultPatterns: ['target'],
  },
  {
    id: 'python',
    label: 'Python',
    description: 'Virtual environments, bytecode, and tool caches.',
    defaultEnabled: true,
    defaultPatterns: [
      '.venv',
      'venv',
      '__pycache__',
      '.pytest_cache',
      '.mypy_cache',
      '.ruff_cache',
      '*.pyc',
      '*.egg-info',
    ],
  },
  {
    id: 'jvm',
    label: 'Java / Kotlin',
    description: 'Gradle caches, compiled classes, and build outputs.',
    defaultEnabled: true,
    defaultPatterns: ['.gradle', 'build', 'out', '*.class'],
  },
  {
    id: 'swift_cpp',
    label: 'Swift / C / C++',
    description: 'Derived data, pods, CMake builds, and object files.',
    defaultEnabled: true,
    defaultPatterns: ['DerivedData', 'Pods', '.build', 'cmake-build-*', '*.o'],
  },
  {
    id: 'dotnet_go',
    label: '.NET / Go / PHP',
    description: 'Enable only if these directories are generated rather than source scripts.',
    defaultEnabled: false,
    defaultPatterns: ['bin', 'obj', 'vendor'],
  },
]

export interface WatcherIgnorePresetSettings {
  enabled: boolean
  patterns: string[]
}

export interface WatcherSettings {
  presets: Record<WatcherIgnorePresetId, WatcherIgnorePresetSettings>
  customPatterns: string[]
}

export interface FarledgeSettings {
  ui: {
    fontFamily: string
    fontSize: number
  }
  mono: {
    fontFamily: string
    fontSize: number
    lineHeight: number
  }
  markdown: {
    fontFamily: string
    fontSize: number
    lineHeight: number
    maxWidth: MarkdownMaxWidth
  }
  editor: {
    wordWrap: boolean
  }
  diff: {
    defaultMode: DiffDefaultMode
    collapseUnchanged: boolean
  }
  terminal: {
    cursorStyle: TerminalCursorStyle
    cursorBlink: boolean
    scrollback: number
  }
  explorer: {
    showHiddenFiles: boolean
  }
  watcher: WatcherSettings
}

export interface PartialSettingsPatch {
  ui?: Partial<FarledgeSettings['ui']>
  mono?: Partial<FarledgeSettings['mono']>
  markdown?: Partial<FarledgeSettings['markdown']>
  editor?: Partial<FarledgeSettings['editor']>
  diff?: Partial<FarledgeSettings['diff']>
  terminal?: Partial<FarledgeSettings['terminal']>
  explorer?: Partial<FarledgeSettings['explorer']>
  watcher?: {
    presets?: Partial<
      Record<WatcherIgnorePresetId, Partial<WatcherIgnorePresetSettings>>
    >
    customPatterns?: string[]
  }
}

export interface SettingsSnapshot {
  settings: FarledgeSettings
  isOpen: boolean
}

const SETTINGS_KEY = 'farledge.settings.v1'
const LEGACY_SHOW_HIDDEN_KEY = 'farledge.explorer.showHidden'
const MAX_FONT_FAMILY_LENGTH = 200
const MAX_IGNORE_PATTERN_LENGTH = 200
const MAX_IGNORE_PATTERNS = 200

export const DEFAULT_SANS_STACK =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", sans-serif'
export const DEFAULT_MONO_STACK =
  '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace'

export const DEFAULT_SETTINGS: FarledgeSettings = {
  ui: {
    fontFamily: '',
    fontSize: 13,
  },
  mono: {
    fontFamily: '',
    fontSize: 12.5,
    lineHeight: 1.6,
  },
  markdown: {
    fontFamily: '',
    fontSize: 14,
    lineHeight: 1.72,
    maxWidth: 'wide',
  },
  editor: {
    wordWrap: false,
  },
  diff: {
    defaultMode: 'split',
    collapseUnchanged: true,
  },
  terminal: {
    cursorStyle: 'bar',
    cursorBlink: true,
    scrollback: 5000,
  },
  explorer: {
    showHiddenFiles: false,
  },
  watcher: {
    presets: Object.fromEntries(
      WATCHER_IGNORE_PRESETS.map((preset) => [
        preset.id,
        {
          enabled: preset.defaultEnabled,
          patterns: [...preset.defaultPatterns],
        },
      ]),
    ) as Record<WatcherIgnorePresetId, WatcherIgnorePresetSettings>,
    customPatterns: [],
  },
}

/** Normalize one watcher ignore pattern (slash separators, relative form). */
export function normalizeIgnorePattern(raw: string): string {
  let value = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  while (value.startsWith('./') || value.startsWith('/')) {
    value = value.startsWith('./') ? value.slice(2) : value.slice(1)
  }
  return value.replace(/\/+$/, '')
}

export function normalizeIgnorePatternList(
  input: unknown,
  fallback: readonly string[],
): string[] {
  if (!Array.isArray(input)) return [...fallback]
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const normalized = normalizeIgnorePattern(item).slice(0, MAX_IGNORE_PATTERN_LENGTH)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
    if (result.length >= MAX_IGNORE_PATTERNS) break
  }
  return result
}

export function resolveActiveIgnorePatterns(watcher: WatcherSettings): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const add = (patterns: readonly string[]) => {
    for (const raw of patterns) {
      const pattern = normalizeIgnorePattern(raw)
      if (!pattern) continue
      const key = pattern.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(pattern)
    }
  }
  for (const preset of WATCHER_IGNORE_PRESETS) {
    const state = watcher.presets[preset.id]
    if (state?.enabled) add(state.patterns)
  }
  add(watcher.customPatterns)
  return result
}

export const DEFAULT_WATCHER_IGNORE_PATTERNS: string[] = resolveActiveIgnorePatterns(
  DEFAULT_SETTINGS.watcher,
)

/** Sanitize a user-supplied font family list and append the app fallback. */
export function resolveFontStack(custom: string, fallback: string): string {
  const raw = custom.trim()
  if (!raw) return fallback
  const sanitized = raw.replace(/[;{}\\\r\n]+/g, ' ')
  const families: string[] = []
  for (const rawPart of sanitized.split(',')) {
    const part = rawPart.trim()
    if (!part) continue
    const quoted =
      part.length >= 2 &&
      ((part.startsWith('"') && part.endsWith('"')) ||
        (part.startsWith("'") && part.endsWith("'")))
    if (quoted) {
      const inner = part.slice(1, -1).replace(/["']/g, '').trim()
      if (inner) families.push(`"${inner}"`)
      continue
    }
    const cleaned = part.replace(/["']/g, '').trim()
    if (!cleaned) continue
    families.push(/\s/.test(cleaned) ? `"${cleaned}"` : cleaned)
  }
  if (families.length === 0) return fallback
  return [...families, fallback].join(', ')
}

export function resolveMarkdownFontStack(custom: string): string {
  if (!custom.trim()) return 'var(--font-sans)'
  return resolveFontStack(custom, 'var(--font-sans)')
}

export function terminalLineHeightFromMono(monoLineHeight: number): number {
  return Math.max(1.0, Math.min(2.0, Number((monoLineHeight - 0.35).toFixed(2))))
}

export function explorerRowHeightFromUi(uiFontSize: number): number {
  return Math.max(24, Math.round(uiFontSize * 2))
}

export function markdownMaxWidthCss(mode: MarkdownMaxWidth): string {
  if (mode === 'comfortable') return '760px'
  if (mode === 'wide') return '920px'
  return 'none'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  return value.slice(0, MAX_FONT_FAMILY_LENGTH)
}

function asNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.min(max, Math.max(min, value))
  if (integer) return Math.round(clamped)
  return Math.round(clamped * 10000) / 10000
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function normalizeSettings(input: unknown, base: FarledgeSettings): FarledgeSettings {
  const root = isRecord(input) ? input : {}
  const ui = isRecord(root.ui) ? root.ui : {}
  const mono = isRecord(root.mono) ? root.mono : {}
  const markdown = isRecord(root.markdown) ? root.markdown : {}
  const editor = isRecord(root.editor) ? root.editor : {}
  const diff = isRecord(root.diff) ? root.diff : {}
  const terminal = isRecord(root.terminal) ? root.terminal : {}
  const explorer = isRecord(root.explorer) ? root.explorer : {}
  const watcher = isRecord(root.watcher) ? root.watcher : {}
  const watcherPresets = isRecord(watcher.presets) ? watcher.presets : {}
  const presets = {} as Record<WatcherIgnorePresetId, WatcherIgnorePresetSettings>
  for (const preset of WATCHER_IGNORE_PRESETS) {
    const rawPreset = watcherPresets[preset.id]
    const incoming: Record<string, unknown> = isRecord(rawPreset) ? rawPreset : {}
    const basePreset = base.watcher.presets[preset.id] ?? {
      enabled: preset.defaultEnabled,
      patterns: [...preset.defaultPatterns],
    }
    presets[preset.id] = {
      enabled: asBoolean(incoming.enabled, basePreset.enabled),
      patterns: normalizeIgnorePatternList(incoming.patterns, basePreset.patterns),
    }
  }

  return {
    ui: {
      fontFamily: asString(ui.fontFamily, base.ui.fontFamily),
      fontSize: asNumber(ui.fontSize, base.ui.fontSize, 11, 18),
    },
    mono: {
      fontFamily: asString(mono.fontFamily, base.mono.fontFamily),
      fontSize: asNumber(mono.fontSize, base.mono.fontSize, 10, 22),
      lineHeight: asNumber(mono.lineHeight, base.mono.lineHeight, 1.2, 2.2),
    },
    markdown: {
      fontFamily: asString(markdown.fontFamily, base.markdown.fontFamily),
      fontSize: asNumber(markdown.fontSize, base.markdown.fontSize, 11, 24),
      lineHeight: asNumber(markdown.lineHeight, base.markdown.lineHeight, 1.2, 2.2),
      maxWidth: asEnum(
        markdown.maxWidth,
        ['comfortable', 'wide', 'full'] as const,
        base.markdown.maxWidth,
      ),
    },
    editor: {
      wordWrap: asBoolean(editor.wordWrap, base.editor.wordWrap),
    },
    diff: {
      defaultMode: asEnum(
        diff.defaultMode,
        ['split', 'unified'] as const,
        base.diff.defaultMode,
      ),
      collapseUnchanged: asBoolean(
        diff.collapseUnchanged,
        base.diff.collapseUnchanged,
      ),
    },
    terminal: {
      cursorStyle: asEnum(
        terminal.cursorStyle,
        ['bar', 'block', 'underline'] as const,
        base.terminal.cursorStyle,
      ),
      cursorBlink: asBoolean(terminal.cursorBlink, base.terminal.cursorBlink),
      scrollback: asNumber(terminal.scrollback, base.terminal.scrollback, 500, 50000, true),
    },
    explorer: {
      showHiddenFiles: asBoolean(
        explorer.showHiddenFiles,
        base.explorer.showHiddenFiles,
      ),
    },
    watcher: {
      presets,
      customPatterns: normalizeIgnorePatternList(
        watcher.customPatterns,
        base.watcher.customPatterns,
      ),
    },
  }
}

function cloneWatcherSettings(watcher: WatcherSettings): WatcherSettings {
  const presets = {} as Record<WatcherIgnorePresetId, WatcherIgnorePresetSettings>
  for (const preset of WATCHER_IGNORE_PRESETS) {
    const current = watcher.presets[preset.id]
    presets[preset.id] = {
      enabled: current?.enabled ?? preset.defaultEnabled,
      patterns: [...(current?.patterns ?? preset.defaultPatterns)],
    }
  }
  return {
    presets,
    customPatterns: [...watcher.customPatterns],
  }
}

function cloneSettings(settings: FarledgeSettings): FarledgeSettings {
  return {
    ui: { ...settings.ui },
    mono: { ...settings.mono },
    markdown: { ...settings.markdown },
    editor: { ...settings.editor },
    diff: { ...settings.diff },
    terminal: { ...settings.terminal },
    explorer: { ...settings.explorer },
    watcher: cloneWatcherSettings(settings.watcher),
  }
}

function loadSettings(): FarledgeSettings {
  let raw: string | null = null
  try {
    raw = globalThis.localStorage?.getItem(SETTINGS_KEY) ?? null
  } catch {
    raw = null
  }
  if (raw !== null) {
    try {
      return normalizeSettings(JSON.parse(raw), DEFAULT_SETTINGS)
    } catch {
      return cloneSettings(DEFAULT_SETTINGS)
    }
  }
  const settings = cloneSettings(DEFAULT_SETTINGS)
  try {
    if (globalThis.localStorage?.getItem(LEGACY_SHOW_HIDDEN_KEY) === '1') {
      settings.explorer.showHiddenFiles = true
    }
  } catch {
    // Storage may be unavailable; defaults still apply.
  }
  return settings
}

function persistSettings(settings: FarledgeSettings): void {
  try {
    globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    // Storage may be unavailable (private mode); settings still apply for this window.
  }
}

function applyCssVariables(settings: FarledgeSettings): void {
  if (typeof document === 'undefined') return
  const style = document.documentElement.style
  style.setProperty('--font-sans', resolveFontStack(settings.ui.fontFamily, DEFAULT_SANS_STACK))
  style.setProperty('--font-mono', resolveFontStack(settings.mono.fontFamily, DEFAULT_MONO_STACK))
  style.setProperty('--ui-font-size', `${settings.ui.fontSize}px`)
  style.setProperty('--ui-scale', `${settings.ui.fontSize / 13}`)
  style.setProperty('--editor-font-size', `${settings.mono.fontSize}px`)
  style.setProperty('--editor-line-height', `${settings.mono.lineHeight}`)
  style.setProperty('--md-font-family', resolveMarkdownFontStack(settings.markdown.fontFamily))
  style.setProperty('--md-font-size', `${settings.markdown.fontSize}px`)
  style.setProperty('--md-line-height', `${settings.markdown.lineHeight}`)
  style.setProperty('--md-max-width', markdownMaxWidthCss(settings.markdown.maxWidth))
}

export class SettingsService extends Service {
  private readonly host: Context
  private settings: FarledgeSettings
  private isOpen = false
  private snapshot: SettingsSnapshot
  private readonly notifier = new SnapshotNotifier('settings')

  constructor(ctx: Context) {
    super(ctx, 'settings')
    this.host = ctx
    this.settings = loadSettings()
    this.snapshot = { settings: this.settings, isOpen: this.isOpen }
    applyCssVariables(this.settings)

    // Keep settings in sync across windows.
    this.host.effect(() => {
      if (typeof window === 'undefined') return () => undefined
      const onStorage = (event: StorageEvent) => {
        if (event.key !== SETTINGS_KEY) return
        const next = loadSettings()
        if (JSON.stringify(next) === JSON.stringify(this.settings)) return
        this.settings = next
        applyCssVariables(next)
        this.commit()
      }
      window.addEventListener('storage', onStorage)
      return () => window.removeEventListener('storage', onStorage)
    }, 'settings:storage-sync')
  }

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): SettingsSnapshot => this.snapshot

  private commit(): void {
    this.snapshot = { settings: this.settings, isOpen: this.isOpen }
    this.notifier.emit()
  }

  update(patch: PartialSettingsPatch): void {
    this.settings = normalizeSettings(patch, this.settings)
    persistSettings(this.settings)
    applyCssVariables(this.settings)
    this.commit()
  }

  reset(): void {
    this.settings = cloneSettings(DEFAULT_SETTINGS)
    persistSettings(this.settings)
    applyCssVariables(this.settings)
    this.commit()
  }

  open(): void {
    if (this.isOpen) return
    this.isOpen = true
    this.commit()
  }

  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    this.commit()
  }

  toggle(): void {
    this.isOpen = !this.isOpen
    this.commit()
  }
}
