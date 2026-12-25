import { beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { mouseAt, pressAt } from './mouse'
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

/** until whatever moves has arrived */
const settled = async () => {
  await sleep(20)
  const moving = document.getAnimations().filter((a) => {
    const end = a.effect?.getComputedTiming().endTime
    return a.timeline === document.timeline && end !== Infinity
  })
  await Promise.allSettled(moving.map((a) => a.finished))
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
          expect(text.left - number.right, what).toBeLessThanOrEqual(6.5)
        }
      }
      starts.push(Math.round(box(one(`${PM} > ul .children p`)).left))
      // one to two digits and bullets share one text edge
      expect(new Set(starts).size, String(starts)).toBe(1)
    }
  })

  test('a block quote has one bar, as high as its text', async () => {
    await open('quote.md', '> outer\n>\n> > inner\n')
    const quotes = all(`${PM} blockquote`)
    expect(quotes).toHaveLength(2)
    for (const q of quotes) {
      expect(getComputedStyle(q).borderLeftWidth).toBe('0px')
      expect(getComputedStyle(q, '::before').width).toBe('3px')
      // no margin of the last paragraph below the text
      expect(box(q).bottom - box(q.lastElementChild!).bottom).toBeLessThanOrEqual(2)
    }
  })

  test('paragraphs have the line height of the theme', async () => {
    await open('lines.md', 'one\n\n- two\n')
    for (const p of all(`${PM} p`)) {
      const { fontSize, lineHeight } = getComputedStyle(p)
      expect(parseFloat(lineHeight) / parseFloat(fontSize)).toBeCloseTo(1.75, 2)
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

test('a few lines below their properties leave nothing to scroll', async () => {
  await open('short.md', '---\nname: x\nmore: y\n---\n\n# Title\n\nA line.\n')
  expect(one('.mdr-frontmatter')).not.toBeNull()
  const scroller = one('.mdr-scroll')
  expect(scroller.scrollHeight).toBe(scroller.clientHeight)
})

test('selected code can be read in a light theme', async () => {
  await open('selected.md', '```js\nconst a = 1\nconst b = 2\n```\n')
  await userEvent.click(one(`${PM} .cm-line`))
  await userEvent.keyboard('{Control>}a{/Control}')
  await waitFor(() => all(`${PM} .cm-selectionBackground`).length > 0)
  const probe = document.createElement('div')
  probe.style.background = 'var(--mdr-selection)'
  document.body.append(probe)
  const { backgroundColor } = getComputedStyle(one(`${PM} .cm-selectionBackground`))
  expect(backgroundColor).toBe(getComputedStyle(probe).backgroundColor)
  probe.remove()
})

test('a theme that colours the current row colours its icon and its ending as well', async () => {
  await open('current.md', 'one\n')
  const theme = document.createElement('style')
  theme.textContent = '.mdr-row.current { background: rgb(59, 125, 59); color: rgb(255, 255, 255) } .mdr-row.current > svg { color: rgb(250, 250, 250) }'
  document.head.append(theme)
  try {
    const row = one('.mdr-opened .mdr-row.current')
    await userEvent.hover(row)
    await settled()
    expect(getComputedStyle(row).backgroundColor).toBe('rgb(59, 125, 59)')
    expect(getComputedStyle(row.querySelector('svg')!).color).toBe('rgb(250, 250, 250)')
    // white, only thinner
    expect(getComputedStyle(row.querySelector('.mdr-ext')!).color).toMatch(/^color\(srgb 1 1 1 \//)
  } finally {
    theme.remove()
  }
})

describe('floating parts of the editor', () => {
  // the line where a dragged block will land is placed by coordinates of the window
  test('what is fixed counts from the window, also when the text is scrolled', async () => {
    await open('fixed.md', 'a paragraph\n\n'.repeat(80))
    one('.mdr-scroll').scrollTop = 600
    await settled()
    const line = document.createElement('div')
    line.style.cssText = 'position: fixed; left: 300px; top: 200px; width: 10px; height: 4px'
    one('.mdr-editor-slot:not([hidden]) .milkdown').append(line)
    try {
      expect([box(line).left, box(line).top]).toEqual([300, 200])
    } finally {
      line.remove()
    }
  })

  test('toolbar, insert menu and table handles have readable icons', async () => {
    await open('icons.md', 'select this text\n\n| a | b |\n|---|---|\n| 1 | 2 |\n')
    const v = app.editor.view()
    v.focus()
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 8, 12)))
    await waitFor(() => one('.mdr-editor-slot:not([hidden]) .milkdown-toolbar')?.dataset.show === 'true')
    for (const sel of ['.milkdown-toolbar .toolbar-item', '.cell-handle .button-group', '.line-handle']) {
      const lines = all(`.mdr-editor-slot:not([hidden]) ${sel} svg path`)
      expect(lines.length, sel).toBeGreaterThan(0)
      for (const l of lines) {
        const { stroke, fill } = getComputedStyle(l)
        expect(fill, sel).toBe('none')
        expect(stroke, sel).toMatch(/^rgb/)
        expect(alpha(stroke), sel).toBe(1)
      }
    }
  })

  test('the bar of a selection and the card of a link stay beside the sidebar', async () => {
    await open('beside.md', '[a link](https://example.com/one) at the beginning of the line\n\nmore\n')
    const sidebar = box(one('.mdr-sidebar')).right
    for (const width of [1000, 820, 640]) {
      await page.viewport(width, 600)
      const v = app.editor.view()
      v.focus()
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1, 3)))
      const bar = () => one('.mdr-editor-slot:not([hidden]) .milkdown-toolbar')
      await waitFor(() => bar().dataset.show === 'true')
      await settled()
      expect(box(bar()).left, `bar at ${width}`).toBeGreaterThan(sidebar)
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, v.state.doc.content.size - 1)))
      const link = box(one(`${PM} a`))
      await mouseAt('mouseMoved', link.left + 60, link.top + 100)
      for (const dx of [6, 9, 12]) await mouseAt('mouseMoved', link.left + dx, link.top + link.height / 2)
      const card = () => one('.mdr-editor-slot:not([hidden]) .milkdown-link-preview')
      await waitFor(() => card()?.dataset.show === 'true')
      await settled()
      const button = card().querySelector('.button')!
      expect(box(button).left, `card at ${width}`).toBeGreaterThan(sidebar)
      expect(reachable(button), `card at ${width}`).toBe(true)
      await mouseAt('mouseMoved', width - 60, 500)
      await waitFor(() => card().dataset.show === 'false')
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

describe('the handles of a table', () => {
  const role = (name: string) => one(`${PM} [data-role="${name}-drag-handle"]`)
  /** as a hand does it: from the cell to the middle of the handle, not in one leap */
  async function reach(cell: Element, name: 'row' | 'col') {
    const from = box(cell)
    const [x, y] = [from.left + Math.min(40, from.width / 2), from.top + from.height / 2]
    await mouseAt('mouseMoved', x + 6, y + 1)
    await sleep(60)
    await mouseAt('mouseMoved', x, y)
    await waitFor(() => role(name).dataset.show === 'true')
    await sleep(80)
    const to = box(role(name))
    // the bar that can be seen, which need not be the middle of what can be pressed
    const bar = getComputedStyle(role(name), '::before')
    const [tx, ty] =
      name === 'row'
        ? [to.right - parseFloat(bar.marginRight) - parseFloat(bar.width) / 2, to.top + to.height / 2]
        : [to.left + to.width / 2, to.bottom - parseFloat(bar.marginBottom) - parseFloat(bar.height) / 2]
    for (let i = 1; i <= 12; i++) {
      await mouseAt('mouseMoved', x + ((tx - x) * i) / 12, y + ((ty - y) * i) / 12)
      await sleep(16)
    }
    await sleep(120)
    return [tx, ty] as const
  }

  for (const width of [1000, 640]) {
    test(`can be seen and pressed when the pointer gets there, in a window ${width} px wide`, async () => {
      await page.viewport(width, 600)
      await open(`handles${width}.md`, 'para\n\n| name | b |\n|---|---|\n| cell | d |\n| e | f |\n\nend\n')
      const cells = () => all(`${PM} .table-wrapper > table :is(th, td)`)
      for (const [index, name, count] of [[0, 'row', 2], [2, 'row', 2], [1, 'col', 3]] as const) {
        await userEvent.click(all(`${PM} > p`)[0])
        // Milkdown hides the handles 200 ms after the pointer has left, even if it is back
        await sleep(300)
        const [x, y] = await reach(cells()[index], name)
        const what = `${name} of cell ${index}`
        expect(document.elementFromPoint(x, y)?.closest('[data-role]'), what).toBe(role(name))
        expect(getComputedStyle(role(name)).opacity, what).toBe('1')
        await pressAt(x, y)
        await sleep(80)
        const { selection } = app.editor.view().state
        expect(selection.ranges.length, what).toBe(count)
      }
      // and the first letter of a row belongs to the text
      const first = cells()[2]
      const range = document.createRange()
      range.setStart(first.querySelector('p')!.firstChild!, 0)
      range.setEnd(first.querySelector('p')!.firstChild!, 1)
      const letter = range.getBoundingClientRect()
      const at = document.elementFromPoint(letter.left + 1, letter.top + letter.height / 2)!
      expect(first.contains(at)).toBe(true)
    })
  }
})

describe('a press on a handle, in a table that is longer than the window', () => {
  const role = (name: string) => one(`${PM} [data-role="${name}-drag-handle"]`)
  const rows = () => all(`${PM} .table-wrapper > table tr`)
  const cell = (row: number, column: number) => rows()[row].children[column] as HTMLElement
  async function middleOf(row: number, column: number) {
    cell(row, column).scrollIntoView({ block: 'center' })
    await settled()
    const at = box(cell(row, column))
    return [at.left + at.width / 2, at.top + at.height / 2] as const
  }
  /** shows the handles and presses one for as long as a hand does */
  async function press(row: number, column: number, name: 'row' | 'col') {
    const [x, y] = await middleOf(row, column)
    // the page has moved under the pointer: past the 200 ms after which Milkdown hides the handles
    await sleep(250)
    await mouseAt('mouseMoved', x + 6, y + 1)
    await sleep(60)
    await mouseAt('mouseMoved', x, y)
    await waitFor(() => role(name).dataset.show === 'true')
    await sleep(80)
    const to = box(role(name))
    const place = [to.left + to.width / 2, to.top + to.height / 2] as const
    await mouseAt('mouseMoved', ...place)
    await sleep(30)
    await mouseAt('mousePressed', ...place)
    await sleep(60)
    // a hand is not quite steady
    const [dx, dy] = name === 'row' ? [1, 7] : [7, 1]
    await mouseAt('mouseMoved', place[0] + dx, place[1] + dy, { buttons: 1, button: 'left' })
    await sleep(40)
    await mouseAt('mouseReleased', place[0] + dx, place[1] + dy)
    await sleep(150)
  }
  const selected = () => all(`${PM} .selectedCell`).map((c) => c.textContent)

  test('selects its row at once, whatever was selected before', async () => {
    await page.viewport(1000, 600)
    const line = (i: number) => `| left${i} | right${i} |\n`
    await open('handle.md', `para\n\n| a | b |\n|---|---|\n${Array.from({ length: 40 }, (_, i) => line(i)).join('')}\nend\n`)
    // a cell clicked before, in the first column and in the second
    for (const column of [0, 1]) {
      await pressAt(...(await middleOf(19 + column, column)))
      await sleep(600)
      await press(19 + column, column, 'row')
      expect(selected(), `after a click in column ${column}`).toEqual([`left${18 + column}`, `right${18 + column}`])
    }
    // a row selected before
    await press(22, 0, 'row')
    expect(selected(), 'after another row').toEqual(['left21', 'right21'])
    expect(role('row').querySelector<HTMLElement>('.button-group')!.dataset.show).toBe('true')
    // and the handle has given the text the keyboard
    ;(document.activeElement as HTMLElement).blur()
    await press(23, 1, 'row')
    expect(selected()).toEqual(['left22', 'right22'])
    expect(app.editor.view().hasFocus()).toBe(true)
    // and the text can be used as before
    for (let i = 0; i < 2; i++) {
      await pressAt(...(await middleOf(20, 1)))
      await sleep(600)
    }
    await userEvent.keyboard('x')
    expect(cell(20, 1).textContent).toContain('x')
  })
})

describe('window frame', () => {
  test('maximized, the scroll bar reaches the last pixel of the screen', async () => {
    await open('long.md', 'text\n\n'.repeat(120))
    const shell = one('.mdr-shell')
    shell.classList.add('mdr-maximized')
    try {
      const at = (x: number, y: number) => document.elementFromPoint(x, y)
      expect(at(window.innerWidth - 1, 300)).toBe(one('.mdr-scroll'))
      expect(box(one('.mdr-scroll')).bottom).toBeCloseTo(window.innerHeight, 0)
    } finally {
      shell.classList.remove('mdr-maximized')
    }
  })

  test('the find bar leaves the banner buttons free and hides the text under it', async () => {
    await open('find.md', 'word\n\n'.repeat(60))
    const host = one('#editor-host')
    const slot = one('.mdr-editor-slot:not([hidden])')
    ui.set({ findOpen: true })
    await makeDirty()
    app.files.mutate('D:\\test\\find.md', 'changed\n')
    app.files.emit('D:\\test\\find.md', 'modified')
    await waitFor(() => all('.mdr-banner-btn').length === 2)
    await settled()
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

  test('the find bar lies above the first line and beside the sidebar, however narrow the window', async () => {
    await open('heading.md', `# ${'A long heading '.repeat(12)}\n\ntext\n`)
    try {
      for (const width of [1000, 900, 640]) {
        await page.viewport(width, 500)
        ui.set({ findOpen: true })
        await waitFor(() => one('.mdr-findbar') !== null)
        await settled()
        const bar = box(one('.mdr-findbar'))
        expect(bar.bottom, `${width}`).toBeLessThanOrEqual(box(one(`${PM} h1`)).top)
        expect(bar.left, `${width}`).toBeGreaterThan(box(one('.mdr-sidebar')).right)
      }
    } finally {
      ui.set({ findOpen: false })
    }
  })

  test('a long name is shortened and keeps clear of the window buttons', async () => {
    await open('project-weekly-planning-and-retrospective-notes-for-the-whole-team-2026-12.md', 'one\n')
    await makeDirty()
    for (const width of [1000, 640]) {
      await page.viewport(width, 600)
      await sleep(100)
      await settled()
      const name = one('.mdr-doc-title .name')
      const dot = box(one('.mdr-doc-title .mdr-dirty-dot'))
      expect(dot.width).toBe(6)
      expect(dot.left).toBeGreaterThan(box(name).right)
      expect(dot.right).toBeLessThanOrEqual(box(one('.mdr-cap')).left)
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
