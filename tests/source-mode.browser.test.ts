import { afterEach, describe, expect, test } from 'vitest'
import { mountApp } from './mountApp'
import { page } from 'vitest/browser'
import { splitBlocks } from '../src/lib/sourceMap'
import fixture from './fixtures-source/unalignable.md?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

// constructs tried as unalignable fixtures; the probe reports which ones
// actually land in source mode under the real editor + worker pipeline
const CANDIDATES: Record<string, string> = {
  'footnote-multi-para': '[^a]\n\n[^a]: first\n\n    second para\n',
  'footnote-blocks': '[^a]\n\n[^a]: first\n\n    > quote\n\n    - item\n',
  'refdef': 'text [x]\n\n[x]: /url "title"\n\npara\n',
  'html-blank': '<div>\n\npara inside\n\n</div>\n',
  'deflist': 'Term\n:   def one\n\n:   def two\n',
  'footnote-inline-block': '[^a]\n\n[^a]: line\n  continuation\n',
}

// the next app must be the only one on the page
afterEach(() => document.querySelectorAll('#root').forEach((r) => r.remove()))

describe('source mode', () => {
  test('probe: which constructs are unalignable', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    const modes: Record<string, string> = {}
    for (const [name, md] of Object.entries(CANDIDATES)) {
      const path = `D:\\probe\\${name}.md`
      files.put(path, md)
      const r = await store.open(path)
      if ('id' in r) {
        await store.ready(r.id)
        await waitFor(() => store.get(r.id)?.mode !== 'pending')
        modes[name] = store.get(r.id)!.mode
      }
    }
    console.log('PROBE', JSON.stringify(modes))
    expect(Object.values(modes)).toContain('source')
  }, 60_000)

  test('fixture opens in source mode and one-char edit saves only that span', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    files.put('D:\\test\\unalignable.md', fixture)
    const r = await store.open('D:\\test\\unalignable.md')
    expect('id' in r).toBe(true)
    if (!('id' in r)) return
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)?.mode !== 'pending')
    expect(store.get(r.id)!.mode).toBe('source')
    expect(store.sourceText(r.id)).toBe(fixture.replace(/\r\n?/g, '\n'))
    const lf = fixture.replace(/\r\n?/g, '\n')
    const pos = lf.lastIndexOf('para') + 1
    store.setSourceText(r.id, lf.slice(0, pos) + '⟦X⟧' + lf.slice(pos + 1))
    expect(store.get(r.id)!.dirty).toBe(true)
    expect(await store.save(r.id)).toBe(true)
    const out = files.text('D:\\test\\unalignable.md')
    const a = splitBlocks(fixture).blocks.map((b) => b.text)
    const b = splitBlocks(out).blocks.map((b) => b.text)
    expect(b.length).toBe(a.length)
    const changed = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x !== y)
    expect(changed.length).toBe(1)
    expect(changed[0][1]).toContain('⟦X⟧')
    expect(store.get(r.id)!.dirty).toBe(false)
  }, 60_000)

  test('a text too deep for the editor is shown as source, and the one before stays whole', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'a.md' })
    const a = store.current()!.id
    const deep = '>'.repeat(3000) + ' a\n'
    files.put('D:\\test\\deep.md', deep)
    const r = await store.open('D:\\test\\deep.md')
    if (!('id' in r)) throw new Error('open failed')
    await store.ready(r.id)
    expect(store.current()).toMatchObject({ id: r.id, mode: 'source' })
    const area = () => document.querySelector<HTMLTextAreaElement>('textarea.mdr-source')
    await waitFor(() => area()?.value === deep)
    store.activate(a)
    const view = editor.view()
    view.dispatch(view.state.tr.insertText('typed ', 1))
    expect(await store.save(a)).toBe(true)
    expect(files.text('D:\\test\\a.md')).toBe('typed one\n')
    // another program writes such a text into the open file
    files.put('D:\\test\\a.md', deep)
    files.fireChanged('D:\\test\\a.md', 'modified')
    await waitFor(() => area()?.value === deep)
    expect(store.get(a)).toMatchObject({ mode: 'source', external: 'none', dirty: false })
  }, 60_000)

  test('reading position and selection survive a reload and a visit to another document', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    const text = '[x]: /url\n\n' + Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n') + '\n'
    const show = async (path: string) => {
      const r = await store.open(path)
      if (!('id' in r)) throw new Error('open failed')
      await store.ready(r.id)
      return r.id
    }
    files.put('D:\\test\\long.md', text)
    files.put('D:\\test\\rich.md', 'plain\n')
    files.files.set('D:\\test\\ansi.md', { bytes: new Uint8Array([0x41, 0x80, 0x81]), mtimeMs: 1 })
    const id = await show('D:\\test\\long.md')
    const areas = () => [...document.querySelectorAll<HTMLTextAreaElement>('textarea.mdr-source')]
    const area = () => areas()[areas().length - 1]
    await waitFor(() => areas().length > 0)
    const place = () => {
      const el = area()
      return [el.scrollTop, el.selectionStart, el.selectionEnd, document.activeElement === el]
    }
    area().focus()
    area().setSelectionRange(40, 60)
    area().scrollTop = 2000
    expect(place()).toEqual([2000, 40, 60, true])

    // another program appends a line
    files.put('D:\\test\\long.md', text + 'more\n')
    files.fireChanged('D:\\test\\long.md', 'modified')
    await waitFor(() => areas().length > 0 && area().value.endsWith('more\n'))
    expect(place()).toEqual([2000, 40, 60, true])

    // by way of a formatted document, and of another one shown as source
    for (const other of ['rich.md', 'ansi.md']) {
      await show(`D:\\test\\${other}`)
      await waitFor(() => areas().length === 0 || area().value.length < 10)
      store.activate(id)
      await waitFor(() => areas().length > 0 && area().value.length > 10)
      expect(place().slice(0, 3)).toEqual([2000, 40, 60])
    }
  }, 60_000)
})
