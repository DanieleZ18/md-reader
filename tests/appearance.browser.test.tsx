import { beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { applyTheme } from '../src/state/themes'
import { toggleSettings, ui } from '../src/state/ui'

type App = Awaited<ReturnType<typeof mountApp>>

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(30)
  }
}

const PM = '.mdr-editor-slot:not([hidden]) .ProseMirror'
const one = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)]
const box = (el: Element) => el.getBoundingClientRect()

/** whether a click at the middle of the element reaches it */
const reachable = (el: Element) => {
  const b = box(el)
  const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
  return hit !== null && el.contains(hit)
}

const alpha = (color: string) => {
  const m = color.match(/^rgba\(.*,\s*([\d.]+)\)$/)
  return m ? Number(m[1]) : 1
}

let app: App

async function open(name: string, markdown: string) {
  const path = `D:\\test\\${name}`
  app.files.put(path, markdown)
  const r = await app.store.open(path)
  if (!('id' in r)) throw new Error('open failed')
  await app.store.ready(r.id)
  await sleep(150)
}

const makeDirty = async () => {
  const v = app.editor.view()
  v.dispatch(v.state.tr.insertText('x', 1))
  await waitFor(() => app.store.current()!.dirty)
}

beforeAll(async () => {
  await page.viewport(1000, 700)
  app = await mountApp({ name: 'first.md', markdown: 'first\n' })
  applyTheme('light')
})

beforeEach(async () => {
  await page.viewport(1000, 700)
})

describe('document text', () => {
  const LONG = 'C:/Users/Someone/AppData/Local/Programs/Something/Very/Long/Path/Without/Any/Spaces/config.json'

  test('a long path in inline code wraps inside the column', async () => {
    await open('code.md', `Path \`${LONG}\` end\n`)
    for (const width of [1000, 640]) {
      await page.viewport(width, 700)
      await sleep(100)
      const p = one(`${PM} > p`)
      expect(box(p.querySelector('code')!).right).toBeLessThanOrEqual(box(p).right + 1)
    }
  })

  test('code in a table cell wraps inside the cell', async () => {
    await open('cells.md', `| 名称 | 路径 | 说明 |\n|---|---|---|\n| a | \`${LONG}\` | b |\n`)
    await page.viewport(640, 700)
    await sleep(100)
    const code = one(`${PM} td code`)
    expect(box(code).right).toBeLessThanOrEqual(box(code.closest('td')!).right + 1)
  })

  test('list numbers are complete and clear of the text at every size', async () => {
    await open('list.md', '9. a\n10. b\n11. c\n\nmid\n\n- x\n\nmid\n\n99. a\n100. b\n\nmid\n\n2024. year\n')
    for (const width of [1000, 1920]) {
      await page.viewport(width, 900)
      await sleep(150)
      const starts: number[] = []
      for (const label of all(`${PM} .label.ordered`)) {
        const range = document.createRange()
        range.selectNodeContents(label)
        const number = range.getBoundingClientRect()
        const text = box(label.closest('li')!.querySelector('.children p')!)
        const block = box(label.closest(`${PM} > *`)!)
        const what = `${label.textContent} at ${width}`
        // painted up to 4px outside its block, see overflow-clip-margin
        expect(number.left, what).toBeGreaterThanOrEqual(block.left - 4)
        expect(number.right, what).toBeLessThanOrEqual(text.left - 3)
        if (label.textContent!.length <= 3) {
          starts.push(Math.round(text.left))
          expect(text.left - number.right, what).toBeLessThan(6)
        }
      }
      starts.push(Math.round(box(one(`${PM} > ul .children p`)).left))
      // one to two digits and bullets share one text edge
      expect(new Set(starts).size, String(starts)).toBe(1)
    }
  })

  test('a block quote has one bar', async () => {
    await open('quote.md', '> outer\n>\n> > inner\n')
    const quotes = all(`${PM} blockquote`)
    expect(quotes).toHaveLength(2)
    for (const q of quotes) {
      expect(getComputedStyle(q).borderLeftWidth).toBe('3px')
      expect(getComputedStyle(q, '::before').content).toBe('none')
    }
  })
})

