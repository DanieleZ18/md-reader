// The mouse in a table: a click puts the caret where it is made, the handles and the + do what
// they say, and the page stays where it is meanwhile.
import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { CellSelection } from '@milkdown/kit/prose/tables'
import { NodeSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { lettersAtOnce, mouseAt } from './mouse'

type App = Awaited<ReturnType<typeof mountApp>>
type Point = readonly [x: number, y: number]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const PM = '.mdr-editor-slot:not([hidden]) .ProseMirror'
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(`${PM} ${sel}`)]
const one = (sel: string) => all(sel)[0]
const box = (el: Element) => el.getBoundingClientRect()
const cells = () => all('.table-wrapper > table :is(td, th)')
const cell = (text: string) => cells().find((c) => c.textContent === text)!
const rows = () => all('.table-wrapper > table tr').map((r) => [...r.children].map((c) => c.textContent).join('|'))
const scroller = () => document.querySelector<HTMLElement>('.mdr-scroll')!
const role = (name: string) => one(`[data-role="${name}-drag-handle"]`)
const openMenus = () => all('.cell-handle .button-group[data-show="true"]').map((g) => g.parentElement!.dataset.role)

/** what is selected, in words */
function selected(m: App): string {
  const { selection } = m.editor.view().state
  if (selection instanceof CellSelection) {
    const texts: string[] = []
    selection.forEachCell((c) => texts.push(c.textContent))
    return `cells ${texts.join(', ')}`
  }
  const { $from, $to } = selection
  if (selection instanceof NodeSelection) return `${selection.node.type.name} "${selection.node.textContent}"`
  if (selection.empty) return `caret in "${$from.parent.textContent}" at ${$from.parentOffset}`
  return `text "${$from.doc.textBetween($from.pos, $to.pos, '|')}"`
}

/** the place in front of a letter, at a share of the height of the cell */
function at(el: Element, letter: number, height = 0.5): Point {
  const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!
  const range = document.createRange()
  range.setStart(node, letter)
  range.setEnd(node, letter + 1)
  return [box(range as unknown as Element).left + 1, box(el).top + box(el).height * height]
}

const widthOf = (el: Element, letter: number) => {
  const range = document.createRange()
  const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!
  range.setStart(node, letter)
  range.setEnd(node, letter + 1)
  return range.getBoundingClientRect().width
}

/** on a letter, at a share of its width */
function onLetter(el: Element, letter: number, share: number): Point {
  const [x, y] = at(el, letter)
  return [x - 1 + share * widthOf(el, letter), y]
}

const middle = (el: Element): Point => [box(el).left + box(el).width / 2, box(el).top + box(el).height / 2]

/** as long as a hand takes, and later than what a double click would be */
async function click([x, y]: Point) {
  await sleep(520)
  await mouseAt('mouseMoved', x, y)
  await mouseAt('mousePressed', x, y)
  await sleep(50)
  await mouseAt('mouseReleased', x, y)
  await sleep(150)
}

async function moveTo([x, y]: Point, from: Point, held = false) {
  for (let i = 1; i <= 8; i++) {
    const place = [from[0] + ((x - from[0]) * i) / 8, from[1] + ((y - from[1]) * i) / 8] as const
    await mouseAt('mouseMoved', ...place, held ? { buttons: 1, button: 'left' } : {})
    await sleep(20)
  }
}

async function drag(from: Point, to: Point) {
  await sleep(520)
  await mouseAt('mouseMoved', ...from)
  await mouseAt('mousePressed', ...from)
  await sleep(50)
  await moveTo(to, from, true)
  await mouseAt('mouseReleased', ...to)
  await sleep(150)
}

/** shows the handles of a cell and goes to one of them */
async function reach(el: Element, name: 'row' | 'col'): Promise<Point> {
  const from = middle(el)
  await mouseAt('mouseMoved', from[0] + 5, from[1])
  await sleep(60)
  await mouseAt('mouseMoved', ...from)
  await expect.poll(() => role(name).dataset.show).toBe('true')
  await sleep(80)
  const to = middle(role(name))
  await moveTo(to, from)
  return to
}

