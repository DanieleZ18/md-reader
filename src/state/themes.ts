import { getCurrentWindow } from '@tauri-apps/api/window'
// ?raw, not ?inline: the build minifies ?inline and drops the header comment
import tianqingLight from '../themes/tianqing-light.css?raw'
import tianqingDark from '../themes/tianqing-dark.css?raw'
import qingdengLight from '../themes/qingdeng-light.css?raw'
import qingdengDark from '../themes/qingdeng-dark.css?raw'
import zhupiLight from '../themes/zhupi-light.css?raw'
import zhupiDark from '../themes/zhupi-dark.css?raw'
import appleLight from '../themes/apple-light.css?raw'
import appleDark from '../themes/apple-dark.css?raw'
import paper from '../themes/paper.css?raw'
import { checkTheme, type ThemeCheck } from '../lib/themeFile'

export type Appearance = 'system' | 'light' | 'dark'

export interface Settings {
  appearance: Appearance
  lightTheme: string
  darkTheme: string
  fontSize: number | null
  docWidth: number | null
  /** widen font + column up to 1.25x on wide windows */
  scaleWithWindow: boolean
  /** 2 since the default themes are others than those of 0.1 */
  version: number
}

export interface ThemeEntry {
  id: string
  name: string
  author: string | null
  mode: 'light' | 'dark'
  css: string
  /** file name inside the themes dir; null for bundled themes */
  file: string | null
  check: ThemeCheck
}

export interface ThemesBackend {
  listThemes(): Promise<{ file: string; css: string }[]>
  readTheme(file: string): Promise<string>
  writeTheme(name: string, css: string): Promise<string>
  openThemesDir(): Promise<void>
  watchThemes(): Promise<void>
  /** returns an unsubscribe function */
  onThemesChanged(cb: () => void): () => void
}

export interface ThemesSnapshot {
  settings: Settings
  entries: ThemeEntry[]
  currentId: string
  mode: 'light' | 'dark'
  /** why the configured theme could not be used, shown in the settings panel */
  fallbackReason: string | null
}

export const DEFAULT_SETTINGS: Settings = {
  appearance: 'system',
  lightTheme: 'builtin:tianqing-light',
  darkTheme: 'builtin:tianqing-dark',
  fontSize: null,
  docWidth: null,
  scaleWithWindow: true,
  version: 2,
}

export const FONT_SIZE_RANGE = { min: 14, max: 20 }
export const DOC_WIDTH_RANGE = { min: 560, max: 960 }

// best-effort display meta for files that fail checkTheme (still listed,
    // greyed out, with the rejection reason)
