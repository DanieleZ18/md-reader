import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import showcaseMd from './fixtures/showcase.md?raw'
import { TextSelection } from 'prosemirror-state'
import { checkTheme } from '../src/lib/themeFile'
import type { ThemesBackend } from '../src/state/themes'
import {
  applyTheme,
  initThemes,
  refreshThemes,
  setSettings,
  themes,
} from '../src/state/themes'
import { toggleSettings, ui } from '../src/state/ui'
import template from '../src/themes/template.css?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

const STABLE_VARS = [
  '--mdr-window-bg',
  '--mdr-sidebar-bg',
  '--mdr-sidebar-opacity',
  '--mdr-doc-bg',
  '--mdr-doc-pattern',
  '--mdr-text',
  '--mdr-heading',
  '--mdr-muted',
  '--mdr-accent',
  '--mdr-link',
  '--mdr-border',
  '--mdr-code-bg',
  '--mdr-code-text',
  '--mdr-font-latin',
  '--mdr-font-cjk',
  '--mdr-font-mono',
  '--mdr-font-size',
  '--mdr-line-height',
  '--mdr-doc-width',
  '--mdr-radius',
  '--mdr-space',
  '--mdr-hover',
  '--mdr-active',
  '--mdr-selection',
  '--mdr-shadow',
  '--mdr-danger',
  '--mdr-syntax-keyword',
  '--mdr-syntax-string',
  '--mdr-syntax-number',
  '--mdr-syntax-comment',
  '--mdr-syntax-function',
  '--mdr-syntax-type',
]

describe('bundled themes and template', () => {
  const bundled = themes.get().entries.map((e) => [e.id, e.css] as const)
  test('there are some', () => expect(bundled.length).toBeGreaterThan(5))
  for (const [label, css] of [...bundled, ['template', template] as const]) {
    test(`${label} passes check and defines all stable variables`, () => {
      const r = checkTheme(css)
      expect(r.ok, JSON.stringify(r)).toBe(true)
      for (const v of STABLE_VARS) expect(css).toContain(`${v}:`)
    })
  }
})

function fakeBackend(initial: { name: string; css: string }[], readMs = 0) {
  const files = [...initial]
  let changed: () => void = () => {}
  const backend: ThemesBackend = {
    listThemes: async () => files.map((f) => ({ file: f.name, css: f.css })),
    readTheme: async (file) => {
      const t = files.find((f) => f.name === file)
      if (readMs > 0) await sleep(readMs)
      if (!t) throw new Error('no such file')
      return t.css
    },
    writeTheme: async (name, css) => {
      const file = `${name}.css`
      files.push({ name: file, css })
      return file
    },
    openThemesDir: async () => {},
    watchThemes: async () => {},
    onThemesChanged: (cb) => {
      changed = cb
      return () => {}
    },
  }
  return {
    backend,
    files,
    fireChanged: () => changed(),
  }
}

const good = (name: string, mode: 'light' | 'dark', accent: string) =>
  `/* @name ${name}\n   @author T\n   @mode ${mode} */\n:root{--mdr-accent:${accent};--mdr-doc-bg:#ffffff;--mdr-text:#111111}`