/** goes to the + under a cell for a row, or on its right for a column */
async function reachPlus(el: Element, name: 'row' | 'col'): Promise<Point> {
  const { left, right, top, bottom } = box(el)
  const [line, inside, edge] =
    name === 'row'
      ? (['x-line', [left + 30, bottom - 12], [left + 30, bottom - 2]] as const)
      : (['y-line', [right - 30, top + 15], [right - 2, top + 15]] as const)
  await mouseAt('mouseMoved', ...inside)
  await sleep(60)
  await mouseAt('mouseMoved', ...edge)
  await expect.poll(() => role(line).dataset.show).toBe('true')
  await sleep(80)
  const to = middle(role(line).querySelector('button')!)
  await moveTo(to, edge)
  return to
}

async function open(markdown: string): Promise<App> {
  const m = await mountApp({ markdown })
  await expect.poll(() => m.editor.view().editable && m.store.current()?.mode === 'rich').toBe(true)
  // the page glides to its place
  await sleep(300)
  return m
}

async function undoAll(m: App) {
  for (let i = 0; i < 9 && m.store.current()!.dirty; i++) {
    await userEvent.keyboard('{Control>}z{/Control}')
    await sleep(60)
  }
  expect(m.store.current()!.dirty).toBe(false)
}

beforeEach(() => page.viewport(1000, 600))

describe('a click in a cell', () => {
  const TEXT = 'top\n\n| name | town | year |\n|---|---|---|\n| Anna | Rome south | 1990 |\n| Bert | Oslo | 1991 |\n\nend\n'

  test('puts the caret there, wherever it was before', async () => {
    const m = await open(TEXT)
    const before: Record<string, () => Promise<void>> = {
      'in a paragraph': () => click(at(one('> p'), 1)),
      'in another cell': () => click(at(cell('Bert'), 1)),
      'in the same cell': () => click(at(cell('Rome south'), 1)),
      'and a row was selected': async () => click(await reach(cell('Oslo'), 'row')),
    }
    for (const [what, prepare] of Object.entries(before)) {
      await prepare()
      await click(at(cell('Rome south'), 5))
      expect(selected(m), what).toBe('caret in "Rome south" at 5')
    }
    await userEvent.keyboard('x')
    expect(rows()[1]).toBe('Anna|Rome xsouth|1990')
  })

  test('beside, above and below the text it is the caret of this cell, too', async () => {
    const m = await open(TEXT)
    for (const height of [0.04, 0.2, 0.8, 0.97]) {
      await click(at(one('> p'), 1))
      await click(at(cell('Rome south'), 5, height))
      expect(selected(m), `at ${height} of the height`).toBe('caret in "Rome south" at 5')
    }
    for (const height of [0.5, 0.9]) {
      await click(at(one('> p'), 1))
      await click([box(cell('Rome south')).right - 3, at(cell('Rome south'), 5, height)[1]])
      expect(selected(m), `at the right edge, ${height}`).toBe('caret in "Rome south" at 10')
    }
  })

  test('beside a cell with more lines as well', async () => {
    const m = await open(`top\n\n| a | b |\n|---|---|\n| one two | ${'many words '.repeat(30)}|\n| three | four |\n\nend\n`)
    expect(box(cell('one two')).height).toBeGreaterThan(80)
    for (const height of [0.05, 0.3, 0.7, 0.95]) {
      await click(at(one('> p'), 1))
      await click(at(cell('one two'), 4, height))
      expect(selected(m), `at ${height} of the height`).toBe('caret in "one two" at 4')
    }
  })

  // for the browser nothing changes there: what is selected on the page is in this cell already
  test('in an empty one of the selected cells as well', async () => {
    const m = await open('top\n\n| a | b | c |\n|---|---|---|\n|  | two | three |\n| four | five | six |\n\nend\n')
    const empty = () => cells().find((c) => c.textContent === '')!
    await click(await reach(cell('two'), 'row'))
    expect(selected(m)).toBe('cells , two, three')
    await click(middle(empty()))
    expect(selected(m)).toBe('caret in "" at 0')
    await userEvent.keyboard('new')
    expect(rows()[1]).toBe('new|two|three')
    // and in a row that has just been added
    await click(await reachPlus(cell('four'), 'row'))
    expect(selected(m)).toBe('cells , , ')
    await click(middle(empty()))
    expect(selected(m)).toBe('caret in "" at 0')
  })

  test('selects a picture that it is made on', async () => {
    const m = await open('top\n\n| a | b |\n|---|---|\n| ![pic](https://example.com/a.png) | x |\n\nend\n')
    // ProseMirror puts empty ones of its own beside it
    const picture = () => one('td img:not(.ProseMirror-separator)')
    await expect.poll(() => box(picture()).height).toBeGreaterThan(20)
    await click(middle(picture()))
    expect(selected(m)).toBe('image ""')
  })
})