function peekMeta(
  css: string,
  file: string,
): { name: string; author: string | null; mode: 'light' | 'dark' } {
  const head = css.match(/^\s*\/\*([\s\S]*?)\*\//)?.[1] ?? ''
  const field = (k: string) =>
    head.match(new RegExp(`@${k}\\b[^\\S\\r\\n]*([^\\r\\n*]*)`))?.[1].trim() || null
  return {
    name: field('name') ?? file.replace(/\.css$/i, ''),
    author: field('author'),
    mode: field('mode') === 'dark' ? 'dark' : 'light',
  }
}

const FALLBACK: Record<'light' | 'dark', string> = {
  light: DEFAULT_SETTINGS.lightTheme,
  dark: DEFAULT_SETTINGS.darkTheme,
}

function builtinEntry(name: string, css: string): ThemeEntry {
  const id = `builtin:${name}`
  const check = checkTheme(css)
  const meta = check.ok
    ? check.meta
    : { name, author: 'MD Reader', mode: id.endsWith('dark') ? ('dark' as const) : ('light' as const) }
  return { id, name: meta.name, author: meta.author, mode: meta.mode, css, file: null, check }
}

const BUILTIN: ThemeEntry[] = [
  builtinEntry('tianqing-light', tianqingLight),
  builtinEntry('tianqing-dark', tianqingDark),
  builtinEntry('qingdeng-light', qingdengLight),
  builtinEntry('qingdeng-dark', qingdengDark),
  builtinEntry('zhupi-light', zhupiLight),
  builtinEntry('zhupi-dark', zhupiDark),
  builtinEntry('paper', paper),
  builtinEntry('apple-light', appleLight),
  builtinEntry('apple-dark', appleDark),
]

export function settingsStorageKey(sessionKey?: string | null): string {
  return sessionKey ? `mdr.settings.${sessionKey}` : 'mdr.settings'
}

export function parseSettings(json: string | null | undefined): Settings {
  if (!json) return { ...DEFAULT_SETTINGS }
  try {
    const raw = JSON.parse(json) as Partial<Settings>
    const s = { ...DEFAULT_SETTINGS, ...raw }
    if (!['system', 'light', 'dark'].includes(s.appearance)) s.appearance = 'system'
    if (typeof s.lightTheme !== 'string') s.lightTheme = DEFAULT_SETTINGS.lightTheme
    if (typeof s.darkTheme !== 'string') s.darkTheme = DEFAULT_SETTINGS.darkTheme
    if (raw.version === undefined) {
      // 0.1 wrote its default themes down with the first change of any setting.
      // They still being there is no choice; chosen from now on, it is one.
      if (s.lightTheme === 'builtin:apple-light') s.lightTheme = DEFAULT_SETTINGS.lightTheme
      if (s.darkTheme === 'builtin:apple-dark') s.darkTheme = DEFAULT_SETTINGS.darkTheme
    }
    s.version = DEFAULT_SETTINGS.version
    s.fontSize = clampOrNull(s.fontSize, FONT_SIZE_RANGE)
    s.docWidth = clampOrNull(s.docWidth, DOC_WIDTH_RANGE)
    if (typeof s.scaleWithWindow !== 'boolean') s.scaleWithWindow = true
    return s
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function clampOrNull(n: unknown, r: { min: number; max: number }): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return Math.min(r.max, Math.max(r.min, Math.round(n)))
}

export function loadSettings(
  storage: Pick<Storage, 'getItem'>,
  key: string,
): Settings {
  return parseSettings(storage.getItem(key))
}

export function saveSettings(
  storage: Pick<Storage, 'setItem'>,
  key: string,
  s: Settings,
): void {
  storage.setItem(key, JSON.stringify(s))
}

/** Which configured theme id applies for a system dark/light state. */
export function resolveThemeId(s: Settings, systemDark: boolean): string {
  const dark = s.appearance === 'dark' || (s.appearance === 'system' && systemDark)
  return dark ? s.darkTheme : s.lightTheme
}

/** resolved appearance after the system media query */
export function resolvedAppearance(s: Settings, systemDark: boolean): 'light' | 'dark' {
  return s.appearance === 'system' ? (systemDark ? 'dark' : 'light') : s.appearance
}

/**
 * Finds the entry to apply: the configured id when it exists, passes the
 * check, and matches the wanted mode; otherwise the default theme of the same
 * mode.
 */
export function pickEntry(
  entries: ThemeEntry[],
  id: string,
  mode: 'light' | 'dark',
): { entry: ThemeEntry; reason: string | null } {
  const wanted = entries.find((e) => e.id === id)
  if (wanted && wanted.check.ok && wanted.mode === mode) {
    return { entry: wanted, reason: null }
  }
  const reason = wanted
    ? themeCheckReason(wanted)
    : `主题 ${id} 不存在`
  const fallback =
    entries.find((e) => e.id === FALLBACK[mode]) ?? BUILTIN[mode === 'dark' ? 1 : 0]
  return { entry: fallback, reason }
}

export function themeCheckReason(entry: ThemeEntry): string {
  if (!entry.check.ok) {
    switch (entry.check.reason) {
      case 'no-name':
        return '缺少 @name'
      case 'bad-mode':
        return '@mode 无效'
      case 'remote-url':
        return '含网络地址'
      case 'import':
        return '含 @import'
    }
  }
  return `主题是${entry.mode === 'dark' ? '深色' : '浅色'}模式，不匹配`
}

/** override variables style content (font size / doc width), '' when none */
export function overrideCss(s: Settings): string {
  const decls: string[] = []
  const fs = clampOrNull(s.fontSize, FONT_SIZE_RANGE)
  const dw = clampOrNull(s.docWidth, DOC_WIDTH_RANGE)
  if (fs !== null) decls.push(`--mdr-font-size: ${fs}px`)
  if (dw !== null) decls.push(`--mdr-doc-width: ${dw}px`)
  return decls.length ? `:root { ${decls.join('; ')} }` : ''
}

/* ------------------------------------------------------------------ */
/* module state — browser only                                         */
/* ------------------------------------------------------------------ */

const hasDOM = typeof document !== 'undefined'
const hasWindow = typeof window !== 'undefined'
const storage: Pick<Storage, 'getItem' | 'setItem'> =
  typeof localStorage !== 'undefined'
    ? localStorage
    : { getItem: () => null, setItem: () => {} }
const media = hasWindow
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : { matches: false, addEventListener: () => {} }

let backend: ThemesBackend | null = null
let settings: Settings = { ...DEFAULT_SETTINGS }
let storageKey = settingsStorageKey()
let entries: ThemeEntry[] = [...BUILTIN]
let styleEl: HTMLStyleElement | null = null
let overrideEl: HTMLStyleElement | null = null
let current: ThemeEntry = BUILTIN[0]
let fallbackReason: string | null = null
let runtimeAppearance: Appearance | null = null // MDR_THEME override / tests
let overrideFile: string | null = null // MDR_THEME=file:x.css
let watchedBackend: ThemesBackend | null = null
let applySeq = 0
let applying: Promise<void> = Promise.resolve()
let listSeq = 0
const listeners = new Set<() => void>()

let snap: ThemesSnapshot = {
  settings,
  entries,
  currentId: BUILTIN[0].id,
  mode: 'light',
  fallbackReason: null,
}

function emit() {
  // the snapshot object must be referentially stable between changes or
  // useSyncExternalStore re-renders forever
  snap = {
    settings,
    entries,
    currentId: current.id,
    mode: current.mode,
    fallbackReason,
  }
  listeners.forEach((l) => l())
}

function snapshot(): ThemesSnapshot {
  return snap
}

function systemDark(): boolean {
  return media.matches
}

/**
 * The same text again would still be a new style sheet, and every element of a
 * long document would be looked at again. The settings read the themes anew each
 * time they are opened.
 */
function setCss(el: HTMLStyleElement, css: string) {
  if (el.textContent !== css) el.textContent = css
}

function applyEntry(entry: ThemeEntry) {
  current = entry
  if (!hasDOM) return
  document.documentElement.dataset.mdrMode = entry.mode
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = 'mdr-theme'
    document.head.appendChild(styleEl)
  }
  setCss(styleEl, entry.css)
  if (!overrideEl) {
    overrideEl = document.createElement('style')
    overrideEl.id = 'mdr-theme-overrides'
    document.head.appendChild(overrideEl)
  }
  setCss(overrideEl, overrideCss(settings))
  const explicit = runtimeAppearance ?? settings.appearance
  // a file: override also fixes the window material to the theme's @mode
  void getCurrentWindow()
    .setTheme(explicit === 'system' && overrideFile === null ? null : entry.mode)
    .catch(() => {})
  emit()
}

async function entryForFile(id: string, mode: 'light' | 'dark'): Promise<ThemeEntry> {
  const file = id.slice(5)
  if (!backend) {
    return { id, name: file, author: null, mode, css: '', file, check: { ok: false, reason: 'no-name' } }
  }
  try {
    const css = await backend.readTheme(file)
    const check = checkTheme(css)
    const meta = check.ok
      ? check.meta
      : { name: file.replace(/\.css$/i, ''), author: null, mode }
    return { id, name: meta.name, author: meta.author, mode: meta.mode, css, file, check }
  } catch {
    return { id, name: file, author: null, mode, css: '', file, check: { ok: false, reason: 'no-name' } }
  }
}

// Builtin/listed themes apply synchronously (no IPC); only file: themes go
// through read_theme, awaited before the window is revealed at startup.
// The latest call wins, however long its theme takes to read; an earlier one
// settles together with it.
function applySelected(): Promise<void> {
  applying = applyLatest(++applySeq)
  return applying
}

async function applyLatest(seq: number): Promise<void> {
  const mode = resolvedAppearance(
    { ...settings, appearance: runtimeAppearance ?? settings.appearance },
    systemDark(),
  )
  const id = overrideFile
    ? `file:${overrideFile}`
    : resolveThemeId(
        { ...settings, appearance: runtimeAppearance ?? settings.appearance },
        systemDark(),
      )
  let candidate: ThemeEntry | null
  if (id.startsWith('file:')) {
    candidate = await entryForFile(id, mode)
    if (seq !== applySeq) return applying
  } else {
    candidate = entries.find((e) => e.id === id) ?? null
  }
  let entry: ThemeEntry
  let reason: string | null = null
  // an explicit file: override applies whatever its own @mode is
  if (candidate && candidate.check.ok && (overrideFile !== null || candidate.mode === mode)) {
    entry = candidate
  } else {
    if (candidate === null) {
      reason = `主题 ${id} 不存在`
    } else if (id.startsWith('file:') && candidate.css === '') {
      reason = '主题文件不存在或读不了'
    } else {
      reason = themeCheckReason(candidate)
    }
    entry =
      entries.find((e) => e.id === FALLBACK[mode]) ?? BUILTIN[mode === 'dark' ? 1 : 0]
  }
  fallbackReason = reason
  applyEntry(entry)
}

function ensureWatch() {
  if (!backend || watchedBackend === backend) return
  watchedBackend = backend
  void backend.watchThemes().catch(() => {})
  backend.onThemesChanged(() => {
    void refreshThemes()
  })
}

/**
 * Lists the themes dir (builtins + user files), re-checks every file, and
 * re-applies the current theme if its css changed. Starts directory watching
 * on first use.
 */
export async function refreshThemes(): Promise<ThemesSnapshot> {
  if (backend) {
    ensureWatch()
    const seq = ++listSeq
    try {
      const files = await backend.listThemes()
      const user: ThemeEntry[] = files.map((f) => {
        const check = checkTheme(f.css)
        const meta = check.ok ? check.meta : peekMeta(f.css, f.file)
        return {
          id: `file:${f.file}`,
          name: meta.name,
          author: meta.author,
          mode: meta.mode,
          css: f.css,
          file: f.file,
          check,
        }
      })
      // a later listing may have come back first
      if (seq === listSeq) entries = [...BUILTIN, ...user]
    } catch {
      // keep previous entries
    }
    await applySelected()
  }
  emit()
  return snapshot()
}

export interface InitThemesOptions {
  sessionKey?: string | null
  /** MDR_THEME: light | dark | file:<name>; overrides are never persisted */
  themeOverride?: string | null
  backend?: ThemesBackend | null
}

export async function initThemes(opts?: InitThemesOptions): Promise<ThemesSnapshot> {
  if (opts?.backend) backend = opts.backend
  storageKey = settingsStorageKey(opts?.sessionKey)
  settings = loadSettings(storage, storageKey)
  const ov = opts?.themeOverride
  runtimeAppearance = ov === 'light' || ov === 'dark' ? ov : null
  overrideFile = ov?.startsWith('file:') ? ov.slice(5) : null
  await applySelected()
  // start watching when the active theme is a user file
  if (current.file !== null) ensureWatch()
  emit()
  return snapshot()
}

/** legacy entry: temporary appearance override, never persisted */
export function applyTheme(mode?: 'light' | 'dark') {
  runtimeAppearance = mode ?? 'system'
  void applySelected()
}

/** settles when the theme that this asks for is in force */
export function setSettings(patch: Partial<Settings>): Promise<void> {
  settings = {
    ...settings,
    ...patch,
    fontSize: patch.fontSize === undefined ? settings.fontSize : clampOrNull(patch.fontSize, FONT_SIZE_RANGE),
    docWidth: patch.docWidth === undefined ? settings.docWidth : clampOrNull(patch.docWidth, DOC_WIDTH_RANGE),
  }
  saveSettings(storage, storageKey, settings)
  // Shown at once, without waiting for a theme file: a slider that still held
  // the old value would count its next step from there.
  if (overrideEl) setCss(overrideEl, overrideCss(settings))
  emit()
  if (patch.appearance ?? patch.lightTheme ?? patch.darkTheme) return applySelected()
  return Promise.resolve()
}

export const themes = {
  get: snapshot,
  subscribe(cb: () => void) {
    listeners.add(cb)
    return () => {
      listeners.delete(cb)
    }
  },
  async openDir(): Promise<void> {
    ensureWatch()
    await backend?.openThemesDir()
  },
  /** writes the current theme's css as a new file with " 副本" in @name */
  async duplicateCurrent(): Promise<string | null> {
    if (!backend) return null
    const copy = current.css.replace(/@name\b[^\r\n*]*/, (m) => m.replace(/\s*$/, ' 副本$&'))
    const file = await backend.writeTheme(current.name, copy)
    await refreshThemes()
    return file
  },
}

media.addEventListener('change', () => {
  if ((runtimeAppearance ?? settings.appearance) === 'system') void applySelected()
})
