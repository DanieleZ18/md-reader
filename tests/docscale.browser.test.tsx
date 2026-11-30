import { beforeEach, describe, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { mountApp } from './mountApp'
import { setSettings } from '../src/state/themes'
import fixture from './fixtures-source/unalignable.md?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}
const frames = async (n = 3) => {
  for (let i = 0; i < n; i++) {
    await new Promise<void>((r) => requestAnimationFrame(() => r()))
  }
}

const scaleVar = () =>
  Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--mdr-scale'),
  )
// mountApp appends a fresh root per test; take the LAST mounted app
const last = <T extends Element>(sel: string): T => {
  const els = document.querySelectorAll<T>(sel)
  if (els.length === 0) throw new Error(`not found: ${sel}`)
  return els[els.length - 1]
}
const visiblePm = () => last<HTMLElement>('.mdr-editor-slot:not([hidden]) .ProseMirror')
// the editor mounts into the FIRST #editor-host — its scroller, not the last
const editorScroller = () => visiblePm().closest('.mdr-scroll') as HTMLElement
const px = (el: Element, prop: 'fontSize' | 'maxWidth' = 'fontSize') =>
  Number.parseFloat(getComputedStyle(el)[prop])

const MD =
  Array.from({ length: 140 }, (_, i) => `paragraph number ${i} with some filler text`).join(
    '\n\n',
  ) + '\n'

beforeEach(() => {
  // setSettings → applyEntry → getCurrentWindow() needs a mocked window;
  // mountApp installs its own richer mocks later in each test
  mockWindows('main')
  mockIPC(() => null)
  setSettings({ scaleWithWindow: true, fontSize: null, docWidth: null })
})

describe('docScale', () => {
  test('wider window scales the document column, not the chrome', async () => {
    await page.viewport(1000, 800)
    await mountApp({ markdown: MD })
    await frames()
    expect(scaleVar()).toBe(1)
    expect(px(visiblePm())).toBeCloseTo(16, 0)
    const sidebar = last<HTMLElement>('.mdr-sidebar')
    const title = last<HTMLElement>('.mdr-doc-title')
    const sidebarFs = px(sidebar)
    const titleFs = px(title)
    const colWidth = px(visiblePm(), 'maxWidth')

    await page.viewport(1800, 800)
    await frames()
    expect(scaleVar()).toBeGreaterThan(1)
    expect(px(visiblePm())).toBeGreaterThan(16)
    expect(px(visiblePm(), 'maxWidth')).toBeGreaterThan(colWidth)
    // chrome stays put
    expect(px(sidebar)).toBe(sidebarFs)
    expect(px(title)).toBe(titleFs)
  }, 30_000)

  test('h1 keeps its ratio to body text across scaling', async () => {
    await mountApp({ markdown: '# Title\n\n' + MD })
    const h1 = () => visiblePm().querySelector('h1')!
    const p = () => visiblePm().querySelector('p')!
    await page.viewport(1000, 800)
    await frames()
    const ratioBefore = px(h1()) / px(p())
    expect(ratioBefore).toBeCloseTo(1.875, 2)

    await page.viewport(1800, 800)
    await frames()
    expect(scaleVar()).toBeGreaterThan(1)
    expect(px(h1()) / px(p())).toBeCloseTo(ratioBefore, 4)
  }, 30_000)

  test('the 随窗口放大 switch pins scale to 1 when off', async () => {
    await mountApp({ markdown: MD })
    await page.viewport(1800, 800)
    await frames()
    expect(scaleVar()).toBeGreaterThan(1)

    setSettings({ scaleWithWindow: false })
    await frames()
    expect(scaleVar()).toBe(1)
    expect(px(visiblePm())).toBeCloseTo(16, 0)
  }, 30_000)

  test('source-mode textarea scales too', async () => {
    const { store, files } = await mountApp()
    files.put('D:\\test\\unalignable.md', fixture)
    const r = await store.open('D:\\test\\unalignable.md')
    if (!('id' in r)) throw new Error('open failed')
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)!.mode === 'source')

    const ta = last<HTMLTextAreaElement>('textarea.mdr-source')
    await page.viewport(1000, 800)
    await frames()
    const before = px(ta)
    await page.viewport(1800, 800)
    await frames()
    expect(scaleVar()).toBeGreaterThan(1)
    expect(px(ta)).toBeGreaterThan(before)
  }, 30_000)

  test('the block at the top of the view stays put across a scale change', async () => {
    await mountApp({ markdown: MD })
    await page.viewport(1000, 800)
    await frames()
    const scroller = editorScroller()
    // content-visibility estimates make "which block is at the top" ambiguous
    // (a skipped child reports a ~120px guess box overlapping its rendered
    // neighbors) — render everything for this test so rects are honest
    const style = document.createElement('style')
    style.textContent = '.ProseMirror > * { content-visibility: visible !important }'
    document.head.append(style)
    // scroll a real paragraph of the CURRENT doc to the top — scrollHeight/2
    // lands on a stale-document boundary in the stacked-slot harness
    const para = visiblePm().children[80] as HTMLElement
    para.scrollIntoView({ block: 'start' })
    await frames(2)

    const topBlock = () => {
      const rect = scroller.getBoundingClientRect()
      // same as the implementation: content-visibility makes per-child rects
      // unreliable, and probes can land in a block's margin — walk down
      const x = rect.left + scroller.clientWidth / 2
      for (const dy of [2, 14, 26, 40, 56]) {
        const hit = document.elementFromPoint(x, rect.top + dy)
        const owner = hit?.closest('.ProseMirror')
        if (hit && owner && hit !== owner && scroller.contains(owner)) {
          let el: Element = hit
          while (el.parentElement !== owner) el = el.parentElement!
          return { el, off: el.getBoundingClientRect().top - rect.top }
        }
      }
      throw new Error('no block at top')
    }
    const before = topBlock()

    await page.viewport(1800, 800)
    await frames()
    const after = topBlock()
    const linePx = px(visiblePm()) * 1.6
    expect(after.el).toBe(before.el)
    expect(Math.abs(after.off - before.off)).toBeLessThanOrEqual(linePx)
  }, 30_000)
})