test('a drag along the text of a cell selects these letters, even if it ends below them', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| Rome south | x |\n| y | z |\n\nend\n')
  for (const [before, prepare] of Object.entries({
    'the caret in the text above': () => click(at(one('> p'), 1)),
    'the caret in the cell': () => click(at(cell('Rome south'), 7)),
    'the row selected': async () => click(await reach(cell('x'), 'row')),
  })) {
    await prepare()
    await drag(at(cell('Rome south'), 0), at(cell('Rome south'), 4, 0.92))
    expect(selected(m), before).toBe('text "Rome"')
  }
})

test('two clicks on a word of a cell select the word, as in a paragraph, and three all of the cell', async () => {
  const m = await open('Rome south\n\n| a | b |\n|---|---|\n| Rome south | 7 |\n| 中文文字 x | **bold** next |\n\nend\n')
  for (const [what, el, letter, share, word] of [
    ['a paragraph', one('> p'), 1, 0.5, 'Rome'],
    ['a cell', cell('Rome south'), 1, 0.5, 'Rome'],
    ['the end of a word', cell('Rome south'), 3, 0.9, 'Rome'],
    ['the end of the cell', cell('Rome south'), 9, 0.9, 'south'],
    ['a single letter', cell('7'), 0, 0.9, '7'],
    ['a Chinese word, on its first half letter', cell('中文文字 x'), 2, 0.2, '文字'],
    ['the word before it, on its last', cell('中文文字 x'), 1, 0.8, '中文'],
    ['the space behind a word', cell('Rome south'), 4, 0.3, 'Rome'],
    ['bold text', cell('bold next'), 1, 0.5, 'bold'],
  ] as const) {
    const [x, y] = onLetter(el, letter, share)
    await click([x, y])
    await mouseAt('mousePressed', x, y, { clickCount: 2 })
    await mouseAt('mouseReleased', x, y, { clickCount: 2 })
    await sleep(100)
    expect(selected(m), what).toBe(`text "${word}"`)
    expect(String(getSelection()), what).toBe(word)
    // or the toolbar for this word would lie over the next one
    await userEvent.keyboard('{ArrowRight}')
  }
  const [x, y] = onLetter(cell('Rome south'), 1, 0.5)
  await click([x, y])
  // without a pause: the second click does not have the last word
  await Promise.all(
    [2, 3].flatMap((clickCount) => [
      mouseAt('mousePressed', x, y, { clickCount }),
      mouseAt('mouseReleased', x, y, { clickCount }),
    ]),
  )
  await sleep(150)
  expect(selected(m)).toBe('text "Rome south"')
})

test('the second click may move a little, and whoever holds it goes on selecting whole words', async () => {
  const m = await open('Rome south east\n\n| a | b |\n|---|---|\n| Rome south east | 7 |\n\nend\n')
  for (const el of [one('> p'), cell('Rome south east')]) {
    const [middle, y] = at(el, 6)
    const [end] = onLetter(el, 3, 0.9)
    for (const [from, to, wanted] of [
      [middle, middle + 1, 'south'],
      [middle, middle - 3, 'south'],
      // there the browser itself would find the space behind it
      [end, end + 1, 'Rome'],
      [middle, at(el, 12)[0], 'south east'],
      [middle, at(el, 1)[0], 'Rome south'],
    ] as const) {
      await click([from, y])
      await mouseAt('mousePressed', from, y, { clickCount: 2 })
      await sleep(40)
      await moveTo([to, y], [from, y], true)
      await mouseAt('mouseReleased', to, y, { clickCount: 2 })
      await sleep(100)
      expect(selected(m), `${el.tagName}, ${wanted}, moved by ${to - from}`).toBe(`text "${wanted}"`)
      await userEvent.keyboard('{ArrowRight}')
    }
  }
})

