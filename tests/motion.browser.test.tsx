import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { mouseAt, pressAt } from './mouse'
import { DEFAULT_SETTINGS, initThemes, setSettings } from '../src/state/themes'
import { toggleFind, toggleQuickOpen, toggleSettings, ui } from '../src/state/ui'

interface Session {
  send(method: string, params?: object): Promise<unknown>
  on(event: string, cb: (e: never) => void): void
  off(event: string, cb: (e: never) => void): void
}
const session = () => cdp() as unknown as Session

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const frame = () => new Promise((r) => requestAnimationFrame(r))
const one = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!
const left = (sel: string) => one(sel).getBoundingClientRect().left
const collapse = (sidebarCollapsed: boolean) => ui.set({ sidebarCollapsed })

/** what is on its way, without what goes on for ever or with the scroll bar */
const moving = () =>
  document
    .getAnimations()
    .filter((a) => a.timeline === document.timeline && a.effect!.getComputedTiming().endTime !== Infinity)
const settled = async () => {
  await sleep(20)
  await Promise.allSettled(moving().map((a) => a.finished))
  await frame()
}

beforeEach(async () => {
  await page.viewport(1000, 700)
  document.body.innerHTML = ''
  ui.set({
    findOpen: false,
    quickOpen: false,
    settingsOpen: false,
    message: '',
    sidebarView: 'files',
    sidebarCollapsed: false,
  })
})
afterEach(() => session().send('Emulation.setEmulatedMedia', { features: [] }))

const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `${i} ${'some words that break anew in a narrow window '.repeat(4)}`).join('\n\n') +
  '\n'

describe('the sidebar', () => {
  test('goes out of the window and back; the text goes half the way and keeps its size', async () => {
    await page.viewport(1300, 700)
    await mountApp({ markdown: paragraphs(30) })
    const pm = one('.mdr-editor-slot:not([hidden]) .ProseMirror')
    const text = () => pm.getBoundingClientRect()
    const open = text()
    const size = getComputedStyle(pm).fontSize
    collapse(true)
    await settled()
    expect(one('.mdr-sidebar').getBoundingClientRect().right).toBeLessThanOrEqual(0)
    expect(text().left - open.left).toBeCloseTo(-120, 0)
    expect(text().width).toBeCloseTo(open.width, 1)
    expect(getComputedStyle(pm).fontSize).toBe(size)
    collapse(false)
    await settled()
    expect(text().left).toBeCloseTo(open.left, 1)
    expect(left('.mdr-sidebar')).toBe(0)
  })

  test('turned round on the way it does not jump', async () => {
    await mountApp({ markdown: paragraphs(30) })
    collapse(true)
    await expect.poll(() => moving().length).toBeGreaterThan(3)
    const parts = ['.mdr-sidebar', '.mdr-sheet-l', '.mdr-flow > #editor-host']
    // stopped on the way, however busy the machine is
    moving().forEach((a) => {
      a.pause()
      a.currentTime = 70
    })
    await frame()
    const middle = (s: string) => {
      const box = one(s).getBoundingClientRect()
      return box.left + box.width / 2
    }
    const before = parts.map(middle)
    expect(left('.mdr-sidebar')).toBeLessThan(-20)
    collapse(false)
    await Promise.resolve()
    await sleep(0)
    const turned = moving().filter((a) => (a.effect as KeyframeEffect).target instanceof HTMLElement)
    turned.forEach((a) => {
      a.pause()
      a.currentTime = 0
    })
    parts.forEach((s, i) => expect(Math.abs(middle(s) - before[i]), s).toBeLessThan(1.5))
    turned.forEach((a) => a.play())
    await settled()
    expect(left('.mdr-sidebar')).toBe(0)
  })

  test('turned round before it has begun, and by a theme with a curve that is none, the window lives on', async () => {
    await mountApp({ markdown: 'one\n' })
    for (const wait of [async () => {}, () => Promise.resolve(), frame]) {
      collapse(true)
      await wait()
      collapse(false)
      await wait()
      expect(one('.mdr-sidebar')).not.toBeNull()
    }
    await settled()
    expect(left('.mdr-sidebar')).toBe(0)
    document.documentElement.style.setProperty('--mdr-ease-snappy', 'wobbly')
    try {
      ui.set({ sidebarView: 'outline', message: 'something to say' })
      await frame()
      expect(one('.mdr-sidebar')).not.toBeNull()
      expect(one('.mdr-banner')).not.toBeNull()
    } finally {
      document.documentElement.style.removeProperty('--mdr-ease-snappy')
    }
  })

  test('in a narrow window the lines break anew, and the text at the top stays there', async () => {
    await page.viewport(700, 700)
    await mountApp({ markdown: paragraphs(120) })
    const scroller = one('.mdr-scroll')
    scroller.scrollTop = 5000
    await sleep(300)
    const top = () => {
      const edge = scroller.getBoundingClientRect().top
      const p = [...document.querySelectorAll('.mdr-editor-slot:not([hidden]) .ProseMirror > p')].find(
        (e) => e.getBoundingClientRect().bottom > edge + 1,
      )!
      return Number.parseInt(p.textContent!, 10)
    }
    const before = top()
    expect(before).toBeGreaterThan(10)
    collapse(true)
    await settled()
    expect(Math.abs(top() - before)).toBeLessThanOrEqual(1)
    collapse(false)
    await settled()
    expect(top()).toBe(before)
  })
})

