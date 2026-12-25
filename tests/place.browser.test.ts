import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { mouseAt, pressAt } from './mouse'
import { DEFAULT_SETTINGS, initThemes, setSettings } from '../src/state/themes'
import { toggleSidebar, ui } from '../src/state/ui'

// Where the user is in a document: the text at the top of the view, the caret
// and the keyboard, while other programs rewrite the file.

type App = Awaited<ReturnType<typeof mountApp>>
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const scroller = () => document.querySelector<HTMLElement>('.mdr-scroll')!
const F = '```'

const section = (i: number) =>
  [
    `## Heading ${i}`,
    `Paragraph ${i} ${'some words to fill the lines '.repeat(3 + (i % 4) * 5)}`.trim(),
    `- item ${i} one\n- item ${i} two\n- item ${i} three`,
    `${F}js\nconst a${i} = 1\nlet b${i}\n${F}`,
  ].join('\n\n') + '\n'
const text = (sections: number) => Array.from({ length: sections }, (_, i) => section(i)).join('\n')
/** below and above the length from which a document is loaded in two stages */
const SIZES = { short: 30, long: 90 }

/** what an AI tool does to a file: changes here and there, above and below */
const rewritten = (md: string, round = '') =>
  `# New title${round}\n\nA new paragraph at the start.\n\n` +
  md
    .replace('- item 2 two', `- item 2 two\n- a new item${round}\n- and another one`)
    .replace('let b3\n', `let b3\nlet c${round}\nlet d\n`)
    .replace('## Heading 5\n', '') +
  `\nThe end${round}.\n`

async function open(m: App, path: string, md: string): Promise<string> {
  m.files.put(path, md)
  const r = await m.store.open(path)
  if (!('id' in r)) throw new Error(JSON.stringify(r))
  await m.store.ready(r.id)
  await sleep(200)
  return r.id
}

/** another program writes the file; resolves once that version is loaded */
async function rewrite(m: App, id: string, md: string) {
  const doc = m.store.get(id)!
  m.files.put(doc.path!, md)
  m.files.fireChanged(doc.path!, 'modified')
  await expect.poll(() => m.store.get(id)!.loadVersion).toBeGreaterThan(doc.loadVersion)
}

const settled = async (m: App, id: string) => {
  await m.store.ready(id)
  await sleep(350)
}

/** the first piece of text in view, and how far below the edge it begins */
function atTop() {
  const edge = scroller().getBoundingClientRect().top
  const all = document.querySelectorAll('.mdr-editor-slot:not([hidden]) .ProseMirror :is(h1, h2, p, .milkdown-code-block)')
  const el = [...all].find((e) => e.getBoundingClientRect().bottom > edge + 1)!
  const words = el.matches('.milkdown-code-block') ? el.querySelector('.cm-content, code')! : el
  return { text: words.textContent!.trim().slice(0, 30), y: el.getBoundingClientRect().top - edge }
}
function expectAtTop(seen: { text: string; y: number }, what = '') {
  const now = atTop()
  expect(now.text, what).toBe(seen.text)
  expect(Math.abs(now.y - seen.y), `${what} ${now.y} instead of ${seen.y}`).toBeLessThanOrEqual(2)
}
async function scrollTo(share: number) {
  scroller().scrollTop = scroller().scrollHeight * share
  await sleep(250)
  // into a block: in the gap between two, a pixel decides which of them is at the top
  scroller().scrollTop += Math.max(0, atTop().y) + 5
  await sleep(50)
  return atTop()
}

/** without the rest of the text, which would fill the whole report */
const changedLines = (a: string, b: string) => {
  const [x, y] = [a.split('\n'), b.split('\n')]
  return x.length === y.length ? y.filter((line, i) => line !== x[i]) : [`${y.length} lines instead of ${x.length}`]
}

const paragraph = (m: App, start: string) =>
  [...m.editor.view().dom.querySelectorAll('p')].find((p) => p.textContent!.startsWith(start))!

