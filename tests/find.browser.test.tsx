import { beforeEach, describe, expect, test } from 'vitest'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { toggleFind, ui } from '../src/state/ui'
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
beforeEach(() => {
  ui.set({ findOpen: false })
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
})
