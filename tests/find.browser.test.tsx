import { beforeEach, describe, expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { toggleFind, ui } from '../src/state/ui'
import { findInDoc } from '../src/lib/findText'
import fixture from './fixtures-source/unalignable.md?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

function setInput(input: HTMLInputElement, v: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, v)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function lastBar(): HTMLElement {
  const bars = document.querySelectorAll<HTMLElement>('.mdr-findbar')
  return bars[bars.length - 1]
}

// findOpen is app-global module state shared by every mounted AppShell —
// reset before each test so the bar always mounts fresh inside openFind
beforeEach(async () => {
  await page.viewport(1000, 720)
  ui.set({ findOpen: false, quickOpen: false, message: '' })
  document.body.innerHTML = ''
})

function openFind() {
  toggleFind()
}

const MD = 'foo bar foo\n\nbaz foo qux\n\n```\nfoo code\n```\n'

describe('find bar', () => {
  test('only matches document text, not the code block copy button', async () => {
    const { editor } = await mountApp({ markdown: '```\n复制一份\n```\n' })
    await waitFor(() => editor.view().dom.querySelector('.copy-button') !== null)
    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const bar = lastBar()
    setInput(bar.querySelector('input')!, '复制')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/1')
    toggleFind()
  })

  test('counts matches incl. code blocks and cycles, never dirtying the doc', async () => {
    const { editor, store } = await mountApp({ markdown: MD })
    const id = store.snapshot().docs[0].id
    const before = editor.view().state.doc

    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const bar = lastBar()
    const input = bar.querySelector('input')!
    setInput(input, 'foo')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/4')

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '2/4')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '4/4')
    // wraps around
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/4')
    // shift+enter goes backwards, wrapping too
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
    )
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '4/4')

    // searching must not touch the document
    expect(store.get(id)!.dirty).toBe(false)
    expect(editor.view().state.doc.eq(before)).toBe(true)

    // no matches → 无结果
    setInput(input, 'zzz')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '无结果')
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    await waitFor(() => !ui.get().findOpen)
  })

  test('count updates after an edit (debounced)', async () => {
    const { editor, store } = await mountApp({ markdown: MD })
    const id = store.snapshot().docs[0].id
    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const bar = lastBar()
    const input = bar.querySelector('input')!
    setInput(input, 'foo')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/4')

    const view = editor.view()
    view.dispatch(view.state.tr.insertText('foo ', 1))
    expect(store.get(id)!.dirty).toBe(true) // the edit itself dirties, not the find
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent!.endsWith('/5'))
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    await waitFor(() => !ui.get().findOpen)
  })

  test('esc closes and leaves the selection on the current match', async () => {
    const { editor } = await mountApp({ markdown: MD })
    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const bar = lastBar()
    const input = bar.querySelector('input')!
    setInput(input, 'foo')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/4')
    // jump to the second match first
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '2/4')

    window.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }),
    )
    await waitFor(() => !ui.get().findOpen)
    const sel = editor.view().state.selection
    // the 2nd 'foo' sits in the first paragraph after 'foo bar ' → anchor at its start
    const text = editor.view().state.doc.textBetween(sel.from, sel.from + 3, ' ', ' ')
    expect(text).toBe('foo')
    expect(sel.from).toBeGreaterThan(4) // not the first match at pos 1
  })

  test('source mode: count and jump via textarea selection', async () => {
    const { store, files } = await mountApp()
    files.put('D:\\test\\unalignable.md', fixture)
    const r = await store.open('D:\\test\\unalignable.md')
    expect('id' in r).toBe(true)
    if (!('id' in r)) return
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)?.mode === 'source')
    await waitFor(() => document.querySelector('textarea.mdr-source') !== null)

    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const bar = lastBar()
    const input = bar.querySelector('input')!
    setInput(input, 'x')
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '1/3')

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(() => bar.querySelector('.mdr-find-count')!.textContent === '2/3')
    const tas = document.querySelectorAll<HTMLTextAreaElement>('textarea.mdr-source')
    const ta = tas[tas.length - 1]
    // 'text [x]\n\n[x]: ...' → x matches at offsets 2, 6, 10
    expect(ta.selectionStart).toBe(6)
    expect(ta.selectionEnd).toBe(7)
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    await waitFor(() => !ui.get().findOpen)
    expect(store.get(r.id)!.dirty).toBe(false)
  })

  test('prefills a short single-line selection', async () => {
    const { editor } = await mountApp({ markdown: MD })
    const view = editor.view()
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 4)))
    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const input = lastBar().querySelector('input')!
    await waitFor(() => input.value === 'foo')
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    await waitFor(() => !ui.get().findOpen)
  })

  // as a double click on a word leaves it on Windows
  test('a selected word is searched without the space selected after it', async () => {
    const { editor } = await mountApp({ markdown: 'see cat here\n\nthe cat.\n' })
    const view = editor.view()
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5, 9)))
    openFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    await waitFor(() => lastBar().querySelector('input')!.value === 'cat')
    await waitFor(() => lastBar().querySelector('.mdr-find-count')!.textContent === '1/2')
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))
    await waitFor(() => !ui.get().findOpen)
  })
})