beforeEach(async () => {
  await page.viewport(1000, 720)
  document.body.innerHTML = ''
  ui.set({ findOpen: false, quickOpen: false, message: '', headings: [], sidebarView: 'files' })
})

for (const [size, n] of Object.entries(SIZES)) {
  describe(`a ${size} document rewritten by another program`, () => {
    test.for(['in front', 'behind a formatted document', 'behind a document shown as source'])(
      '%s: the same text stays at the top',
      async (where) => {
        const m = await mountApp()
        const source = await open(m, 'D:\\t\\source.md', 'text [x]\n\n[x]: /u "t"\n')
        expect(m.store.get(source)!.mode).toBe('source')
        const other = await open(m, 'D:\\t\\other.md', 'other\n')
        const id = await open(m, 'D:\\t\\a.md', text(n))
        for (const share of [0.7, 0.4]) {
          const seen = await scrollTo(share)
          const away = where.includes('source') ? source : where.includes('formatted') ? other : null
          if (away) m.store.activate(away)
          await sleep(100)
          await rewrite(m, id, rewritten(text(n), ` ${share}`))
          if (away) m.store.activate(id)
          await settled(m, id)
          expect(m.editor.getMarkdown().trimEnd().endsWith(`The end ${share}.`)).toBe(true)
          expectAtTop(seen, `${share}`)
        }
      },
    )

    test('several times in a row, and emptied before it is filled again', async () => {
      const m = await mountApp()
      const id = await open(m, 'D:\\t\\a.md', text(n))
      const seen = await scrollTo(0.6)
      for (const round of ['1', '2', '3']) {
        m.files.put('D:\\t\\a.md', rewritten(text(n), round))
        m.files.fireChanged('D:\\t\\a.md', 'modified')
        await sleep(15)
      }
      await expect.poll(() => m.store.get(id)!.mode).toBe('rich')
      await settled(m, id)
      expect(m.editor.getMarkdown().trimEnd().endsWith('The end3.')).toBe(true)
      expectAtTop(seen, 'in a row')

      for (const pause of [0, 400]) {
        await rewrite(m, id, '')
        await sleep(pause)
        await rewrite(m, id, rewritten(text(n), `${pause}`))
        await settled(m, id)
        expectAtTop(seen, `emptied, ${pause}`)
      }
    })

    test('typing goes on where the caret was, in text and in code', async () => {
      const m = await mountApp()
      const id = await open(m, 'D:\\t\\a.md', text(n))
      await scrollTo(0.5)
      const at = Number(atTop().text.match(/\d+/)![0]) + 1
      const code = () =>
        [...m.editor.view().dom.querySelectorAll('.cm-content')].find((c) => c.textContent!.includes(`const a${at} `))
      for (const [place, el, typed, more] of [
        ['text', () => paragraph(m, `item ${at} two`), 'AA', 'BB'],
        ['code', code, 'CC', 'DD'],
      ] as const) {
        // a block of code is built when it comes near the window
        const heading = [...m.editor.view().dom.querySelectorAll('h2')].find((h) => h.textContent === `Heading ${at}`)!
        heading.scrollIntoView()
        await expect.poll(el).toBeTruthy()
        await userEvent.click(el()!)
        await userEvent.keyboard(`{End}${typed}`)
        await m.store.save(id)
        const seen = atTop()
        const mine = m.editor.getMarkdown()
        // the second change comes while the first is still being loaded
        await rewrite(m, id, `one\n\n${mine}`)
        await sleep(20)
        await rewrite(m, id, `one\n\ntwo\n\n${mine}\nend\n`)
        await settled(m, id)
        expectAtTop(seen, place)
        await userEvent.keyboard(more)
        const expected = `one\n\ntwo\n\n${mine.replace(typed, typed + more)}\nend\n`
        expect(changedLines(expected, m.editor.getMarkdown()), place).toEqual([])
        await m.store.save(id)
      }
    })
  })
}

