import { describe, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { mountApp } from './mountApp'
import { parseFile } from '../src/lib/markdownFile'
import { diffBlocks, firstTextPos, M } from './helpers'
import type { DocumentStore, Doc } from '../src/state/documents'
import type { MemoryFiles } from './memoryFiles'
import type { EditorHandle } from '../src/editor/createEditor'

const fixtures = import.meta.glob('./fixtures/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

const enc = (s: string) => new TextEncoder().encode(s)
const eolLf = (s: string) => s.replace(/\r\n?/g, '\n')

async function openFixture(
  store: DocumentStore,
  _files: MemoryFiles,
  name: string,
): Promise<Doc> {
  const r = await store.open(`D:\\save\\${name}`)
  if (!('id' in r)) throw new Error(`open failed: ${JSON.stringify(r)}`)
  await store.ready(r.id)
  await waitFor(() => store.get(r.id)?.mode !== 'pending')
  return store.get(r.id)!
}

function editableBlocks(editor: EditorHandle): number[] {
  const n = editor.view().state.doc.childCount
  const want = [0, n >> 1, n - 1]
  const picked: number[] = []
  for (const i of want) {
    let j = i
    while (j < n && firstTextPos(editor.view(), j) < 0) j++
    if (j < n && !picked.includes(j)) picked.push(j)
  }
  return picked
}

describe('save round-trip', () => {
  for (const [key, markdown] of Object.entries(fixtures)) {
    const name = key.split('/').pop()!
    test(name, async () => {
      await page.viewport(1200, 800)
      const { editor, store, files } = await mountApp()
      files.put(`D:\\save\\${name}`, markdown)

      // open: no writes; clean save: no writes
      const doc = await openFixture(store, files, name)
      expect(doc.mode).toBe('rich')
      expect(files.writes.length).toBe(0)
      expect(await store.save(doc.id)).toBe(true)
      expect(files.writes.length).toBe(0)

      const parsed0 = parseFile(enc(markdown))
      if (!parsed0.ok) throw new Error('fixture not utf8')
      const origBodyLf = eolLf(parsed0.body)
      const idxs = editableBlocks(editor)
      expect(idxs.length).toBeGreaterThan(0)

      const check = async (wantDiffs: number) => {
        const written = parseFile(enc(files.text(`D:\\save\\${name}`)))
        if (!written.ok) throw new Error('written not utf8')
        expect(written.bom).toBe(parsed0.bom)
        expect(written.frontMatter).toBe(parsed0.frontMatter)
        const diff = diffBlocks(origBodyLf, eolLf(written.body))
        if (diff.length !== wantDiffs)
          throw new Error(`diff=${JSON.stringify(diff)} written=${JSON.stringify(eolLf(written.body)).slice(0, 400)}`)
        expect(diff.length).toBe(wantDiffs)
        expect(diff.every((b) => b.after.includes(M))).toBe(true)
      }

      let prev = doc.id
      let lastIdx = -1
      for (const idx of idxs) {
        // each block on a fresh open of the original content
        store.close(prev)
        files.put(`D:\\save\\${name}`, markdown)
        const d = await openFixture(store, files, name)
        prev = d.id
        lastIdx = idx
        expect(d.mode).toBe('rich')
        const pos = firstTextPos(editor.view(), idx)
        expect(pos).toBeGreaterThanOrEqual(0)
        editor.view().dispatch(editor.view().state.tr.insertText(M, pos))
        await waitFor(() => store.get(d.id)?.dirty === true)
        expect(await store.save(d.id)).toBe(true)
        await check(1)
        expect(store.get(d.id)!.dirty).toBe(false)
      }

      // a second edit on a different block, then save again
      const second = idxs.find((i) => i !== lastIdx)
      if (second !== undefined) {
        const d = store.get(prev)!
        const pos2 = firstTextPos(editor.view(), second)
        editor.view().dispatch(editor.view().state.tr.insertText(M, pos2))
        await waitFor(() => store.get(d.id)?.dirty === true)
        expect(await store.save(d.id)).toBe(true)
        await check(2)
        expect(store.get(d.id)!.dirty).toBe(false)
      }
    }, 120_000)
  }
})

describe('image paragraphs', () => {
  test('standalone and inline images keep alt/title through saves', async () => {
    await page.viewport(1200, 800)
    const md =
      'para one\n\n![标志](./a.png "标题")\n\n文字 ![图](b.png) 文字\n\n尾段\n\n![网](https://example.com/x.png)\n'
    const { editor, store, files } = await mountApp()
    files.put('D:\save\img.md', md)
    const r = await store.open('D:\save\img.md')
    if (!('id' in r)) throw new Error(`open failed: ${JSON.stringify(r)}`)
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)?.mode !== 'pending')
    // the baseline builds against the standalone-image paragraph → rich mode
    expect(store.get(r.id)!.mode).toBe('rich')

    // rendered imgs: locals via the asset url, remote via the placeholder
    await waitFor(
      () =>
        document.querySelectorAll('.mdr-editor-slot:not([hidden]) img').length >=
        3,
    )
    const srcs = [
      ...document.querySelectorAll<HTMLImageElement>(
        '.mdr-editor-slot:not([hidden]) img',
      ),
    ].map((i) => i.src)
    expect(
      srcs.some((s) => s.includes('asset://localhost/') && s.includes('a.png')),
    ).toBe(true)
    expect(srcs.some((s) => s.includes('b.png'))).toBe(true)
    expect(srcs.some((s) => s.startsWith('data:image/svg'))).toBe(true)

    // unedited save writes nothing → the file stays byte-identical
    expect(await store.save(r.id)).toBe(true)
    expect(files.writes.length).toBe(0)

    // edit a neighboring paragraph: the image paragraph is untouched
    const pos = firstTextPos(editor.view(), 0)
    expect(pos).toBeGreaterThanOrEqual(0)
    editor.view().dispatch(editor.view().state.tr.insertText(M, pos))
    await waitFor(() => store.get(r.id)!.dirty)
    expect(await store.save(r.id)).toBe(true)
    let written = eolLf(files.text('D:\save\img.md'))
    expect(written).toContain('![标志](./a.png "标题")')
    expect(written).toContain('![图](b.png)')

    // edit the paragraph holding the inline image: the image markup survives
    const pos2 = firstTextPos(editor.view(), 2)
    expect(pos2).toBeGreaterThanOrEqual(0)
    editor.view().dispatch(editor.view().state.tr.insertText(M, pos2))
    await waitFor(() => store.get(r.id)!.dirty)
    expect(await store.save(r.id)).toBe(true)
    written = eolLf(files.text('D:\save\img.md'))
    expect(written).toContain('![图](b.png)')
    expect(written).toContain('![标志](./a.png "标题")')
  }, 60_000)

  test('external reload keeps the text at the top of the current doc in its place', async () => {
    await page.viewport(1200, 800)
    const md =
      Array.from(
        { length: 120 },
        (_, i) => `para number ${i} filler text here`,
      ).join('\n\n') + '\n'
    const { editor, store, files } = await mountApp()
    files.put('D:\save\scroll.md', md)
    const r = await store.open('D:\save\scroll.md')
    if (!('id' in r)) throw new Error(`open failed: ${JSON.stringify(r)}`)
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)?.mode !== 'pending')

    const scroller = (): HTMLElement => {
      let el = editor.view().dom.parentElement
      while (el) {
        const oy = getComputedStyle(el).overflowY
        if (oy === 'auto' || oy === 'scroll') return el
        el = el.parentElement
      }
      return document.scrollingElement as HTMLElement
    }
    // not the offset in pixels: blocks get their real heights a little later
    const top = () => {
      const edge = scroller().getBoundingClientRect().top
      const el = [...editor.view().dom.children].find((x) => x.getBoundingClientRect().bottom > edge + 1)!
      return { text: el.textContent, y: Math.round(el.getBoundingClientRect().top - edge) }
    }
    scroller().scrollTop = scroller().scrollHeight / 2
    await sleep(100)
    const before = top()
    expect(before.text).not.toContain('para number 0 ')

    // external modify on a clean doc → silent reload, no jump
    files.put('D:\save\scroll.md', md.replace('para number 0', 'para number ZERO'))
    files.fireChanged('D:\save\scroll.md', 'modified')
    await waitFor(() => editor.view().state.doc.textContent.includes('ZERO'))
    await sleep(100)
    expect(top().text).toBe(before.text)
    expect(Math.abs(top().y - before.y)).toBeLessThanOrEqual(1)
    expect(store.get(r.id)!.external).toBe('none')
    expect(store.get(r.id)!.dirty).toBe(false)
  }, 60_000)
})
