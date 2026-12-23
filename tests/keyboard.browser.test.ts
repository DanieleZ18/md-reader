import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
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
