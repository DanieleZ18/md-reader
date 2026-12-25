import { build } from 'vite'
import { describe, expect, test } from 'vitest'
import { checkTheme } from '../lib/themeFile'
import type { ThemeEntry, ThemesBackend } from './themes'
import {
  DEFAULT_SETTINGS,
  initThemes,
  loadSettings,
  overrideCss,
  pickEntry,
  resolveThemeId,
  resolvedAppearance,
  saveSettings,
  settingsStorageKey,
  themes,
} from './themes'

const entry = (id: string, mode: 'light' | 'dark', ok = true): ThemeEntry => ({
  id,
  name: id,
  author: null,
  mode,
  css: '',
  file: id.startsWith('file:') ? id.slice(5) : null,
  check: ok
    ? { ok: true, meta: { name: id, author: null, mode } }
    : { ok: false, reason: 'remote-url' },
})

const standardL = entry(DEFAULT_SETTINGS.lightTheme, 'light')
const standardD = entry(DEFAULT_SETTINGS.darkTheme, 'dark')
const paper = entry('builtin:paper', 'light')
const mine = entry('file:mine.css', 'light')
const mineDark = entry('file:dark.css', 'dark')
const entries = [paper, standardL, standardD, mine, mineDark]

describe('resolveThemeId / resolvedAppearance', () => {
  const s = (appearance: 'system' | 'light' | 'dark') => ({
    ...DEFAULT_SETTINGS,
    appearance,
    lightTheme: 'file:mine.css',
    darkTheme: 'file:dark.css',
  })
  test('system follows system dark/light', () => {
    expect(resolveThemeId(s('system'), true)).toBe('file:dark.css')
    expect(resolveThemeId(s('system'), false)).toBe('file:mine.css')
    expect(resolvedAppearance(s('system'), true)).toBe('dark')
    expect(resolvedAppearance(s('system'), false)).toBe('light')
  })
  test('explicit light/dark ignore system', () => {
    expect(resolveThemeId(s('light'), true)).toBe('file:mine.css')
    expect(resolveThemeId(s('dark'), false)).toBe('file:dark.css')
  })
})

describe('pickEntry fallback', () => {
  test('configured theme applies when ok and mode matches', () => {
    expect(pickEntry(entries, 'file:mine.css', 'light')).toEqual({
      entry: mine,
      reason: null,
    })
  })
  test('missing theme falls back to the default of the same mode', () => {
    const r = pickEntry(entries, 'file:gone.css', 'dark')
    expect(r.entry).toBe(standardD)
    expect(r.reason).toContain('gone.css')
  })
  test('failed check falls back with a reason', () => {
    const bad = entry('file:bad.css', 'light', false)
    const r = pickEntry([...entries, bad], 'file:bad.css', 'light')
    expect(r.entry).toBe(standardL)
    expect(r.reason).toBe('含网络地址')
  })
  test('mode mismatch falls back', () => {
    const r = pickEntry(entries, 'file:dark.css', 'light')
    expect(r.entry).toBe(standardL)
  })
})

describe('override variables', () => {
  test('null overrides emit nothing', () => {
    expect(overrideCss(DEFAULT_SETTINGS)).toBe('')
  })
  test('overrides emitted and clamped', () => {
    expect(overrideCss({ ...DEFAULT_SETTINGS, fontSize: 17, docWidth: 800 })).toBe(
      ':root { --mdr-font-size: 17px; --mdr-doc-width: 800px }',
    )
    const s = { ...DEFAULT_SETTINGS, fontSize: 99, docWidth: 1 }
    expect(overrideCss(s)).toBe(':root { --mdr-font-size: 20px; --mdr-doc-width: 560px }')
    expect(overrideCss({ ...DEFAULT_SETTINGS, fontSize: 0 })).toBe(
      ':root { --mdr-font-size: 14px }',
    )
  })
})