type App = Awaited<ReturnType<typeof mountApp>>
const F = '```'
const para = (i: number, text = '') => `para ${i} ${text}\n`
const paras = (n: number, text = '') => Array.from({ length: n }, (_, i) => para(i, text)).join('\n')
const scroller = () => document.querySelector<HTMLElement>('.mdr-scroll')!
// not the picture of it that fades out
const bar = () => document.querySelector<HTMLElement>('.mdr-findbar:not(.mdr-leaving)')
const input = () => bar()!.querySelector('input')!
const count = () => bar()?.querySelector('.mdr-find-count')?.textContent

async function open(m: App, name: string, text: string): Promise<string> {
  m.files.put(`D:\\test\\${name}`, text)
  const r = await m.store.open(`D:\\test\\${name}`)
  if (!('id' in r)) throw new Error(JSON.stringify(r))
  await m.store.ready(r.id)
  return r.id
}
async function search(q: string) {
  if (!bar()) toggleFind()
  await waitFor(() => bar() !== null)
  setInput(input(), q)
}
const press = (key: string, init: KeyboardEventInit = {}) =>
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true, ...init }),
  )
const ranges = (name: string) =>
  [
    ...((CSS as unknown as { highlights: Map<string, Set<AbstractRange>> }).highlights.get(name) ??
      []),
  ].map((r) => {
    const live = document.createRange()
    live.setStart(r.startContainer, r.startOffset)
    live.setEnd(r.endContainer, r.endOffset)
    return live
  })