test('what closes is gone at once for the keyboard, and from the page a moment later', async () => {
  const { editor } = await mountApp({ markdown: 'one\n' })
  editor.view().focus()
  for (const [toggle, sel] of [
    [toggleQuickOpen, '.mdr-overlay'],
    [toggleSettings, '.mdr-dialog-backdrop'],
    [toggleFind, '.mdr-findbar'],
  ] as const) {
    toggle()
    await expect.poll(() => one(sel)).not.toBeNull()
    await sleep(50)
    toggle()
    await sleep(0)
    expect(one(sel), sel).not.toBeNull()
    expect(one(sel).inert, sel).toBe(true)
    await userEvent.keyboard('x')
    await expect.poll(() => one(sel), { timeout: 1000 }).toBeNull()
  }
  expect(editor.view().state.doc.textContent.match(/x/g)).toHaveLength(3)
})

describe('another theme', () => {
  /** the settings are open, and decide on the theme as they do in the app itself */
  const mount = async () => {
    await mountApp({ markdown: paragraphs(30) })
    await initThemes({ sessionKey: 'motion' })
    await setSettings({ ...DEFAULT_SETTINGS, appearance: 'light' })
    toggleSettings()
    await expect.poll(() => one('.mdr-settings')).not.toBeNull()
    await settled()
  }
  const choose = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('.mdr-seg button, .mdr-theme-row')]
      .find((b) => b.textContent === label)!
      .click()
  const mode = () => document.documentElement.dataset.mdrMode
  const pictures = () =>
    moving().filter((a) => /-(old|new)\(root\)$/.test((a.effect as KeyframeEffect).pseudoElement ?? ''))

  test('goes out over the window from where it was chosen', async () => {
    await mount()
    choose('深色')
    await expect.poll(() => pictures().length).toBe(2)
    expect(mode()).toBe('dark')
    // chosen again before that is over: the last one counts, and nothing is left behind
    choose('浅色')
    await expect.poll(mode).toBe('light')
    await expect.poll(() => pictures().length).toBe(2)
    await expect.poll(() => pictures().length).toBe(0)
    expect(one('.mdr-settings .mdr-seg .on').textContent).toBe('浅色')
  })

  test('a click meanwhile goes to what is under the pointer', async () => {
    await mount()
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('.mdr-settings .mdr-seg button')].find((b) => b.textContent === label)!
    const middle = (e: Element) => {
      const r = e.getBoundingClientRect()
      return [r.left + r.width / 2, r.top + r.height / 2] as const
    }
    const [dark, light] = [middle(button('深色')), middle(button('浅色'))]
    for (const pause of [40, 200]) {
      await pressAt(...dark)
      await expect.poll(() => pictures().length).toBe(2)
      await sleep(pause)
      await pressAt(...light)
      await expect.poll(mode).toBe('light')
      await expect.poll(() => button('浅色').getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => pictures().length).toBe(0)
    }
    // pressed on the title and let go over a button, it is no click on the button
    await pressAt(...dark)
    await expect.poll(() => pictures().length).toBe(2)
    await mouseAt('mousePressed', ...middle(one('.mdr-settings .mdr-dialog-title')))
    await mouseAt('mouseMoved', ...light, { buttons: 1, button: 'left' })
    await mouseAt('mouseReleased', ...light)
    await expect.poll(() => pictures().length).toBe(0)
    expect(mode()).toBe('dark')
    await pressAt(...light)
    await expect.poll(mode).toBe('light')
    await expect.poll(() => pictures().length).toBe(0)
    // and beside the panel it closes it
    await pressAt(...dark)
    await expect.poll(() => pictures().length).toBe(2)
    await pressAt(4, 690)
    await expect.poll(() => ui.get().settingsOpen).toBe(false)
  })

  test('is just there if it is the one for the other mode', async () => {
    await mount()
    let asked = 0
    const start = document.startViewTransition
    document.startViewTransition = ((change: () => void) => (asked++, start.call(document, change))) as never
    try {
      one('.mdr-settings-group:nth-of-type(3) .mdr-theme-row:nth-child(2)').click()
      await settled()
      expect(asked).toBe(0)
      one('.mdr-settings-group:nth-of-type(2) .mdr-theme-row:nth-child(2)').click()
      await settled()
      expect(asked).toBe(1)
    } finally {
      document.startViewTransition = start
    }
  })
})