describe('after another program has rewritten the file', () => {
  test('a selection stays, and letters do not land in a foreign paragraph', async () => {
    const m = await mountApp()
    const id = await open(m, 'D:\\t\\a.md', 'one\n\ntwo words\n\nthree\n')
    await userEvent.click(paragraph(m, 'two'))
    await userEvent.keyboard('{Home}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}')
    await rewrite(m, id, 'zero\n\none\n\ntwo words\n\nthree\n')
    await settled(m, id)
    expect(getSelection()!.toString()).toBe('two')
    await userEvent.keyboard('2')
    expect(m.editor.getMarkdown()).toBe('zero\n\none\n\n2 words\n\nthree\n')
    await m.store.save(id)

    await rewrite(m, id, 'zero\n\none\n\nthree\n')
    await settled(m, id)
    await userEvent.keyboard('X')
    expect(m.editor.getMarkdown()).toBe('zero\n\none\n\nthree\n')
    expect(m.store.get(id)!.dirty).toBe(false)
  })

  test('a document that was only opened keeps the keyboard at its start', async () => {
    const m = await mountApp()
    const id = await open(m, 'D:\\t\\a.md', 'one\n\ntwo\n')
    m.editor.view().focus()
    await rewrite(m, id, 'changed\n\ntwo\n')
    await settled(m, id)
    await userEvent.keyboard('X')
    expect(m.editor.getMarkdown()).toBe('Xchanged\n\ntwo\n')
  })

  test('what the user has done meanwhile wins', async () => {
    const m = await mountApp()
    const id = await open(m, 'D:\\t\\a.md', text(SIZES.long))
    await scrollTo(0.5)
    // scrolling, while the page is still settling
    await rewrite(m, id, rewritten(text(SIZES.long)))
    await m.store.ready(id)
    const before = scroller().scrollTop
    await userEvent.wheel(scroller(), { delta: { y: 700 } })
    await sleep(400)
    expect(Math.abs(scroller().scrollTop - before - 700)).toBeLessThan(150)

    // dragging the scroll bar, which sends no further events until it is let go
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    const near = Number(atTop().text.match(/\d+/)![0]) + 1
    const y = () => paragraph(m, `item ${near} two`).getBoundingClientRect().top
    const from = y()
    const { loadVersion } = m.store.get(id)!
    m.files.put('D:\\t\\a.md', text(SIZES.long))
    m.files.fireChanged('D:\\t\\a.md', 'modified')
    let pulls = 0
    while (m.store.get(id)!.loadVersion === loadVersion || m.store.get(id)!.mode === 'pending') {
      scroller().scrollTop += 10
      pulls++
      await new Promise((r) => requestAnimationFrame(r))
    }
    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    expect(pulls).toBeGreaterThan(8)
    expect(Math.abs(from - y() - pulls * 10)).toBeLessThan(15)

    // the keyboard in another field
    const at = Number(atTop().text.match(/\d+/)![0]) + 1
    await userEvent.click(paragraph(m, `item ${at} two`))
    ui.set({ findOpen: true })
    await expect.poll(() => document.activeElement?.className).toBe('mdr-find-input')
    await rewrite(m, id, rewritten(text(SIZES.long), '2'))
    await settled(m, id)
    expect(document.activeElement!.className).toBe('mdr-find-input')
    ui.set({ findOpen: false })

    // a click into another paragraph while the text is locked
    await userEvent.click(paragraph(m, `item ${at} two`))
    const lock = m.store.ready
    await rewrite(m, id, rewritten(text(SIZES.long)))
    expect(m.store.get(id)!.mode).toBe('pending')
    await userEvent.click(paragraph(m, `item ${at} three`))
    await lock(id)
    await settled(m, id)
    await userEvent.keyboard('{End}!')
    expect(m.editor.getMarkdown().includes(`item ${at} three!`)).toBe(true)
  })
})

