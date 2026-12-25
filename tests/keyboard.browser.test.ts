import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { mouseAt, pageUpsAtOnce } from './mouse'
import { ui } from '../src/state/ui'
import { confirmDialog } from '../src/ui/Dialog'

// Who has the keyboard: the text keeps it, and what floats above the text lets
// go of it as soon as the user is somewhere else.

type App = Awaited<ReturnType<typeof mountApp>>
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const F = '```'

async function open(m: App, path: string, text: string): Promise<string> {
  m.files.put(path, text)
  const r = await m.store.open(path)
  if (!('id' in r)) throw new Error(JSON.stringify(r))
  await m.store.ready(r.id)
  await sleep(200)
  return r.id
}
const dom = (m: App) => m.editor.view().dom
const block = (m: App, start: string) =>
  [...dom(m).querySelectorAll('p, h1, th, td')].find((e) => e.textContent!.startsWith(start))!
const row = (name: string) =>
  [...document.querySelectorAll('.mdr-row')].find((e) => e.querySelector('.name')?.textContent === name)!
const menu = () => document.querySelector('.milkdown-slash-menu[data-show="true"]')
const linkBox = () => document.querySelector('.milkdown-link-edit[data-show="true"]')
const toolbar = () =>
  [...document.querySelectorAll('.milkdown-toolbar[data-show="true"]')].find((e) => e.checkVisibility())
const findField = () => document.querySelector<HTMLInputElement>('.mdr-find-input')!

async function openFind() {
  await userEvent.keyboard('{Control>}f{/Control}')
  await expect.poll(() => document.activeElement?.className).toBe('mdr-find-input')
}
/** The next key would come within 5 ms. No hand is that fast, and ProseMirror gets it wrong. */
async function newLine() {
  await userEvent.keyboard('{End}{Enter}')
  await sleep(50)
}
async function openMenu(m: App, start: string) {
  await userEvent.click(block(m, start))
  await newLine()
  await userEvent.keyboard('/')
  await expect.poll(menu).not.toBeNull()
}

beforeEach(async () => {
  await page.viewport(1000, 720)
  document.body.innerHTML = ''
  ui.set({ findOpen: false, quickOpen: false, message: '', headings: [], sidebarView: 'files' })
})

describe('the insert menu closes and leaves the keys alone', () => {
  test('when another document comes to the front', async () => {
    const m = await mountApp()
    const source = await open(m, 'D:\\t\\source.md', 'text [x]\n\n[x]: /u "t"\n')
    const b = await open(m, 'D:\\t\\b.md', 'bbb one\n\nbbb two\n')
    const ways: [string, () => unknown][] = [
      ['a click in the list', () => userEvent.click(row('b.md'))],
      // without the mouse, as when a second start of the app hands over a file
      ['a formatted document', () => m.store.activate(b)],
      ['a document shown as source', () => m.store.activate(source)],
    ]
    for (const [way, leave] of ways) {
      const a = await open(m, `D:\\t\\${way}.md`, 'aaa one\n')
      await openMenu(m, 'aaa one')
      const before = m.editor.getMarkdown()
      await leave()
      await expect.poll(menu, { message: way }).toBeNull()
      await userEvent.keyboard('{Enter}')
      m.store.activate(a)
      await sleep(100)
      expect(m.editor.getMarkdown(), way).toBe(before)
    }
  })

  test('when the settings or a question open above the text', async () => {
    const m = await mountApp({ markdown: 'aaa one\n' })
    const opened = [
      async () => {
        await userEvent.keyboard('{Control>},{/Control}')
        await expect.poll(() => ui.get().settingsOpen).toBe(true)
        return () => ui.set({ settingsOpen: false })
      },
      async () => {
        void confirmDialog({ title: '?', text: '', primary: 'a', secondary: 'b' })
        await expect.poll(() => document.querySelector('[role="alertdialog"]')).not.toBeNull()
        return () => userEvent.keyboard('{Escape}')
      },
    ]
    for (const open of opened) {
      await openMenu(m, 'aaa one')
      const before = m.editor.getMarkdown()
      const close = await open()
      await sleep(50)
      expect(menu()).toBeNull()
      await userEvent.keyboard('{ArrowDown}')
      await close()
      await sleep(50)
      expect(m.editor.getMarkdown()).toBe(before)
      await userEvent.keyboard('{Control>}z{/Control}')
    }
  })

  test('when the find field takes the keyboard', async () => {
    const m = await mountApp({ markdown: 'aaa one\n' })
    await openMenu(m, 'aaa one')
    const before = m.editor.getMarkdown()
    await openFind()
    await userEvent.keyboard('aaa{Enter}')
    await sleep(100)
    expect(menu()).toBeNull()
    expect(m.editor.getMarkdown()).toBe(before)
    expect(findField().value).toBe('aaa')
  })
})

