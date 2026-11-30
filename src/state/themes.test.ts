import { describe, expect, test } from 'vitest'
import type { ThemeEntry } from './themes'
import {
  DEFAULT_SETTINGS,
  loadSettings,
  overrideCss,
  pickEntry,
  resolveThemeId,
  resolvedAppearance,
  saveSettings,
  settingsStorageKey,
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

const appleL = entry('builtin:apple-light', 'light')
const appleD = entry('builtin:apple-dark', 'dark')
const paper = entry('builtin:paper', 'light')
const mine = entry('file:mine.css', 'light')
const mineDark = entry('file:dark.css', 'dark')
const entries = [appleL, appleD, paper, mine, mineDark]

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
  test('missing theme falls back to same-mode Apple', () => {
    const r = pickEntry(entries, 'file:gone.css', 'dark')
    expect(r.entry).toBe(appleD)
    expect(r.reason).toContain('gone.css')
  })
  test('failed check falls back with a reason', () => {
    const bad = entry('file:bad.css', 'light', false)
    const r = pickEntry([...entries, bad], 'file:bad.css', 'light')
    expect(r.entry).toBe(appleL)
    expect(r.reason).toBe('含网络地址')
  })
  test('mode mismatch falls back', () => {
    const r = pickEntry(entries, 'file:dark.css', 'light')
    expect(r.entry).toBe(appleL)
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
})