test('the front matter box follows its text when the window gets narrower and wider', async () => {
  await open(
    'fm.md',
    `---\nname: x\ndescription: ${'a long description that wraps over several lines '.repeat(6)}\nlast: LAST\n---\n\nbody\n`,
  )
  const area = one<HTMLTextAreaElement>('.mdr-fm-text')
  const wide = area.clientHeight
  expect(area.scrollHeight).toBe(wide)
  await page.viewport(640, 700)
  await sleep(100)
  expect(area.clientHeight).toBeGreaterThan(wide)
  expect(area.scrollHeight).toBe(area.clientHeight)
  await page.viewport(1000, 700)
  await sleep(100)
  expect(area.clientHeight).toBe(wide)
  await userEvent.click(area)
  await userEvent.keyboard('{Control>}{End}{/Control}{Enter}more: 1')
  expect(area.clientHeight).toBeGreaterThan(wide)
  expect(area.scrollHeight).toBe(area.clientHeight)
})

describe('floating parts of the editor', () => {
  test('toolbar, insert menu and table handles have readable icons', async () => {
    await open('icons.md', 'select this text\n\n| a | b |\n|---|---|\n| 1 | 2 |\n')
    const v = app.editor.view()
    v.focus()
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 8, 12)))
    await waitFor(() => one('.mdr-editor-slot:not([hidden]) .milkdown-toolbar')?.dataset.show === 'true')
    for (const sel of ['.milkdown-toolbar .toolbar-item svg', '.cell-handle svg', '.line-handle svg']) {
      const icons = all(`.mdr-editor-slot:not([hidden]) ${sel}`)
      expect(icons.length, sel).toBeGreaterThan(0)
      for (const i of icons) expect(alpha(getComputedStyle(i).fill), sel).toBe(1)
    }
  })

  for (const [name, before] of [
    ['below a paragraph', 'para\n\n'],
    ['at the top of the document', ''],
  ]) {
    test(`the column menu of a table ${name} can be clicked and moves nothing`, async () => {
      await open(
        `menu${before.length}.md`,
        `${before}| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n\nend\n`,
      )
      const cell = all(`${PM} .table-wrapper > table td`)[1]
      await userEvent.click(cell)
      await userEvent.hover(cell)
      // looked up again each time: the table may be drawn anew after a click
      const handle = () => one(`${PM} [data-role="col-drag-handle"]`)
      await waitFor(() => handle().dataset.show === 'true')
      const places = () =>
        [one(`${PM} .table-wrapper > table`), all(`${PM} > p`).at(-1)!].map((e) => Math.round(box(e).top))
      const still = places()
      await sleep(300)
      await userEvent.click(handle(), { force: true })
      const group = () => handle().querySelector<HTMLElement>('.button-group')!
      await waitFor(() => group().dataset.show === 'true')
      await sleep(100)
      const buttons = [...group().querySelectorAll('button')]
      expect(buttons.map(reachable)).toEqual([true, true, true, true])
      expect(box(group()).top).toBeGreaterThanOrEqual(box(one('.mdr-scroll')).top)
      expect(places()).toEqual(still)
    })
  }
})