test('the link box and the toolbar go when another field takes the keyboard, and it stays there', async () => {
  const m = await mountApp({ markdown: 'some words\n' })
  for (const go of [
    openFind,
    async () => {
      ui.set({ findOpen: true })
      await expect.poll(findField).toBeTruthy()
      await userEvent.click(findField())
    },
  ]) {
    await userEvent.click(block(m, 'some'))
    await userEvent.keyboard('{Home}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}')
    await expect.poll(toolbar).toBeTruthy()
    await go()
    expect(toolbar()).toBeUndefined()
    ui.set({ findOpen: false })

    await userEvent.click(block(m, 'some'))
    await userEvent.keyboard('{Home}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}')
    await expect.poll(toolbar).toBeTruthy()
    toolbar()!
      .querySelector('[data-toolbar-item="link"]')!
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    window.dispatchEvent(new PointerEvent('pointerup'))
    await expect.poll(() => document.activeElement?.closest('.milkdown-link-edit')).toBeTruthy()
    await go()
    await sleep(60)
    expect(linkBox()).toBeNull()
    await userEvent.keyboard('xyz')
    expect(findField().value).toContain('xyz')
    expect(m.editor.getMarkdown()).toBe('some words\n')
    ui.set({ findOpen: false })
  }
})

describe('the text keeps the keyboard', () => {
  test('after a new code block has been undone', async () => {
    const m = await mountApp({ markdown: 'para\n' })
    await userEvent.click(block(m, 'para'))
    await newLine()
    await userEvent.keyboard(`${F}js{Enter}`)
    await expect.poll(() => document.activeElement?.className).toContain('cm-content')
    await userEvent.keyboard('let a')
    await sleep(600)
    for (let i = 0; i < 5; i++) await userEvent.keyboard('{Control>}z{/Control}')
    expect(m.editor.getMarkdown()).toBe('para\n')
    await userEvent.keyboard('{Control>}y{/Control}{Control>}y{/Control}{Control>}y{/Control}{Control>}y{/Control}{Control>}y{/Control}')
    expect(m.editor.getMarkdown()).toContain('let a')
  })

  test('after a row has been added, and after a language has been chosen', async () => {
    const table = '| a | b |\n| - | - |\n| c | d |\n'
    const m = await mountApp({ markdown: `${table}\n${F}js\nx\n${F}\n` })
    const before = m.editor.getMarkdown()
    await userEvent.click(block(m, 'c'))
    const cell = block(m, 'c')
    await userEvent.hover(cell, { position: { x: 20, y: cell.getBoundingClientRect().height - 3 } })
    const line = () => dom(m).querySelector<HTMLElement>('[data-role="x-line-drag-handle"][data-show="true"] button')
    await expect.poll(line).not.toBeNull()
    await userEvent.click(line()!)
    expect(m.editor.getMarkdown()).not.toBe(before)
    await userEvent.keyboard('{Control>}z{/Control}')
    expect(m.editor.getMarkdown()).toBe(before)

    await userEvent.click(dom(m).querySelector('.cm-content')!)
    await userEvent.click(dom(m).querySelector('.language-button')!)
    await expect.poll(() => dom(m).querySelectorAll('.language-list-item').length).toBeGreaterThan(3)
    await userEvent.click(dom(m).querySelectorAll('.language-list-item')[3])
    expect(m.editor.getMarkdown()).not.toBe(before)
    await userEvent.keyboard('{Control>}z{/Control}')
    expect(m.editor.getMarkdown()).toBe(before)
  })

  test('on Shift+Tab, also where nothing can be outdented', async () => {
    const m = await mountApp({ markdown: '# head\n\npara\n\n- one\n  - two\n\n| a | b |\n| - | - |\n| c | d |\n' })
    const before = m.editor.getMarkdown()
    // from the last cell it goes back to the first one and stays there
    for (const [start, times] of [['head', 1], ['para', 1], ['d', 5]] as const) {
      await userEvent.click(block(m, start))
      for (let i = 0; i < times; i++) await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
      expect(dom(m).contains(document.activeElement), start).toBe(true)
      expect(m.editor.getMarkdown()).toBe(before)
    }
    await userEvent.click(block(m, 'two'))
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
    expect(m.editor.getMarkdown()).toContain('- one\n- two\n')
    await userEvent.keyboard('{Shift>}{Tab}{Tab}{/Shift}')
    expect(dom(m).contains(document.activeElement)).toBe(true)
  })

  test('when undo and redo lead out of a code block', async () => {
    const m = await mountApp({ markdown: `above\n\n${F}js\nabc\n${F}\n\nafter\n` })
    const before = m.editor.getMarkdown()
    const fromMenu = (inputType: string) => async () =>
      void document.activeElement!.dispatchEvent(new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }))
    const keys = (text: string) => () => userEvent.keyboard(text)
    for (const [way, undo, redo] of [
      ['Ctrl+Z and Ctrl+Y', keys('{Control>}z{/Control}'), keys('{Control>}y{/Control}')],
      ['Ctrl+Shift+Z', keys('{Control>}z{/Control}'), keys('{Control>}{Shift>}Z{/Shift}{/Control}')],
      ['the context menu', fromMenu('historyUndo'), fromMenu('historyRedo')],
    ] as const) {
      await expect.poll(() => dom(m).querySelector('.cm-content')).not.toBeNull()
      await userEvent.click(dom(m).querySelector('.cm-content')!)
      await userEvent.keyboard('{End}X')
      await sleep(600)
      await userEvent.click(block(m, 'after'))
      await userEvent.keyboard('{End}Y')
      for (const step of [undo, undo, redo, redo]) await step()
      await userEvent.keyboard('Q')
      expect(m.editor.getMarkdown(), way).toBe(before.replace('abc', 'abcX').replace('after', 'afterYQ'))
      // and out of it by undo alone
      await sleep(600)
      await userEvent.click(dom(m).querySelector('.cm-content')!)
      await undo()
      await userEvent.keyboard('R')
      expect(m.editor.getMarkdown(), way).toMatch(/\nafterY?R\n$/)
      for (let i = 0; i < 9 && m.store.current()!.dirty; i++) await userEvent.keyboard('{Control>}z{/Control}')
      expect(m.editor.getMarkdown()).toBe(before)
    }
  })

  test('when undo leads from one code block into another', async () => {
    const text = (a: string, b: string) => `${F}js\n${a}\n${F}\n\nbetween\n\n${F}js\n${b}\n${F}\n`
    const m = await mountApp({ markdown: text('aa', 'bb') })
    await expect.poll(() => dom(m).querySelectorAll('.cm-content').length).toBe(2)
    for (const [i, letter] of ['A', 'B'].entries()) {
      await userEvent.click(dom(m).querySelectorAll('.cm-content')[i])
      await userEvent.keyboard(`{End}${letter}`)
      await sleep(600)
    }
    await userEvent.keyboard('{Control>}z{/Control}{Control>}z{/Control}Q')
    expect(m.editor.getMarkdown()).toBe(text('aaQ', 'bb'))
  })

  test('on PageUp near the top of the text', async () => {
    const m = await mountApp()
    const scroller = () => document.querySelector('.mdr-scroll')!
    const texts = {
      'a short text': 'one\n\ntwo\n\nthree\n',
      'below a front matter': '---\na: 1\n---\n\none\n\ntwo\n',
      'below a table': '| a | b |\n| - | - |\n| c | d |\n\ntwo\n',
      'below a code block': `${F}js\ncode\n${F}\n\ntwo\n`,
    }
    for (const [what, text] of Object.entries(texts)) {
      await open(m, `D:\\t\\${what}.md`, text)
      await userEvent.click(block(m, 'two'))
      await userEvent.keyboard('{PageUp}Q')
      const { doc } = m.editor.view().state
      expect(doc.textContent, what).toBe('Q' + doc.textContent.replace('Q', ''))
    }
    // with Shift it selects, which the browser does well
    await open(m, 'D:\\t\\shift.md', 'one\n\ntwo\n')
    await userEvent.click(block(m, 'two'))
    await userEvent.keyboard('{Shift>}{PageUp}{/Shift}')
    await expect.poll(() => m.editor.view().state.selection.empty).toBe(false)
    // a page at a time, and at the top once more
    await open(m, 'D:\\t\\long.md', Array.from({ length: 150 }, (_, i) => `line${i}\n\n`).join(''))
    await userEvent.click(block(m, 'line0'))
    for (const keys of ['{Control>}{End}{/Control}', '{PageUp}']) {
      await userEvent.keyboard(keys)
      await sleep(150)
    }
    const line = Number(m.editor.view().state.selection.$head.parent.textContent.slice('line'.length))
    expect(line).toBeGreaterThan(110)
    expect(line).toBeLessThan(145)
    for (let i = 0; i < 30 && scroller().scrollTop > 0; i++) {
      await userEvent.keyboard('{PageUp}')
      // the page glides
      await sleep(50)
    }
    await userEvent.keyboard('{PageUp}{PageUp}Q')
    expect(scroller().scrollTop).toBe(0)
    expect(block(m, 'Qline0')).toBeTruthy()
  })

  // what is above has not been drawn yet, and for the browser there is no text
  test('on PageUp after PageUp, faster than the page can be drawn', async () => {
    const m = await mountApp({ markdown: Array.from({ length: 300 }, (_, i) => `line${i}\n\n`).join('') })
    await userEvent.click(block(m, 'line0'))
    await userEvent.keyboard('{Control>}{End}{/Control}')
    await sleep(300)
    await pageUpsAtOnce(12)
    await sleep(300)
    await userEvent.keyboard('Q')
    expect(m.editor.getMarkdown()).toMatch(/Q/)
  })

  test('at the place of the click, also when the caret was there before', async () => {
    const m = await mountApp({ markdown: 'one\n\ntwo\n' })
    for (const typed of ['A', 'B']) {
      await userEvent.click(block(m, 'two'))
      await userEvent.click(document.querySelector('.mdr-sec-label')!)
      expect(document.activeElement).toBe(document.body)
      // later than a double click
      await sleep(600)
      await userEvent.click(block(m, 'two'))
      await userEvent.keyboard(typed)
      await sleep(600)
    }
    expect(m.editor.getMarkdown()).toBe('one\n\ntwoAB\n')
  })

  test('but never takes it from another field or after a click elsewhere', async () => {
    const m = await mountApp({ markdown: `para\n\n${F}js\nx\n${F}\n` })
    await expect.poll(() => dom(m).querySelector('.cm-content')).not.toBeNull()
    await userEvent.click(dom(m).querySelector('.cm-content')!)
    await userEvent.click(document.querySelector('.mdr-sec-label')!)
    await sleep(60)
    expect(document.activeElement).toBe(document.body)

    ui.set({ findOpen: true })
    await expect.poll(() => document.activeElement?.className).toBe('mdr-find-input')
    const { state, dispatch } = m.editor.view()
    dispatch(state.tr.insertText('X', 1))
    await sleep(60)
    expect(document.activeElement!.className).toBe('mdr-find-input')
  })
})