test('switching between a document with front matter and one without moves neither', async () => {
  const m = await mountApp()
  const plain = await open(m, 'D:\\t\\plain.md', text(40))
  const front = await open(m, 'D:\\t\\front.md', `---\nname: x\na: 1\nb: 2\n---\n\n${text(41)}`)
  scroller().scrollTop = 3000
  await sleep(250)
  const inFront = atTop()
  m.store.activate(plain)
  await sleep(100)
  scroller().scrollTop = 2500
  await sleep(250)
  const inPlain = atTop()
  for (let i = 0; i < 3; i++) {
    m.store.activate(front)
    await sleep(150)
    expectAtTop(inFront, `front matter, round ${i}`)
    m.store.activate(plain)
    await sleep(150)
    expectAtTop(inPlain, `plain, round ${i}`)
  }
})

test('the front matter box keeps the caret and the keyboard, and shows the text of its document', async () => {
  const m = await mountApp()
  const id = await open(m, 'D:\\p\\a.md', '---\nname: x\nkey: y\n---\n\nbody\n')
  const box = () => document.querySelector<HTMLTextAreaElement>('.mdr-fm-text')!
  await userEvent.click(box())
  box().setSelectionRange(7, 7)
  await userEvent.keyboard('A')
  await m.store.save(id)
  await rewrite(m, id, m.files.text('D:\\p\\a.md').replace('key: y', 'key: y\nother: z'))
  await m.store.ready(id)
  await sleep(50)
  await userEvent.keyboard('B')
  expect(m.store.frontMatterText(id)).toBe('name: xAB\nkey: y\nother: z')
  await open(m, 'D:\\p\\b.md', '---\nname: b\n---\n\ntext\n')
  expect(box().value).toBe('name: b')
  m.store.activate(id)
  await sleep(50)
  expect(box().value).toContain('other: z')
})

describe('when the lines break anew', () => {
  test('the text at the top stays: larger letters, another theme, a narrower window', async () => {
    const m = await mountApp()
    await initThemes({ sessionKey: 'place' })
    await setSettings({ ...DEFAULT_SETTINGS, appearance: 'light' })
    await open(m, 'D:\\t\\a.md', text(SIZES.long))
    const change: Record<string, () => unknown> = {
      'letters of 19px': () => setSettings({ fontSize: 19 }),
      'the letters of the theme': () => setSettings({ fontSize: null }),
      'a theme with other fonts': () => setSettings({ lightTheme: 'builtin:paper' }),
      'the first theme': () => setSettings({ lightTheme: DEFAULT_SETTINGS.lightTheme }),
      'a narrow window': () => page.viewport(700, 720),
      'a wide window': () => page.viewport(1000, 720),
    }
    try {
      for (const [what, act] of Object.entries(change)) {
        // something in the scroller has moved: the browser lets the next change pass
        toggleSidebar()
        await sleep(420)
        toggleSidebar()
        await sleep(420)
        const seen = await scrollTo(0.5)
        await act()
        await sleep(250)
        const now = atTop()
        expect(now.text, what).toBe(seen.text)
        expect(Math.abs(now.y - seen.y), what).toBeLessThan(45)
      }
    } finally {
      await setSettings(DEFAULT_SETTINGS)
    }
  })
})