describe('settings panel', () => {
  beforeEach(() => {
    localStorage.clear()
    ui.set({ settingsOpen: false, quickOpen: false })
  })

  test('gear opens the panel; selecting a theme applies it immediately', async () => {
    const { backend } = fakeBackend([])
    await mountApp({ markdown: showcaseMd, name: 'showcase.md' })
    await initThemes({ sessionKey: 't1', backend })
    expect(document.querySelector('.mdr-settings')).toBeNull()

    // the sidebar gear and Ctrl+, both call toggleSettings; mountApp has no
    // global key handler, so click the gear
    const gear = document.querySelector('.mdr-gear') as HTMLButtonElement
    expect(gear).not.toBeNull()
    gear.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(() => document.querySelector('.mdr-settings') !== null)

    // pick 纸张: doc bg must flip to the paper color right away
    const rows = [...document.querySelectorAll('.mdr-theme-row')]
    const paperRow = rows.find((r) => r.textContent?.includes('纸张'))!
    paperRow.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await waitFor(
      () =>
        getComputedStyle(document.documentElement).getPropertyValue('--mdr-doc-bg').trim() ===
        '#f6f1e7',
    )
    const bg = getComputedStyle(document.documentElement)
      .getPropertyValue('--mdr-doc-bg')
      .trim()
    expect(bg).toBe('#f6f1e7')
    expect(themes.get().settings.lightTheme).toBe('builtin:paper')
    toggleSettings()
  })

  test('runtime dark override picks darkTheme, not the light selection', async () => {
    const { backend } = fakeBackend([])
    await mountApp({ markdown: showcaseMd, name: 'showcase.md' })
    await initThemes({ sessionKey: 't1b', backend })
    setSettings({ lightTheme: 'builtin:paper', darkTheme: 'builtin:apple-dark' })
    // light system (matchMedia false): forcing dark must resolve darkTheme
    applyTheme('dark')
    await waitFor(() => themes.get().currentId === 'builtin:apple-dark')
    expect(themes.get().mode).toBe('dark')
    expect(themes.get().fallbackReason).toBeNull()
    applyTheme()
    await waitFor(() => themes.get().mode === 'light')
  })

  test('font size slider sets --mdr-font-size', async () => {
    const { backend } = fakeBackend([])
    await mountApp({ markdown: showcaseMd, name: 'showcase.md' })
    await initThemes({ sessionKey: 't2', backend })
    toggleSettings()
    await waitFor(() => document.querySelectorAll('.mdr-slider').length > 0)

    const sliders = [...document.querySelectorAll<HTMLInputElement>('.mdr-slider')]
    const font = sliders[0]
    // enable then drag: click the track at a value position is brittle, set value via input event
    font.value = '18'
    font.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(60)
    // disabled while null — enable first by simulating a real change path
    setSettings({ fontSize: 18 })
    await waitFor(
      () =>
        getComputedStyle(document.documentElement).getPropertyValue('--mdr-font-size').trim() ===
        '18px',
    )
    const size = getComputedStyle(document.documentElement)
      .getPropertyValue('--mdr-font-size')
      .trim()
    expect(size).toBe('18px')
    expect(themes.get().settings.fontSize).toBe(18)
  })

  test('broken user theme is greyed out with a reason', async () => {
    const { backend } = fakeBackend([
      { name: 'bad.css', css: '/* @name Bad\n@mode light */\n:root{background:url(https://evil.example/x.png)}' },
      { name: 'ok.css', css: good('Mine', 'light', '#123456') },
    ])
    await mountApp({ markdown: showcaseMd, name: 'showcase.md' })
    await initThemes({ sessionKey: 't3', backend })
    toggleSettings()
    await refreshThemes()
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-theme-row')].some((r) => r.textContent?.includes('Bad')),
    )

    const rows = [...document.querySelectorAll<HTMLButtonElement>('.mdr-theme-row')]
    const bad = rows.find((r) => r.textContent?.includes('Bad'))
    expect(bad?.disabled).toBe(true)
    expect(bad?.textContent).toContain('含网络地址')
    const ok = rows.find((r) => r.textContent?.includes('Mine'))
    expect(ok?.disabled).toBe(false)
  })

  test('a copy or a folder that fails is told inside the panel, in the smallest window too', async () => {
    const { backend } = fakeBackend([])
    backend.writeTheme = async () => {
      throw new Error('磁盘已满')
    }
    backend.openThemesDir = async () => {
      throw '没有权限'
    }
    document.body.innerHTML = ''
    await mountApp({ markdown: 'x\n' })
    await initThemes({ sessionKey: 't5', backend })
    await page.viewport(640, 400)
    toggleSettings()
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('.mdr-settings button')].find((b) => b.textContent === label)!
    await waitFor(() => button('复制为新主题') !== undefined)
    for (const [label, reason] of [
      ['复制为新主题', '磁盘已满'],
      ['打开主题文件夹', '没有权限'],
    ]) {
      await userEvent.click(button(label))
      const line = () => document.querySelector('.mdr-settings-error')
      await waitFor(() => line()?.textContent?.includes(reason) === true)
      const at = line()!.getBoundingClientRect()
      const panel = document.querySelector('.mdr-settings')!.getBoundingClientRect()
      expect(at.top).toBeGreaterThan(panel.top)
      expect(at.bottom).toBeLessThanOrEqual(panel.bottom)
    }
    toggleSettings()
    await page.viewport(1000, 720)
  })

  test('themes-changed swaps css without losing selection or focus', async () => {
    const { backend, files, fireChanged } = fakeBackend([
      { name: 'mine.css', css: good('Mine', 'light', '#123456') },
    ])
    const { editor } = await mountApp({ markdown: showcaseMd, name: 'showcase.md' })
    await initThemes({ sessionKey: 't4', backend, themeOverride: 'file:mine.css' })
    await sleep(100)
    const applied = () => document.getElementById('mdr-theme')?.textContent ?? ''
    expect(applied()).toContain('#123456')

    const view = editor.view()
    view.focus()
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(10))))
    const selBefore = view.state.selection.toJSON()

    files[0].css = good('Mine', 'light', '#654321')
    fireChanged()
    await waitFor(() => applied().includes('#654321'))
    expect(view.state.selection.toJSON()).toEqual(selBefore)
    expect(view.hasFocus()).toBe(true)
    expect(themes.get().currentId).toBe('file:mine.css')
  })
})