describe('settings persistence', () => {
  const mem = () => {
    const m = new Map<string, string>()
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      m,
    }
  }
  test('roundtrip and session-keyed names', () => {
    const st = mem()
    const s = { ...DEFAULT_SETTINGS, appearance: 'dark' as const, fontSize: 18 }
    saveSettings(st, settingsStorageKey(), s)
    expect(loadSettings(st, settingsStorageKey())).toEqual(s)
    expect(settingsStorageKey('harness')).toBe('mdr.settings.harness')
    expect(settingsStorageKey()).toBe('mdr.settings')
    saveSettings(st, settingsStorageKey('harness'), { ...s, fontSize: 15 })
    expect(loadSettings(st, settingsStorageKey('harness')).fontSize).toBe(15)
    expect(loadSettings(st, settingsStorageKey()).fontSize).toBe(18)
  })
  test('bad json and partial data fall back to defaults', () => {
    const st = mem()
    st.setItem('mdr.settings', '{broken')
    expect(loadSettings(st, 'mdr.settings')).toEqual(DEFAULT_SETTINGS)
    st.setItem('mdr.settings', JSON.stringify({ fontSize: 999, appearance: 'weird' }))
    const s = loadSettings(st, 'mdr.settings')
    expect(s.fontSize).toBe(20)
    expect(s.appearance).toBe('system')
  })
  test('whoever still has the default themes of 0.1 gets the new ones, a choice is kept', () => {
    const st = mem()
    const load = (o: object) => {
      st.setItem('mdr.settings', JSON.stringify(o))
      const { lightTheme, darkTheme } = loadSettings(st, 'mdr.settings')
      return [lightTheme, darkTheme]
    }
    const apple = { lightTheme: 'builtin:apple-light', darkTheme: 'builtin:apple-dark' }
    // as 0.1 wrote them, with some other setting changed
    expect(load({ ...apple, fontSize: 17 })).toEqual(['builtin:tianqing-light', 'builtin:tianqing-dark'])
    expect(load({ ...apple, lightTheme: 'builtin:paper' })).toEqual(['builtin:paper', 'builtin:tianqing-dark'])
    expect(load({ ...apple, darkTheme: 'file:mine.css' })).toEqual(['builtin:tianqing-light', 'file:mine.css'])
    // chosen again since then
    expect(load({ ...DEFAULT_SETTINGS, ...apple })).toEqual([apple.lightTheme, apple.darkTheme])
  })
})

describe('copying a theme', () => {
  const copyOf = async (css: string) => {
    let written = ''
    const backend: ThemesBackend = {
      listThemes: async () => [],
      readTheme: async () => css,
      writeTheme: async (_, text) => {
        written = text
        return 'copy.css'
      },
      openThemesDir: async () => {},
      watchThemes: async () => {},
      onThemesChanged: () => () => {},
    }
    await initThemes({ backend, themeOverride: 'file:mine.css' })
    await themes.duplicateCurrent()
    return checkTheme(written)
  }
  const named = { ok: true, meta: { name: '纸张 副本', author: 'T', mode: 'light' } }
  test('the copy gets a name of its own, wherever the name stands in the header', async () => {
    expect(await copyOf('/* @name 纸张\n   @author T\n   @mode light */\n:root{}')).toEqual(named)
    expect(await copyOf('/* @name 纸张\r\n   @author T\r\n   @mode light */\r\n:root{}')).toEqual(named)
    expect(await copyOf('/* @mode light\n   @author T\n   @name 纸张 */\n:root{}')).toEqual(named)
  })
})

// Only a build shows this: it minifies css, and a theme without its header
// comment is refused.
test('the bundled themes are usable in the built app', async () => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    build: { write: false, minify: true, lib: { entry: 'src/state/themes.ts', formats: ['es'] } },
  })
  const [bundle] = [result].flat() as { output: { code?: string }[] }[]
  const code = bundle.output.find((o) => o.code)!.code!
  const built = (await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`
  )) as typeof import('./themes')
  expect(built.themes.get().entries.map((e) => [e.name, e.mode, e.check.ok])).toEqual([
    ['天青', 'light', true],
    ['天青', 'dark', true],
    ['青灯', 'light', true],
    ['青灯', 'dark', true],
    ['朱批', 'light', true],
    ['朱批', 'dark', true],
    ['纸张', 'light', true],
    ['Apple 浅色', 'light', true],
    ['Apple 深色', 'dark', true],
  ])
}, 60_000)