test('the line that is being written stays out of the faded edges', async () => {
  const m = await mountApp()
  await open(m, 'D:\\t\\a.md', `${text(20)}\n${F}js\n${'let x = 1\n'.repeat(70)}${F}\n\nthe end\n`)
  const fade = document.querySelector('.mdr-edge')!.getBoundingClientRect().height
  expect(fade).toBe(28)
  const line = () => {
    const code = document.activeElement!.closest('.cm-editor')
    if (code) return code.querySelector('.cm-activeLine')!.getBoundingClientRect()
    const view = m.editor.view()
    return view.coordsAtPos(view.state.selection.head)
  }
  const clear = async (what: string) => {
    await sleep(120)
    const { top, bottom } = line()
    const box = scroller().getBoundingClientRect()
    // the letters: a line is a little higher than they are
    expect(box.bottom - bottom, `${what}, below`).toBeGreaterThanOrEqual(fade - 4)
    if (scroller().scrollTop > fade) expect(top - box.top, `${what}, above`).toBeGreaterThanOrEqual(fade - 4)
  }
  await userEvent.click(paragraph(m, 'Paragraph 0'))
  for (let i = 0; i < 45; i++) await userEvent.keyboard('{ArrowDown}')
  expect(scroller().scrollTop).toBeGreaterThan(200)
  await clear('arrow down')
  for (let i = 0; i < 30; i++) await userEvent.keyboard('{ArrowUp}')
  await clear('arrow up')
  for (let i = 0; i < 25; i++) await userEvent.keyboard('new{Enter}')
  await clear('typing')
  const code = [...m.editor.view().dom.querySelectorAll<HTMLElement>('.milkdown-code-block')].at(-1)!
  code.scrollIntoView()
  await sleep(300)
  await userEvent.click(code.querySelector('.cm-line')!)
  for (let i = 0; i < 40; i++) await userEvent.keyboard('{ArrowDown}')
  await clear('arrow down in code')
})