test('a click of an unsteady hand on the line between two cells is still a click', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| Rome south | two |\n| three | four |\n\nend\n')
  const press = async (from: Point, to: Point, clicks = 1) => {
    // or the toolbar for what was selected would lie over the text above
    await userEvent.keyboard('{ArrowRight}')
    await click(at(one('> p'), 1))
    await sleep(520)
    await mouseAt('mouseMoved', ...from)
    for (let clickCount = 1; clickCount < clicks; clickCount++) {
      await mouseAt('mousePressed', ...from, { clickCount })
      await mouseAt('mouseReleased', ...from, { clickCount })
      await sleep(60)
    }
    await mouseAt('mousePressed', ...from, { clickCount: clicks })
    await sleep(30)
    // at once: when the button comes up ProseMirror does not know yet what this move has selected
    await Promise.all([
      mouseAt('mouseMoved', ...to, { buttons: 1, button: 'left' }),
      mouseAt('mouseReleased', ...to, { clickCount: clicks }),
    ])
    await sleep(150)
  }
  const { bottom, right } = box(cell('Rome south'))
  const [x] = at(cell('Rome south'), 3)
  await press([x, bottom - 1], [x + 1, bottom + 2])
  expect(selected(m)).toBe('caret in "Rome south" at 3')
  // and beside the letters of both
  await press([right - 1, bottom - 20], [right + 3, bottom - 20])
  expect(selected(m)).toBe('caret in "Rome south" at 10')
  await press([x, bottom - 1], [x + 1, bottom + 2], 2)
  expect(selected(m)).toBe('text "Rome"')
  await press([x, bottom - 1], [x + 1, bottom + 2], 3)
  expect(selected(m)).toBe('text "Rome south"')
})

test('a click on the line that shows where the + would add a row is one in the cell', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| Rome south | two |\n| three | four |\n\nend\n')
  const [x] = at(cell('Rome south'), 3)
  const { bottom } = box(cell('Rome south'))
  await click(at(one('> p'), 1))
  await mouseAt('mouseMoved', x, bottom - 14)
  await sleep(60)
  await mouseAt('mouseMoved', x, bottom - 1)
  await expect.poll(() => role('x-line').dataset.show).toBe('true')
  // it is thin, and lies between the two rows
  await expect.poll(() => Math.abs(box(role('x-line')).top - bottom)).toBeLessThan(1)
  await click([x, middle(role('x-line'))[1]])
  expect(selected(m)).toMatch(/^caret in "three"/)
})

test('cells are selected from where the button goes down to where it comes up, beside the letters as well', async () => {
  const m = await open('top\n\n| a | b | c |\n|---|--:|:-:|\n| one | two | six |\n| three | four | ten |\n\nend\n')
  /** at a share of the width of a cell; the text of the second column begins at its right half */
  const on = (text: string, share: number): Point => [box(cell(text)).left + share * box(cell(text)).width, middle(cell(text))[1]]
  for (const [from, to, wanted] of [
    [on('one', 0.02), on('two', 0.1), 'one, two'],
    [on('two', 0.1), on('one', 0.9), 'one, two'],
    [on('two', 0.1), on('four', 0.1), 'two, four'],
    [on('ten', 0.05), on('one', 0.5), 'one, two, six, three, four, ten'],
    // too far: onto the handle of the row, and past the last column
    [on('ten', 0.5), [box(cell('three')).left - 8, middle(cell('three'))[1]], 'three, four, ten'],
    [on('three', 0.05), [box(cell('ten')).right + 25, middle(cell('ten'))[1]], 'three, four, ten'],
  ] as const) {
    await click(at(one('> p'), 1))
    await drag(from, to)
    expect(selected(m)).toBe(`cells ${wanted}`)
  }
  // from the caret to a click with Shift, and from the first of the selected cells
  await click(at(cell('one'), 1))
  for (const [text, wanted] of [['four', 'one, two, three, four'], ['two', 'one, two']]) {
    await sleep(520)
    for (const type of ['mousePressed', 'mouseReleased'] as const) await mouseAt(type, ...on(text, 0.1), { modifiers: 8 })
    await sleep(150)
    expect(selected(m)).toBe(`cells ${wanted}`)
  }
  await userEvent.keyboard('{Delete}')
  expect(rows()).toEqual(['a|b|c', '||six', 'three|four|ten'])
})

test('the handles go on following the pointer when a cell has been emptied letter by letter', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| one | two |\n| 12 | four |\n\nend\n')
  for (const [letter, key] of [[1, '{End}{Backspace}{Backspace}'], [1, '{Home}{Delete}{Delete}']] as const) {
    await click(at(cell('12'), letter))
    await userEvent.keyboard(key)
    expect(rows()[2]).toBe('|four')
    for (const [text, row] of [['two', 'one, two'], ['four', ', four']]) {
      await click(await reach(cell(text), 'row'))
      expect(selected(m), `${key}, the row of ${text}`).toBe(`cells ${row}`)
    }
    await undoAll(m)
  }
})