test('a tick takes the place of the dot when the document has been saved, and goes', async () => {
  const { editor, store, files } = await mountApp({ markdown: 'one\n' })
  const edit = () => editor.view().dispatch(editor.view().state.tr.insertText('x', 1))
  const dot = () => one('.mdr-doc-title .mdr-dirty-dot')
  const tick = () => one('.mdr-doc-title .mdr-saved')
  const place = left('.mdr-doc-title .name')
  edit()
  await expect.poll(dot).not.toBeNull()
  expect(left('.mdr-doc-title .name')).toBe(place)
  expect(await store.save(store.snapshot().currentId!)).toBe(true)
  await expect.poll(tick).not.toBeNull()
  expect(dot()).toBeNull()
  await expect.poll(tick, { timeout: 2000 }).toBeNull()
  // not for a save that failed, nor for another document
  edit()
  await expect.poll(dot).not.toBeNull()
  files.failWrites = true
  expect(await store.save(store.snapshot().currentId!)).toBe(false)
  files.failWrites = false
  await sleep(50)
  expect(tick()).toBeNull()
  expect(dot()).not.toBeNull()
  files.put('D:\\test\\two.md', 'two\n')
  await store.open('D:\\test\\two.md')
  await sleep(50)
  expect(tick()).toBeNull()
  expect(dot()).toBeNull()
})

test('a notice that has got higher with a narrower window moves nothing later on', async () => {
  await mountApp({ markdown: 'one\n' })
  await page.viewport(1100, 700)
  ui.set({ message: '一条比较长的提示，窗口变窄之后要折成好几行才放得下。'.repeat(3) })
  await settled()
  const height = () => one('.mdr-banner').offsetHeight
  const before = height()
  await page.viewport(640, 700)
  await sleep(150)
  expect(height()).toBeGreaterThan(before)
  toggleQuickOpen()
  await expect.poll(() => one('.mdr-quickopen')).not.toBeNull()
  expect(moving().map((a) => (a.effect as KeyframeEffect).target)).not.toContain(one('.mdr-stage'))
})

test('nothing moves for someone who has switched animations off', async () => {
  await session().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })
  const { editor, store, files } = await mountApp({ markdown: 'one\n' })
  files.put('D:\\test\\two.md', 'two\n')
  for (const change of [
    () => collapse(true),
    () => collapse(false),
    () => ui.set({ sidebarView: 'outline' }),
    () => ui.set({ sidebarView: 'files', message: 'something to say' }),
    toggleQuickOpen,
    toggleQuickOpen,
    toggleSettings,
    toggleSettings,
  ]) {
    change()
    await frame()
    await frame()
    expect(moving().map((a) => (a.effect as KeyframeEffect).target), String(change)).toEqual([])
  }
  await store.open('D:\\test\\two.md')
  await frame()
  expect(moving()).toEqual([])
  expect(one('.mdr-overlay')).toBeNull()
  editor.view().dispatch(editor.view().state.tr.insertText('x', 1))
  await store.save(store.current()!.id)
  await expect.poll(() => one('.mdr-saved')).not.toBeNull()
  expect(moving()).toEqual([])
  await initThemes({ sessionKey: 'motion' })
  await setSettings({ ...DEFAULT_SETTINGS, appearance: 'light' })
  toggleSettings()
  await expect.poll(() => one('.mdr-settings')).not.toBeNull()
  one('.mdr-settings .mdr-seg button:last-child').click()
  await frame()
  expect(document.documentElement.dataset.mdrMode).toBe('dark')
  expect(moving()).toEqual([])
})