describe('Shift with the arrow keys selects past a code block', () => {
  const code = (text: string) => `${F}js\n${text}\n${F}\n\n`
  /** what is selected, one block after the other */
  const selected = (m: App) => {
    const { doc, selection } = m.editor.view().state
    return doc.textBetween(selection.from, selection.to, '|')
  }
  async function press(keys: string) {
    await userEvent.keyboard(`{Shift>}{${keys}}{/Shift}`)
    await sleep(40)
  }

  test('with the text on both sides of it, and back', async () => {
    const m = await mountApp({ markdown: `one\n\n${code('a\nb')}two\n` })
    await userEvent.click(block(m, 'one'))
    await userEvent.keyboard('{Home}')
    await press('ArrowDown')
    expect(selected(m)).toBe('one|a\nb|')
    await press('ArrowUp')
    expect(selected(m)).toBe('one')
    await userEvent.click(block(m, 'two'))
    await userEvent.keyboard('{End}')
    await press('ArrowUp')
    expect(selected(m)).toBe('|a\nb|two')
    // letter by letter as well
    for (const [start, edge, key, wanted] of [['one', 'End', 'ArrowRight', '|a\nb|'], ['two', 'Home', 'ArrowLeft', '|a\nb|']]) {
      await userEvent.click(block(m, start))
      await userEvent.keyboard(`{${edge}}`)
      await press(key)
      expect(selected(m), key).toBe(wanted)
    }
    await userEvent.keyboard('{Delete}')
    expect(m.editor.getMarkdown()).toBe('onetwo\n')
  })

  test('several in a row at once, and what is typed takes the place of all that is selected', async () => {
    const m = await mountApp({ markdown: `one\n\n${code('a')}${code('b')}two\n` })
    await userEvent.click(block(m, 'one'))
    await userEvent.keyboard('{Home}')
    await press('ArrowDown')
    expect(selected(m)).toBe('one|a|b|')
    await press('ArrowUp')
    expect(selected(m)).toBe('one')
    await press('ArrowDown')
    await userEvent.keyboard('new ')
    expect(m.editor.getMarkdown()).toBe('new two\n')
  })

  // Where a selection ends within code, whatever replaces it makes code of the text beside it, or
  // text of the code.
  test('but not if there is no text on the other side, or a table', async () => {
    const table = '| a | b |\n| - | - |\n| c | d |\n\n'
    for (const [text, key, edge] of [
      [`${code('x')}one\n`, 'ArrowUp', 'End'],
      [`${table}${code('x')}one\n`, 'ArrowUp', 'End'],
      [`one\n\n${code('x')}${table}`, 'ArrowDown', 'Home'],
    ]) {
      const m = await mountApp({ markdown: text })
      const before = m.editor.getMarkdown()
      await userEvent.click(block(m, 'one'))
      await userEvent.keyboard(`{${edge}}`)
      for (let i = 0; i < 2; i++) await press(key)
      expect(selected(m), text).toBe('one')
      await userEvent.keyboard('new')
      expect(m.editor.getMarkdown()).toBe(before.replace('one', 'new'))
    }
    // nor out of a table
    const m = await mountApp({ markdown: `one\n\n${code('x')}${table}` })
    const at = block(m, 'a').querySelector('p')!.firstChild!
    m.editor.view().focus()
    getSelection()!.collapse(at, 0)
    await sleep(60)
    expect(m.editor.view().state.selection.$head.parent.textContent).toBe('a')
    await press('ArrowUp')
    expect(selected(m)).toBe('')
  })

  test('nor from a selection that the mouse has drawn into the code', async () => {
    const m = await mountApp({ markdown: `one two\n\n${code('a\nb')}${code('c\nd')}end\n` })
    await expect.poll(() => dom(m).querySelectorAll('.cm-line').length).toBe(4)
    const [text, line] = [block(m, 'one'), dom(m).querySelector('.cm-line')!].map((e) => e.getBoundingClientRect())
    const [from, to] = [[text.left + 30, text.top + 12], [line.left + 4, line.top + 8]]
    await mouseAt('mouseMoved', from[0], from[1])
    await mouseAt('mousePressed', from[0], from[1])
    for (let i = 1; i <= 8; i++) {
      await mouseAt('mouseMoved', from[0], from[1] + ((to[1] - from[1]) * i) / 8, { buttons: 1, button: 'left' })
      await sleep(20)
    }
    await mouseAt('mouseReleased', from[0], to[1])
    await sleep(100)
    const { view } = m.editor
    expect(view().state.selection.$head.parent.textContent).toBe('a\nb')
    await press('ArrowDown')
    expect(view().state.selection.$anchor.parent.textContent).toBe('one two')
    expect(view().hasFocus()).toBe(true)
  })

  test('not before the last line of a longer text', async () => {
    const m = await mountApp({ markdown: `${'many words '.repeat(40)}\n\n${code('a')}two\n` })
    await userEvent.click(block(m, 'many'), { position: { x: 5, y: 8 } })
    await userEvent.keyboard('{Home}')
    await press('ArrowDown')
    expect(selected(m)).toMatch(/^many words [\w ]*$/)
    expect(selected(m).length).toBeLessThan(200)
    // the end of the selection that moves is the first line here, not the last
    await userEvent.keyboard('{Control>}{End}{/Control}')
    await userEvent.click(block(m, 'many'), { position: { x: 5, y: block(m, 'many').getBoundingClientRect().height - 8 } })
    for (let i = 0; i < 9 && m.editor.view().state.selection.head > 1; i++) await press('ArrowUp')
    const all = selected(m).length
    await press('ArrowDown')
    expect(selected(m).length).toBeLessThan(all)
    expect(selected(m)).not.toContain('|')
  })

  test('one line at a time everywhere else, and only with Shift alone', async () => {
    const m = await mountApp({ markdown: `same\n\nsame\n\nlast\n\n${code('x')}end\n` })
    await userEvent.click(block(m, 'same'))
    await userEvent.keyboard('{Home}{ArrowRight}{ArrowRight}')
    await press('ArrowDown')
    expect(selected(m)).toBe('me|sa')
    await userEvent.click(block(m, 'last'))
    await userEvent.keyboard('{Home}{Control>}{Shift>}{ArrowDown}{/Shift}{/Control}')
    await sleep(40)
    expect(selected(m)).not.toContain('x')
  })
})