test('after a press on a handle or a + the keys go to the table, even if a code block had them before', async () => {
  const m = await open('```js\nlet a = 1\n```\n\n| a | b |\n|---|---|\n| one | two |\n| three | four |\n\nend\n')
  await expect.poll(() => one('.cm-line')).toBeTruthy()
  for (const [place, wanted] of [
    [() => reach(cell('one'), 'row'), ['a|b', 'new|', 'three|four']],
    [() => reach(cell('one'), 'col'), ['new|b', '|two', '|four']],
    [() => reachPlus(cell('one'), 'row'), ['a|b', 'one|two', 'new|', 'three|four']],
    [() => reachPlus(cell('a'), 'col'), ['a|new|b', 'one||two', 'three||four']],
  ] as const) {
    await click(at(one('.cm-line'), 1))
    expect(document.activeElement!.closest('.cm-editor')).not.toBeNull()
    await click(await place())
    await userEvent.keyboard('new')
    expect([one('.cm-content').textContent, ...rows()]).toEqual(['let a = 1', ...wanted])
    await undoAll(m)
  }
})

// The menu goes with the first of them, and with it the reason to draw the table at any time.
test('letters that follow one another at once all go into the cell when the menu of its row is open', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| one | two |\n| three | four |\n\nend\n')
  for (const [name, wanted] of [['row', ['a|b', 'new|', 'three|four']], ['col', ['new|b', '|two', '|four']]] as const) {
    await click(at(one('> p'), 1))
    await click(await reach(cell('one'), name))
    expect(openMenus()).toEqual([`${name}-drag-handle`])
    await lettersAtOnce('new')
    await sleep(100)
    expect([...rows(), all('> p').at(-1)!.textContent]).toEqual([...wanted, 'end'])
    await undoAll(m)
  }
})

test('a click in the first cell of a document that begins with a table does not leave it for where the caret was', async () => {
  const m = await open(`| a | b |\n|---|---|\n| one | two |\n\n${'words\n\n'.repeat(40)}\`\`\`js\nlet a = 1\n\`\`\`\n\nend\n`)
  for (const [keyboard, take] of Object.entries({
    'on a button': async () => {
      await click(at(all('> p').at(-1)!, 1))
      document.querySelector('button')!.focus()
    },
    'in a code block': async () => {
      await expect.poll(() => one('.cm-line')).toBeTruthy()
      await click(at(one('.cm-line'), 1))
      expect(document.activeElement!.closest('.cm-editor')).not.toBeNull()
    },
  })) {
    scroller().scrollTop = scroller().scrollHeight
    await sleep(200)
    await take()
    scroller().scrollTop = 0
    await sleep(200)
    await click(at(cell('a'), 0))
    await userEvent.keyboard('Q')
    expect([rows()[0], scroller().scrollTop], keyboard).toEqual(['Qa|b', 0])
    await undoAll(m)
  }
})

test('the box with the address of a link does not lie over the + and the handle beside it', async () => {
  await open('top\n\n| site | n |\n|---|---|\n| [one](https://example.com/1) | 1 |\n| [two](https://example.com/2) | 2 |\n\nend\n')
  const address = () => document.querySelector('.milkdown-link-preview[data-show="true"]')
  await click(at(cell('1'), 0))
  // on the link itself it comes
  await mouseAt('mouseMoved', ...at(cell('one'), 1))
  await expect.poll(address).not.toBeNull()
  await mouseAt('mouseMoved', ...middle(cell('2')))
  await expect.poll(address).toBeNull()

  await reach(cell('two'), 'row')
  await sleep(300)
  expect(address()).toBeNull()
  const plus = await reachPlus(cell('one'), 'row')
  await sleep(300)
  expect(address()).toBeNull()
  // nor while it is held, by a hand that is not quite steady
  await sleep(520)
  await mouseAt('mousePressed', ...plus)
  await mouseAt('mouseMoved', plus[0] + 1, plus[1], { buttons: 1, button: 'left' })
  await sleep(300)
  expect(address()).toBeNull()
  await mouseAt('mouseReleased', plus[0] + 1, plus[1])
  await sleep(150)
  expect(rows()).toEqual(['site|n', 'one|1', '|', 'two|2'])
  // nor after a press beside the table whose end was not reported, as when selected text is dragged
  window.addEventListener('mouseup', (e) => e.stopImmediatePropagation(), { capture: true, once: true })
  await click([box(one('.table-wrapper > table')).right + 20, middle(cell('2'))[1]])
  await reach(cell('two'), 'row')
  await sleep(300)
  expect(address()).toBeNull()
})