// An animation that the compositor does not take runs beside everything else the
// page has to do, and stops whenever that takes longer. Nothing tells: it only
// looks worse. The reasons are in the trace.
test('the compositor does every movement on its own', async () => {
  const { editor, store, files, workspace } = await mountApp({ markdown: paragraphs(30) })
  files.put('D:\\test\\two.md', '# two\n\n' + paragraphs(5))
  files.put('D:\\test\\sub\\three.md', 'three\n')
  await workspace.openFolder('D:\\test')
  await settled()

  interface TraceEvent {
    name: string
    pid: number
    id2?: { local?: string }
    args?: {
      data?: {
        compositeFailed?: number
        unsupportedProperties?: string[]
        nodeName?: string
        displayName?: string
      }
    }
  }
  const events: TraceEvent[] = []
  const collect = (e: { value: TraceEvent[] }) => void events.push(...e.value)
  session().on('Tracing.dataCollected', collect as never)
  const complete = new Promise<void>((resolve) => session().on('Tracing.tracingComplete', () => resolve()))
  await session().send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: { includedCategories: ['blink.animations', 'blink.user_timing', 'devtools.timeline', 'disabled-by-default-devtools.timeline'] },
  })
  // on a busy computer the page begins to record later than this returns
  await sleep(400)
  performance.mark('this page')
  const steps: (() => unknown)[] = [
    () => collapse(true),
    () => collapse(false),
    () => store.open('D:\\test\\two.md'),
    () => store.activate(store.snapshot().docs[0].id),
    () => ui.set({ message: 'something to say' }),
    () => ui.set({ message: '' }),
    () => editor.view().dispatch(editor.view().state.tr.insertText('x', 1)),
    () => store.save(store.current()!.id),
    toggleQuickOpen,
    toggleQuickOpen,
    toggleSettings,
    toggleSettings,
    toggleFind,
    toggleFind,
    () => ui.set({ sidebarView: 'outline' }),
  ]
  for (const step of steps) {
    await step()
    await sleep(120)
  }
  await settled()
  await session().send('Tracing.end')
  await complete
  session().off('Tracing.dataCollected', collect as never)

  // the browser records all of its pages, and in others of them other tests are running
  const { pid } = events.find((e) => e.name === 'this page')!
  const all = events.filter((e) => e.name === 'Animation' && e.pid === pid)
  const nameOf = new Map(
    all.flatMap((e) => {
      const { nodeName, displayName } = e.args?.data ?? {}
      return nodeName ? [[e.id2?.local, `${nodeName} ${displayName}`] as const] : []
    }),
  )
  // all that should move is in the trace; what the compositor has taken says no more
  const names = all.map((e) => e.args?.data?.nodeName ?? '').join('\n')
  for (const part of [
    'mdr-sidebar', 'mdr-sheet-l', 'mdr-flow', 'mdr-view', 'mdr-stage', 'mdr-banner', 'mdr-quickopen',
    'mdr-overlay mdr-leaving', 'mdr-settings', 'mdr-dialog-backdrop mdr-leaving', 'mdr-findbar', '::before',
    'mdr-dirty-dot', 'mdr-saved',
  ]) {
    expect(names, part).toContain(part)
  }
  const seen = all.filter((e) => e.args?.data?.compositeFailed !== undefined)
  // over before it was looked at, and no visible change
  const OVER = 1 << 2
  const NOTHING_TO_SEE = 1 << 17
  const failed = seen
    .map((e) => ({ ...e.args!.data!, of: nameOf.get(e.id2?.local) }))
    .filter((d) => d.compositeFailed! !== 0 && !(d.compositeFailed! & (OVER | NOTHING_TO_SEE)))
    // colours of text change on the main thread, in place
    .filter((d) => !d.unsupportedProperties?.every((p) => p === 'color'))
    .map((d) => `${d.of}: ${d.unsupportedProperties ?? ''} ${d.compositeFailed}`)
  expect([...new Set(failed)]).toEqual([])
})