const current = () => ranges('mdr-find-current')[0]
/** distance of the current match from the middle of the view */
const offCentre = () => {
  const box = scroller().getBoundingClientRect()
  const r = current().getBoundingClientRect()
  return Math.abs((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2)
}

describe('what is found', () => {
  test('text across formatting, highlighted code, line breaks and raw HTML', async () => {
    const m = await mountApp({
      markdown: `Hello **bold** [li*nk*](a.md) end ![pic](a.png) more\n\nfirst\nsecond <kbd>\n\n${F}js\nconst foo = bar(1)\n${F}\n\n| a | b |\n|---|---|\n| cell **x**y | 2 |\n`,
    })
    await waitFor(() => m.editor.view().dom.querySelector('.cm-line span') !== null)
    for (const q of ['Hello bold link end', 'const foo = bar(1)', 'first second', 'kbd', 'cell xy']) {
      await search(q)
      await waitFor(() => count() === '1/1')
      await waitFor(() => current()?.toString() === q)
    }
    // the picture stands between these two
    await search('end more')
    await waitFor(() => count() === '无结果')
  })

  test('a capital İ before the match neither shifts it nor takes the page down', async () => {
    await mountApp({ markdown: 'İstanbul\n' })
    await search('bul')
    await waitFor(() => count() === '1/1')
    expect(current().toString()).toBe('bul')
    expect(document.querySelector('.mdr-shell')).not.toBeNull()
  })

  test('every line of a long code block counts, and is highlighted once it is drawn', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i} needle`).join('\n')
    const m = await mountApp({ markdown: `${paras(60)}\n${F}\n${lines}\n${F}\n\n${paras(60)}` })
    await search('needle')
    await waitFor(() => count() === '1/400')
    // the block is far below, not built yet, then drawn in parts only
    for (const n of [1, 201]) {
      while (count() !== `${n}/400`) {
        press('F3')
        await sleep(0)
      }
      await sleep(700)
      expect(current().toString()).toBe('needle')
      expect(current().startContainer.parentElement!.closest('.cm-line')!.textContent).toBe(
        `line ${n - 1} needle`,
      )
      expect(offCentre()).toBeLessThan(3)
    }
    // the lines that come into view while the user scrolls on
    scroller().scrollTop += 2000
    await sleep(300)
    const box = scroller().getBoundingClientRect()
    const lit = new Set(ranges('mdr-find').map((r) => r.startContainer.parentElement!.closest('.cm-line')))
    const shown = [...m.editor.view().dom.querySelectorAll('.cm-line')].filter((l) => {
      const r = l.getBoundingClientRect()
      return r.bottom > box.top && r.top < box.bottom
    })
    expect(shown.length).toBeGreaterThan(10)
    expect(shown.filter((l) => !lit.has(l))).toEqual([])
    expect(ranges('mdr-find').every((r) => r.toString() === 'needle')).toBe(true)
  })
})

describe('changes while the bar is open', () => {
  test('a large file that finishes loading and a reload renew the list, the page stays', async () => {
    const m = await mountApp({ markdown: 'needle\n' })
    await search('needle')
    await waitFor(() => count() === '1/1')
    const filler = 'needle with some more text to make it long'
    await open(m, 'big.md', paras(600, filler))
    await waitFor(() => count() === '1/600')
    scroller().scrollTop = 4000
    await sleep(200)
    const top = scroller().scrollTop
    m.files.mutate('D:\\test\\big.md', paras(599, filler) + '\n' + para(1))
    m.files.fireChanged('D:\\test\\big.md', 'modified')
    await waitFor(() => count()!.endsWith('/599'))
    expect(Math.abs(scroller().scrollTop - top)).toBeLessThan(2)
  })

  test('another document starts at the match below its own reading position', async () => {
    const m = await mountApp({ markdown: 'needle\n' })
    const long = await open(m, 'long.md', paras(100, 'needle'))
    await open(m, 'short.md', 'needle\n')
    m.store.activate(long)
    scroller().scrollTop = 2000
    await sleep(200)
    const top = scroller().scrollTop
    m.store.activate(m.store.snapshot().docs[0].id)
    await search('needle')
    await waitFor(() => count() === '1/1')
    m.store.activate(long)
    await waitFor(() => count()!.endsWith('/100'))
    await sleep(200)
    expect(scroller().scrollTop).toBe(top)
    const first = Number(count()!.split('/')[0])
    expect(first).toBeGreaterThan(10)
    // the first step shows this match, the second goes on to the next
    press('F3')
    await sleep(100)
    expect(count()).toBe(`${first}/100`)
    expect(offCentre()).toBeLessThan(3)
    press('F3')
    await waitFor(() => count() === `${first + 1}/100`)
  })

  test('typing in the document leaves the view alone and keeps the same match current', async () => {
    const m = await mountApp({ markdown: `${para(0, 'needle')}\n${paras(100)}\nlast needle\n` })
    await search('needle')
    await waitFor(() => count() === '1/2')
    press('F3')
    await waitFor(() => count() === '2/2')
    await sleep(700)
    scroller().scrollTop = 1500
    await sleep(200)
    const p = [...m.editor.view().dom.querySelectorAll('p')].find(
      (el) => el.getBoundingClientRect().top > 300,
    )!
    await userEvent.click(p)
    const top = scroller().scrollTop
    await userEvent.keyboard('needle ')
    await waitFor(() => count() === '3/3')
    await sleep(200)
    expect(scroller().scrollTop).toBe(top)
    expect(ranges('mdr-find').map(String)).toContain('needle')

    // closing with the caret in the text leaves the caret there
    await userEvent.keyboard('{Escape}')
    await waitFor(() => bar() === null)
    await userEvent.keyboard('x')
    expect(m.editor.getMarkdown()).toContain('needle x')
  })

  test('source mode: the list follows typing, and Enter never replaces a match', async () => {
    const m = await mountApp()
    const text = `text [x]\n\n[x]: /u "t"\n\n${paras(200)}\nneedle\n\nneedle\n`
    const id = await open(m, 'source.md', text)
    expect(m.store.get(id)!.mode).toBe('source')
    const ta = document.querySelector<HTMLTextAreaElement>('textarea.mdr-source')!
    await search('needle')
    await waitFor(() => count() === '1/2')
    ta.focus()
    ta.setSelectionRange(0, 0)
    await userEvent.keyboard('needle 12345 ')
    await waitFor(() => count() === '2/3')
    // stepping from within the text selects nothing, so typing on replaces nothing
    await userEvent.keyboard('{F3}{Shift>}{F3}{/Shift}Z')
    expect(count()).toBe('2/3')
    expect(ta.value).toContain('needle 12345 Ztext [x]')
    expect(ta.value.match(/needle/g)).toHaveLength(3)
    await sleep(200)
    const typed = ta.value

    await userEvent.click(input())
    for (const n of [3, 1, 2, 3]) {
      await userEvent.keyboard('{Enter}')
      expect(count()).toBe(`${n}/3`)
      expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe('needle')
      expect(ta.scrollTop > 1000).toBe(n > 1)
    }
    expect(ta.value).toBe(typed)
  })

  test('source mode: the first match is shown at once and the keyboard stays in the field', async () => {
    const m = await mountApp()
    const lines = paras(200).replace('para 150 ', `${'wide '.repeat(60)}\tneedle 中文`)
    const text = `text [x]\n\n[x]: /u "t"\n\nneed\n\n${lines}\nneedle\n`
    const id = await open(m, 'typing.md', text)
    const ta = document.querySelector<HTMLTextAreaElement>('textarea.mdr-source')!
    await search('')
    await userEvent.keyboard('need')
    await waitFor(() => count() === '1/3')
    expect(ta.scrollTop).toBe(0)
    await userEvent.keyboard('{Enter}')
    expect(count()).toBe('2/3')
    await userEvent.keyboard('le')
    await waitFor(() => count() === '1/2')
    expect(input().value).toBe('needle')
    expect(ta.value).toBe(text)
    expect(m.store.get(id)!.dirty).toBe(false)
    // the match is on screen, in both directions, and marked
    expect(ta.scrollTop).toBeGreaterThan(1000)
    expect(ta.scrollLeft).toBeGreaterThan(100)
    expect(ta.style.backgroundImage).toContain('gradient')

    await userEvent.keyboard('{Escape}')
    await waitFor(() => bar() === null)
    expect(ta.style.backgroundImage).toBe('')
    expect(document.activeElement).toBe(ta)
    expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe('needle')
  })

  test('after a match has been deleted, the next step shows the one that follows', async () => {
    const m = await mountApp({
      markdown: Array.from({ length: 120 }, (_, i) => para(i, i % 40 === 5 ? 'needle' : '')).join('\n'),
    })
    await search('needle')
    await waitFor(() => count() === '1/3')
    const view = m.editor.view()
    const { from, to } = findInDoc(view.state.doc, 'needle')[0]
    view.dispatch(view.state.tr.delete(from, to))
    await waitFor(() => count() === '1/2')
    press('F3')
    await sleep(700)
    expect(count()).toBe('1/2')
    expect(current().startContainer.textContent).toContain('para 45')
    expect(offCentre()).toBeLessThan(3)
    // text typed right before the match leaves it the current one
    view.dispatch(view.state.tr.insertText('new ', findInDoc(view.state.doc, 'needle')[0].from))
    await sleep(300)
    press('F3')
    await waitFor(() => count() === '2/2')
  })
})

describe('where a search begins', () => {
  test('at the selected word, or at the text on screen', async () => {
    const m = await mountApp({ markdown: paras(100, 'needle nettle') })
    await sleep(100)
    const view = m.editor.view()
    const word = findInDoc(view.state.doc, 'needle')[72]
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, word.from, word.to)).scrollIntoView(),
    )
    await search('needle')
    await waitFor(() => count() === '73/100')
    press('Escape')
    await waitFor(() => bar() === null)
    expect(view.state.selection.from).toBe(word.from)

    scroller().scrollTop = 1500
    await sleep(200)
    toggleFind()
    await waitFor(() => bar() !== null)
    await userEvent.keyboard('n')
    await waitFor(() => /^\d+\/200$/.test(count()!))
    const first = Number(count()!.split('/')[0])
    expect(first).toBeGreaterThan(20)
    // more letters keep looking from the same place on
    await userEvent.keyboard('ettle')
    await waitFor(() => count() === `${(first + 1) / 2}/100`)
  })
})

describe('front matter', () => {
  const MD = `---\nname: x\ndescription: Finds unicorns in ${'long '.repeat(60)} text, unicorns too\n---\n\n${paras(80)}\nunicorns\n`
  const area = () => document.querySelector<HTMLTextAreaElement>('.mdr-fm-text')
  const header = () => document.querySelector<HTMLElement>('.mdr-fm-header')!

  test('its matches come first, and a closed box opens for them', async () => {
    const m = await mountApp({ name: 'SKILL.md', markdown: MD })
    header().click()
    await waitFor(() => area() === null)
    await search('unicorns')
    await waitFor(() => count() === '1/3' && area() !== null)
    await sleep(100)
    const marks = () => area()!.style.backgroundImage.split('linear-gradient').length - 1
    expect(marks()).toBe(2)
    await userEvent.keyboard('{Enter}{Enter}')
    await waitFor(() => count() === '3/3')
    await sleep(300)
    expect(current().toString()).toBe('unicorns')
    expect(scroller().scrollTop).toBeGreaterThan(1000)
    await userEvent.keyboard('{Enter}')
    await sleep(300)
    expect(count()).toBe('1/3')
    expect(scroller().scrollTop).toBeLessThan(200)

    // an edit in the box moves its matches along
    area()!.focus()
    area()!.setSelectionRange(0, 0)
    await userEvent.keyboard('unicorns ')
    await waitFor(() => count() === '2/4')
    expect(marks()).toBe(3)
    expect(m.store.current()!.dirty).toBe(true)

    // closing puts the caret at the match
    await userEvent.click(input())
    await userEvent.keyboard('{Enter}')
    press('Escape')
    await waitFor(() => bar() === null)
    expect(document.activeElement).toBe(area())
    expect(area()!.selectionStart).toBe(area()!.value.lastIndexOf('unicorns'))
    expect(marks()).toBe(0)
  })
})

describe('keyboard', () => {
  const typeAfter = async (m: App, how: () => Promise<void> | void) => {
    await userEvent.click(m.editor.view().dom.querySelector('p')!)
    await userEvent.keyboard('{End}{Control>}f{/Control}')
    await waitFor(() => bar() !== null)
    await how()
    await waitFor(() => bar() === null)
    await userEvent.keyboard('Q')
  }

  test('the document has the keyboard again after closing without a match', async () => {
    const m = await mountApp({ markdown: 'word\n' })
    await typeAfter(m, async () => {
      await userEvent.keyboard('zzz')
      await waitFor(() => count() === '无结果')
      await userEvent.keyboard('{Escape}')
    })
    expect(m.editor.getMarkdown()).toBe('wordQ\n')
    await typeAfter(m, () => userEvent.keyboard('{Control>}f{/Control}'))
    expect(m.editor.getMarkdown()).toBe('wordQQ\n')
  })

  test('quick open keeps the keyboard when it replaces the bar', async () => {
    const m = await mountApp({ markdown: 'word\n' })
    await typeAfter(m, () => userEvent.keyboard('{Control>}p{/Control}'))
    expect(m.editor.getMarkdown()).toBe('word\n')
    expect(document.querySelector<HTMLInputElement>('.mdr-quickopen input')?.value).toBe('Q')
  })

  test('closing on a match in a code block puts the caret there', async () => {
    const m = await mountApp({ markdown: `word\n\n${F}\nsome code\n${F}\n` })
    await search('code')
    await waitFor(() => count() === '1/1')
    press('Escape')
    await waitFor(() => bar() === null)
    await userEvent.keyboard('Q')
    expect(m.editor.getMarkdown()).toContain('some Qcode')
  })

  test('keys of a composition stay with the input method', async () => {
    await mountApp({ markdown: '你好 ni hao, 你好\n' })
    await search('')
    const ime = { isComposing: true, keyCode: 229 } as KeyboardEventInit
    input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    setInput(input(), 'ni')
    await sleep(100)
    // the letters on the way to a word are not a query
    expect(ranges('mdr-find').length).toBe(0)
    press('Enter', ime)
    press('Escape', ime)
    await sleep(100)
    expect(bar()).not.toBeNull()
    setInput(input(), '你好')
    input().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await waitFor(() => count() === '1/2')
  })
})

test('an error in the search closes the bar and nothing else', async () => {
  const m = await mountApp({ markdown: 'word\n' })
  await search('')
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  const reg = (CSS as unknown as { highlights: Map<string, unknown> }).highlights
  const broken = vi.spyOn(reg, 'set').mockImplementation(() => {
    throw new Error('broken on purpose')
  })
  try {
    setInput(input(), 'word')
    await waitFor(() => bar() === null)
  } finally {
    broken.mockRestore()
    quiet.mockRestore()
  }
  expect(document.querySelector('.mdr-shell')!.contains(m.editor.view().dom)).toBe(true)
  expect(ui.get().findOpen).toBe(false)
  expect(ui.get().message).not.toBe('')
  // the next attempt starts afresh
  await search('word')
  await waitFor(() => count() === '1/1')
})