test('the handle of the last row or column goes with it, that of another one is there for the next', async () => {
  const m = await open('top\n\n| a | b | c | d |\n|---|---|---|---|\n| one | two | six | ten |\n| 1 | 2 | 3 | 4 |\n\nend\n')
  const remove = async (text: string, name: 'row' | 'col') => {
    const handle = await reach(cell(text), name)
    await click(handle)
    const bin = middle([...role(name).querySelectorAll('button')].at(-1)!)
    await moveTo(bin, handle)
    await click(bin)
    // straight back, not over a cell
    await moveTo(handle, bin)
    await click(handle)
  }
  await remove('2', 'row')
  expect(rows()).toEqual(['a|b|c|d', 'one|two|six|ten'])
  // what is there now is the text below the table
  expect(selected(m)).toBe('caret in "end" at 0')
  await remove('d', 'col')
  expect(rows()).toEqual(['a|b|c', 'one|two|six'])
  expect(openMenus()).toEqual([])
  await remove('a', 'col')
  expect(rows()).toEqual(['b|c', 'two|six'])
  expect(openMenus()).toEqual(['col-drag-handle'])
  expect(selected(m)).toBe('cells b, two')
})

// both events of a tap come in the same moment
test('a touchpad taps on a cell, a handle, a menu and a + as a mouse clicks on them', async () => {
  const m = await open('top\n\n| a | b |\n|---|---|\n| one | two |\n| three | four |\n| five | six |\n\nend\n')
  const tap = async ([x, y]: Point) => {
    await sleep(520)
    await mouseAt('mouseMoved', x, y)
    await sleep(60)
    await Promise.all([mouseAt('mousePressed', x, y), mouseAt('mouseReleased', x, y)])
    await sleep(150)
  }
  await tap(at(one('> p'), 1))
  await tap(at(cell('three'), 2))
  expect(selected(m)).toBe('caret in "three" at 2')
  for (const [name, text, wanted, left] of [
    ['row', 'four', 'cells three, four', ['a|b', 'one|two', 'five|six']],
    ['col', 'one', 'cells a, one, five', ['b', 'two', 'six']],
  ] as const) {
    await tap(await reach(cell(text), name))
    expect(selected(m)).toBe(wanted)
    expect(openMenus()).toEqual([`${name}-drag-handle`])
    await tap(middle([...role(name).querySelectorAll('button')].at(-1)!))
    expect(rows()).toEqual(left)
    expect(selected(m)).toMatch(/^caret in/)
    expect(openMenus()).toEqual([])
  }
  await tap(await reachPlus(cell('two'), 'row'))
  expect(rows()).toEqual(['b', 'two', '', 'six'])
})

test('the page stays when something is selected, whatever the document begins with', async () => {
  for (const first of ['## Head\n\n', '> quote\n\n', '***\n\n', '']) {
    const m = await open(`${first}| a | b |\n|---|---|\n| one | two |\n\nend\n`)
    await click(at(cell('one'), 1))
    const { top } = box(cell('one'))
    await click(await reach(cell('two'), 'row'))
    expect([selected(m), box(cell('one')).top], first).toEqual(['cells one, two', top])
  }
})

test('a click beside a table is one in its nearest cell with the borders and gaps of a theme as well', async () => {
  const theme = document.createElement('style')
  theme.textContent = '.milkdown .editor.ProseMirror table { border: 3px solid; border-collapse: separate; border-spacing: 6px }'
  document.head.append(theme)
  try {
    const m = await open('top\n\n| a | b |\n|---|---|\n| one | two |\n| three | four |\n\nend\n')
    const { left, right } = box(one('.table-wrapper > table'))
    const y = middle(cell('one'))[1]
    for (const [what, place, wanted] of [
      ['on the left', [left - 25, y], 'caret in "one" at 0'],
      ['on the right', [right + 25, y], 'caret in "two" at 3'],
      ['between two rows', [right + 25, box(cell('one')).bottom + 3], 'caret in "four" at 4'],
    ] as const) {
      await click(at(one('> p'), 1))
      await click(place)
      expect(selected(m), what).toBe(wanted)
    }
  } finally {
    theme.remove()
  }
})