describe('window frame', () => {
  test('the find bar leaves the banner buttons free and hides the text under it', async () => {
    await open('find.md', 'word\n\n'.repeat(60))
    const host = one('#editor-host')
    const slot = one('.mdr-editor-slot:not([hidden])')
    ui.set({ findOpen: true })
    await makeDirty()
    app.files.mutate('D:\\test\\find.md', 'changed\n')
    app.files.emit('D:\\test\\find.md', 'modified')
    await waitFor(() => all('.mdr-banner-btn').length === 2)
    expect(all('.mdr-banner-btn').map(reachable)).toEqual([true, true])
    expect(alpha(getComputedStyle(one('.mdr-findbar')).backgroundColor)).toBe(1)
    // the document still scrolls, and is the same one after the bar has closed
    const scroller = one('.mdr-scroll')
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight)
    ui.set({ findOpen: false })
    await sleep(50)
    expect(one('#editor-host')).toBe(host)
    expect(slot.isConnected).toBe(true)
  })

  test('a long name is shortened and keeps clear of the window buttons', async () => {
    await open('project-weekly-planning-and-retrospective-notes-for-the-whole-team-2026-12.md', 'one\n')
    await makeDirty()
    for (const width of [1000, 640]) {
      await page.viewport(width, 600)
      await sleep(100)
      const title = box(one('.mdr-doc-title'))
      const dot = box(one('.mdr-doc-title .mdr-dirty-dot'))
      expect(title.right).toBeLessThanOrEqual(box(one('.mdr-cap')).left)
      expect(dot.width).toBe(6)
      expect(dot.right).toBeLessThanOrEqual(title.right + 0.5)
      const name = one('.mdr-doc-title .name')
      expect(name.scrollWidth).toBeGreaterThan(name.clientWidth)
      expect(getComputedStyle(name).textOverflow).toBe('ellipsis')
    }
  })

  test('the title tells the path and still moves the window', async () => {
    await open('title.md', 'one\n')
    const name = one('.mdr-doc-title .name')
    expect(name.title).toBe('D:\\test\\title.md')
    const b = box(name)
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)!
    expect(hit).toBe(name)
    expect(hit.hasAttribute('data-tauri-drag-region')).toBe(true)
  })

  // main.tsx waits for this before it shows the window
  test('painting the name of the first document is reported by the browser', async () => {
    const seen: string[] = []
    const observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) seen.push((e as PerformanceEntry & { identifier: string }).identifier)
    })
    observer.observe({ type: 'element', buffered: true })
    await waitFor(() => seen.length > 0, 3000)
    observer.disconnect()
    expect(seen).toContain('document')
  })
})

describe('keyboard in the settings panel', () => {
  const shown = () => document.querySelector('.mdr-settings') !== null
  const inPanel = () => one('.mdr-settings').contains(document.activeElement)
  const text = () => app.editor.view().state.doc.textContent

  test('nothing behind the panel can be typed into, and the document has the keyboard afterwards', async () => {
    await open('behind.md', 'one\n')
    app.editor.view().focus()
    toggleSettings()
    await waitFor(shown)
    await userEvent.keyboard('QQ{Enter}{Delete}')
    expect(text()).toBe('one')
    expect(inPanel()).toBe(true)

    const count = one('.mdr-settings').querySelectorAll('button:enabled, input:enabled').length
    for (let i = 0; i < count + 2; i++) {
      await userEvent.keyboard('{Tab}')
      expect(inPanel(), `Tab ${i}`).toBe(true)
    }
    for (let i = 0; i < 4; i++) {
      await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
      expect(inPanel(), `Shift+Tab ${i}`).toBe(true)
    }

    await userEvent.keyboard('{Escape}')
    await waitFor(() => !shown())
    await userEvent.keyboard('Z')
    expect(text()).toContain('Z')
  })

  test('a field that was being edited gets the keyboard back', async () => {
    await open('field.md', '---\nname: x\n---\n\none\n')
    const area = one('.mdr-fm-text')
    area.focus()
    toggleSettings()
    await waitFor(shown)
    expect(inPanel()).toBe(true)
    toggleSettings()
    await waitFor(() => !shown())
    expect(document.activeElement).toBe(area)
  })
})

test('high contrast: what is chosen has a line around it', async () => {
  const session = cdp() as unknown as { send(method: string, params: object): Promise<unknown> }
  const forced = (value: string) =>
    session.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value }] })
  await open('contrast.md', '- one\n  - two\n')
  await forced('active')
  try {
    toggleSettings()
    await waitFor(() => one('.mdr-settings') !== null)
    for (const sel of ['.mdr-sidebar .mdr-seg button', '.mdr-settings .mdr-seg button', '.mdr-row']) {
      const marked = all(sel).filter((e) => getComputedStyle(e).outlineStyle === 'solid')
      expect(marked, sel).toEqual(all(sel).filter((e) => e.matches('.on, .current')))
      expect(marked.length, sel).toBe(1)
    }
    const swatches = all('.mdr-theme-swatch').map((e) => getComputedStyle(e).backgroundColor)
    expect(new Set(swatches).size).toBeGreaterThan(3)
  } finally {
    toggleSettings()
    await forced('none')
  }
})