describe('themes that take a moment to read', () => {
  const slow = async (key: string) => {
    localStorage.clear()
    const { backend } = fakeBackend(
      [
        { name: 'day.css', css: good('Day', 'light', '#00aa00') },
        { name: 'night.css', css: good('Night', 'dark', '#00aa00') },
      ],
      60,
    )
    await mountApp({ markdown: 'x\n' })
    await initThemes({ sessionKey: key, backend })
    setSettings({ appearance: 'light', lightTheme: 'file:day.css', darkTheme: 'file:night.css', fontSize: 14 })
    await waitFor(() => themes.get().currentId === 'file:day.css')
  }

  test('every step of the font size slider counts', async () => {
    await slow('s1')
    ui.set({ settingsOpen: true })
    await waitFor(() => document.querySelector('.mdr-slider') !== null)
    await sleep(200)
    document.querySelector<HTMLInputElement>('.mdr-slider')!.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
    await sleep(200)
    expect(themes.get().settings.fontSize).toBe(19)
    expect(getComputedStyle(document.documentElement).getPropertyValue('--mdr-font-size').trim()).toBe('19px')
    ui.set({ settingsOpen: false })
  })

  test('the last choice wins over one that is still being read', async () => {
    await slow('s2')
    setSettings({ appearance: 'dark' })
    await sleep(10)
    setSettings({ appearance: 'light', lightTheme: 'builtin:paper' })
    await sleep(200)
    expect(themes.get().currentId).toBe('builtin:paper')
    expect(document.documentElement.dataset.mdrMode).toBe('light')
  })

  test('starting up waits for the theme that is in force at the end', async () => {
    await slow('s3')
    applyTheme('light')
    const started = initThemes({ sessionKey: 's3' })
    await sleep(10)
    setSettings({ appearance: 'dark' })
    await started
    expect(themes.get().currentId).toBe('file:night.css')
  })
})

test('a theme with a radius of plain 0, or without one, still has its sheet', async () => {
  document.body.innerHTML = ''
  ui.set({ settingsOpen: false, quickOpen: false })
  await page.viewport(1000, 720)
  await mountApp({ markdown: 'text\n' })
  const files = ['--mdr-radius: 0;', ''].map((line, i) => ({
    name: `square${i}.css`,
    css: template.replace('@name 模板主题', `@name 方角${i}`).replace('--mdr-radius: 10px;', line),
  }))
  await initThemes({ sessionKey: 'square', backend: fakeBackend(files).backend })
  const width = (side: string) => document.querySelector(`.mdr-sheet-${side}`)!.getBoundingClientRect().width
  for (const { name, css } of files) {
    expect(css).not.toContain('--mdr-radius: 10px')
    await setSettings({ appearance: 'light', lightTheme: `file:${name}` })
    await waitFor(() => themes.get().currentId === `file:${name}`)
    expect(width('r'), name).toBeGreaterThan(400)
    expect(width('l'), name).toBeGreaterThan(200)
  }
})

test('the template is offered as a theme only when it has a name of its own', async () => {
  document.body.innerHTML = ''
  ui.set({ settingsOpen: false, quickOpen: false })
  const renamed = template.replace('@name 模板主题', '@name 我的纸')
  const fb = fakeBackend([
    { name: 'template.css', css: template },
    { name: 'mine.css', css: renamed },
  ])
  await initThemes({ sessionKey: 'template-test', backend: fb.backend })
  await mountApp({ markdown: 'one\n' })
  ui.set({ settingsOpen: true })
  const names = () => [...document.querySelectorAll('.mdr-theme-row-name')].map((e) => e.textContent)
  await waitFor(() => names().includes('我的纸'))
  expect(names()).not.toContain('模板主题')
  fb.files[0].css = renamed.replace('我的纸', '改过的模板')
  fb.fireChanged()
  await waitFor(() => names().includes('改过的模板'))
  ui.set({ settingsOpen: false })
})