describe('in a table that is longer than the window', () => {
  const LONG = `top\n\n| a | b | c |\n|---|---|---|\n${Array.from({ length: 200 }, (_, i) => `| left${i} | mid${i} | right${i} |\n`).join('')}\nend\n`

  /**
   * Scrolls there and returns what tells whether all of it has stayed: the place of the page,
   * and the table itself. One that is built anew has no height yet when the page is laid out,
   * and then the page is at its top.
   */
  async function inTheMiddle(text: string) {
    cell(text).scrollIntoView({ block: 'center' })
    await sleep(200)
    const [top, table] = [scroller().scrollTop, one('.milkdown-table-block')]
    expect(top).toBeGreaterThan(300)
    return (what?: string) => {
      expect(scroller().scrollTop, what).toBe(top)
      expect(one('.milkdown-table-block') === table, `${what ?? ''} the same table`).toBe(true)
    }
  }

  test('the handle of a row selects it and opens its menu, and the page stays', async () => {
    const m = await open(LONG)
    const expectStill = await inTheMiddle('mid30')
    await click(await reach(cell('mid30'), 'row'))
    expect(selected(m)).toBe('cells left30, mid30, right30')
    expectStill('after the press')
    const button = role('row').querySelector('.button-group button')!
    expect(button.contains(document.elementFromPoint(...middle(button)))).toBe(true)
    await click(middle(button))
    expect(rows().slice(30, 33)).toEqual(['left29|mid29|right29', 'left31|mid31|right31', 'left32|mid32|right32'])
    expectStill('after the row was deleted')
  })

  // Crepe has not drawn its caret yet, and that is an element in front of the first block
  test('the page stays when a row is the first thing that is selected at all', async () => {
    getSelection()!.removeAllRanges()
    const m = await open(LONG)
    const expectStill = await inTheMiddle('mid30')
    await click(await reach(cell('mid30'), 'row'))
    expectStill('after the press')
    await userEvent.keyboard('{ArrowDown}')
    await sleep(100)
    expect(selected(m)).toMatch(/^caret/)
    expectStill('with the caret back')
  })

  // the handles are slim, and whoever misses one does not want to be somewhere else
  test('a click beside the table is one in the nearest cell of the row, and the page stays', async () => {
    const m = await open(LONG)
    const table = one('.table-wrapper > table')
    for (const [what, dx, dy, wanted] of [
      ['between two handles', -6, 19, 'caret in "left30" at 0'],
      ['left of the handles', -20, 0, 'caret in "left30" at 0'],
      ['on the right', 12, 0, 'caret in "right30" at 7'],
    ] as const) {
      scroller().scrollTop = 0
      await sleep(100)
      await click(at(one('> p'), 1))
      const expectStill = await inTheMiddle('left30')
      const x = dx < 0 ? box(table).left + dx : box(table).right + dx
      await click([x, middle(cell('left30'))[1] + dy])
      expect(selected(m), what).toBe(wanted)
      expectStill(what)
    }
    const expectStill = await inTheMiddle('left30')
    await drag([box(table).left - 20, middle(cell('left30'))[1]], at(cell('right31'), 2))
    expect(selected(m)).toBe('cells left30, mid30, right30, left31, mid31, right31')
    expectStill()
  })

  test('a drag selects the cells it goes over, and the page stays', async () => {
    const m = await open(LONG)
    for (const before of ['the caret in the text above', 'the caret in the cell']) {
      const inCell = before.endsWith('cell')
      if (inCell) await inTheMiddle('left30')
      else scroller().scrollTop = 0
      await sleep(100)
      await click(inCell ? at(cell('left30'), 1) : at(one('> p'), 1))
      const expectStill = await inTheMiddle('left30')
      await drag(at(cell('left30'), 2), at(cell('mid31'), 2))
      expect(selected(m), before).toBe('cells left30, mid30, left31, mid31')
      expectStill(before)
    }
  })

  test('the + adds a row where it is, the page stays, and what is typed goes into the row', async () => {
    const m = await open(LONG)
    const expectStill = await inTheMiddle('left30')
    await click(await reachPlus(cell('left30'), 'row'))
    expect(rows().slice(31, 34)).toEqual(['left30|mid30|right30', '||', 'left31|mid31|right31'])
    expect(selected(m)).toBe('cells , , ')
    expectStill()
    await userEvent.keyboard('new')
    expect(rows()[32]).toBe('new||')
  })

  test('the line of the + is gone once the column is there', async () => {
    const m = await open(LONG)
    const plus = await reachPlus(cells()[0], 'col')
    await click(plus)
    expect(rows().slice(0, 2)).toEqual(['a||b|c', 'left0||mid0|right0'])
    await sleep(300)
    expect(role('y-line').contains(document.elementFromPoint(...plus))).toBe(false)
    expect(getComputedStyle(role('y-line')).opacity).toBe('0')
    await userEvent.keyboard('new')
    expect(rows()[0]).toBe('a|new|b|c')
    expect(selected(m)).toBe('caret in "new" at 3')
  })

  test('no menu stays open that belongs to an earlier selection', async () => {
    const m = await open(LONG)
    const rowHandle = await reach(cell('left0'), 'row')
    await click(rowHandle)
    expect(openMenus()).toEqual(['row-drag-handle'])
    // to the handle of the column without coming over a cell
    const corner = [rowHandle[0], box(role('col')).top + 4] as const
    await moveTo(corner, rowHandle)
    await moveTo(middle(role('col')), corner)
    await click(middle(role('col')))
    expect(selected(m)).toMatch(/^cells a, left0, left1, /)
    expect(openMenus()).toEqual(['col-drag-handle'])
    await userEvent.keyboard('{ArrowDown}')
    expect(selected(m)).toMatch(/^caret/)
    expect(openMenus()).toEqual([])
    // nor when the row itself has changed
    await click(await reach(cell('left2'), 'row'))
    expect(openMenus()).toEqual(['row-drag-handle'])
    await userEvent.keyboard('x')
    expect(rows()[3]).toBe('x||')
    expect(openMenus()).toEqual([])
  })

  test('the wheel, turned while the button is down, takes the selection along', async () => {
    const m = await open(LONG)
    await inTheMiddle('mid30')
    const [x, y] = at(cell('mid30'), 2)
    const { scrollTop } = scroller()
    // the hand is not quite steady meanwhile
    await mouseAt('mouseMoved', x, y)
    await mouseAt('mousePressed', x, y)
    await mouseAt('mouseMoved', x + 2, y, { buttons: 1, button: 'left' })
    await mouseAt('mouseWheel', x + 2, y, { deltaX: 0, deltaY: 100, buttons: 1 })
    await expect.poll(() => scroller().scrollTop).toBe(scrollTop + 100)
    await sleep(100)
    await mouseAt('mouseMoved', x + 3, y, { buttons: 1, button: 'left' })
    await mouseAt('mouseReleased', x + 3, y)
    await sleep(150)
    const under = document.elementFromPoint(x + 3, y)!.closest('td')!.textContent
    expect(under).toMatch(/^mid3[23]$/)
    expect(selected(m)).toBe(`cells mid30, mid31, mid32${under === 'mid33' ? ', mid33' : ''}`)
  })

  test('a drag past the edge of the window takes the page along', async () => {
    const m = await open(LONG)
    scroller().scrollTop = 0
    await sleep(100)
    await click(at(one('> p'), 1))
    await inTheMiddle('left30')
    const { scrollTop } = scroller()
    const from = at(cell('left30'), 2)
    const below = [from[0], window.innerHeight + 15] as const
    await mouseAt('mouseMoved', ...from)
    await mouseAt('mousePressed', ...from)
    await sleep(50)
    await moveTo(below, from, true)
    // held still there
    await expect.poll(() => scroller().scrollTop).toBeGreaterThan(scrollTop + 200)
    await mouseAt('mouseReleased', ...below)
    await sleep(150)
    expect(selected(m)).toMatch(/^cells left30, left31, left32, /)
    // beside the letters
    await click(at(one('> p'), 1))
    await inTheMiddle('left30')
    const beside = [box(cell('mid30')).left + 3, middle(cell('mid30'))[1]] as const
    await drag(beside, [beside[0], window.innerHeight + 15])
    expect(selected(m)).toMatch(/^cells mid30, mid31, mid32, /)
  })
})