describe('the mouse in the first and in the last lines', () => {
  /** scrolls so that the line of `el` ends `room` px above the lower edge, or begins as far below the upper one */
  const bring = async (el: Element, edge: 'lower' | 'upper', room: number) => {
    // blocks get their real height only when they come near the window
    for (let i = 0; i < 3; i++) {
      const line = el.getBoundingClientRect()
      const box = scroller().getBoundingClientRect()
      scroller().scrollTop += edge === 'lower' ? line.bottom - box.bottom + room : line.top - box.top - room
      await sleep(80)
    }
    return scroller().scrollTop
  }
  const wordAt = (p: Element, word: string) => {
    const range = document.createRange()
    const node = p.firstChild!
    const at = node.textContent!.indexOf(word)
    range.setStart(node, at)
    range.setEnd(node, at + word.length)
    const r = range.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as const
  }

  test.each(['lower', 'upper'] as const)('at the %s edge it selects what it is on, and the text stays', async (edge) => {
    const m = await mountApp()
    await open(m, 'D:\\t\\a.md', Array.from({ length: 90 }, (_, i) => `alpha${i} beta${i} gamma${i} delta${i}`).join('\n\n') + '\n')
    const selected = () => String(getSelection())
    const p = paragraph(m, 'alpha40 ')
    const top = await bring(p, edge, 6)
    // twice: a word
    const [x, y] = wordAt(p, 'beta40')
    await pressAt(x, y)
    await mouseAt('mousePressed', x, y, { clickCount: 2 })
    await mouseAt('mouseReleased', x, y, { clickCount: 2 })
    await sleep(60)
    expect(selected()).toBe('beta40')
    expect(scroller().scrollTop).toBe(top)
    // along the line; not at once, or it would be the third click on the word, and
    // not on the word, which would be dragged
    await sleep(600)
    await pressAt(...wordAt(p, 'alpha40'))
    await sleep(600)
    await mouseAt('mousePressed', x, y)
    for (const dx of [20, 50, 80]) await mouseAt('mouseMoved', x + dx, y, { buttons: 1, button: 'left' })
    await sleep(300)
    await mouseAt('mouseReleased', x + 80, y)
    expect(selected()).not.toContain('\n')
    expect(selected().length).toBeGreaterThan(3)
    expect(scroller().scrollTop).toBe(top)
    // what is written there comes out of the fade
    await sleep(600)
    await pressAt(...wordAt(p, 'alpha40'))
    expect(scroller().scrollTop).toBe(top)
    await userEvent.keyboard('x')
    await sleep(100)
    expect(Math.abs(scroller().scrollTop - top)).toBeGreaterThan(10)
  })

  test('in code as well', async () => {
    const m = await mountApp()
    await open(m, 'D:\\t\\a.md', `one\n\n${F}js\n${Array.from({ length: 80 }, (_, i) => `const name${i} = 'value ${i}'`).join('\n')}\n${F}\n`)
    await expect.poll(() => m.editor.view().dom.querySelectorAll('.cm-line').length).toBeGreaterThan(20)
    scroller().scrollTop = 300
    await sleep(200)
    const line = [...m.editor.view().dom.querySelectorAll('.cm-line')].find((l) => l.textContent!.startsWith('const name30 '))!
    const top = await bring(line, 'lower', 4)
    const r = line.getBoundingClientRect()
    const y = r.top + r.height / 2
    await mouseAt('mouseMoved', r.left + 10, y)
    await mouseAt('mousePressed', r.left + 10, y)
    for (const dx of [40, 80, 120]) await mouseAt('mouseMoved', r.left + dx, y, { buttons: 1, button: 'left' })
    await sleep(300)
    await mouseAt('mouseReleased', r.left + 120, y)
    expect(scroller().scrollTop).toBe(top)
    expect(String(getSelection())).not.toContain('\n')
  })

  test.each(['lower', 'upper'] as const)('in a table at the %s edge as well, within a cell and to the next one', async (edge) => {
    const m = await mountApp()
    const rows = Array.from({ length: 90 }, (_, i) => `| alpha${i} one | beta${i} two |`).join('\n')
    await open(m, 'D:\\t\\a.md', `intro words\n\n| Name | Value |\n|---|---|\n${rows}\n\nend\n`)
    const cellOf = (start: string) =>
      [...m.editor.view().dom.querySelectorAll('td')].find((c) => c.textContent!.startsWith(start))!
    for (const room of [0, 6]) {
      for (const to of ['the cell', 'the next cell']) {
        const what = `${room} px, within ${to}`
        // from outside of the cell: Milkdown would answer only the first press in it
        scroller().scrollTop = 0
        await sleep(600)
        const p = paragraph(m, 'intro')
        await pressAt(...wordAt(p, 'words'))
        await sleep(100)
        const cell = cellOf('alpha40 ')
        const top = await bring(cell, edge, room)
        const [x, y] = wordAt(cell.querySelector('p')!, 'alpha40')
        const end = to === 'the cell' ? x + 40 : wordAt(cellOf('beta40 ').querySelector('p')!, 'two')[0]
        await mouseAt('mouseMoved', x, y)
        await mouseAt('mousePressed', x, y)
        await sleep(60)
        for (let i = 1; i <= 8; i++) {
          await mouseAt('mouseMoved', x + ((end - x) * i) / 8, y, { buttons: 1, button: 'left' })
          await sleep(30)
        }
        await mouseAt('mouseReleased', end, y)
        await sleep(150)
        expect(scroller().scrollTop, what).toBe(top)
        const { selection } = m.editor.view().state
        const cells = selection.ranges.map(({ $from }) => $from.node().textContent)
        expect(cells.sort(), what).toEqual(to === 'the cell' ? ['alpha40 one'] : ['alpha40 one', 'beta40 two'])
      }
    }
  })
})

test('a heading chosen in the outline stays at the top when the window gets narrower', async () => {
  const m = await mountApp()
  await open(m, 'D:\\t\\a.md', text(SIZES.short))
  ui.set({ sidebarView: 'outline' })
  await sleep(100)
  for (const name of ['Heading 12', 'Heading 20']) {
    await page.viewport(1000, 720)
    await sleep(200)
    const row = [...document.querySelectorAll<HTMLElement>('.mdr-outline-row')].find((r) => r.textContent === name)!
    await userEvent.click(row)
    await sleep(350)
    const seen = atTop()
    expect(seen.text).toBe(name)
    for (const width of [960, 910, 820, 910, 1000]) {
      await page.viewport(width, 720)
      await sleep(200)
      expectAtTop(seen, `${name} at ${width}`)
    }
  }
})
