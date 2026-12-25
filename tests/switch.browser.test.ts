import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { undo } from 'prosemirror-history'
import { createEditor, MAX_SLOTS, type EditorHandle } from '../src/editor/createEditor'
import { mountApp } from './mountApp'
import { parseFile } from '../src/lib/markdownFile'
import { diffBlocks, firstTextPos } from './helpers'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
async function waitFor(cond: () => boolean, timeout = 10_000, what = 'condition') {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error(`waitFor timed out: ${what}`)
    await sleep(50)
  }
}
const eolLf = (s: string) => s.replace(/\r\n?/g, '\n')

const visibleSlotsIn = (el: ParentNode) =>
  el.querySelectorAll<HTMLElement>('.mdr-editor-slot:not([hidden])')
const allSlotsIn = (el: ParentNode) =>
  el.querySelectorAll<HTMLElement>('.mdr-editor-slot')

function docMd(n: number, blocks = 40): string {
  let md = `# 文档 ${n}\n\n`
  for (let i = 0; i < blocks; i++) {
    md += `## 第 ${i} 节 doc${n}_section_${i}\n\n这是文档 ${n} 的第 ${i} 段，中英文混排 with English words，用于撑高文档测试滚动恢复。\n\n`
  }
  return md
}

let editor: EditorHandle
let scrollWrap: HTMLElement

beforeAll(async () => {
  await page.viewport(1280, 800)
  scrollWrap = document.createElement('div')
  scrollWrap.style.height = '500px'
  scrollWrap.style.overflowY = 'auto'
  const root = document.createElement('div')
  root.style.width = '700px'
  root.style.margin = '0 auto'
  scrollWrap.appendChild(root)
  document.body.appendChild(scrollWrap)
  editor = await createEditor(root)
})

afterAll(() => {
  editor?.destroy()
})

describe('editor slots', () => {
  test('1: switch A/B/C keeps content, edits, and per-doc undo history', async () => {
    editor.open('a', '# A\n\nalpha\n')
    editor.open('b', '# B\n\nbravo\n')
    editor.open('c', '# C\n\ncharlie\n')
    await frame()

    editor.switchTo('a')
    const v = editor.view()
    v.dispatch(v.state.tr.insertText('A-EDIT ', firstTextPos(v, 1)))
    expect(editor.getMarkdown()).toContain('A-EDIT alpha')

    editor.switchTo('b')
    expect(editor.getMarkdown()).toContain('bravo')
    expect(editor.getMarkdown()).not.toContain('A-EDIT')
    editor.switchTo('c')
    expect(editor.getMarkdown()).toContain('charlie')
    editor.switchTo('a')
    expect(editor.getMarkdown()).toContain('A-EDIT alpha')
    expect(editor.isModified('a')).toBe(true)
    expect(editor.isModified('b')).toBe(false)

    // undo in A only reverts A's edit
    const did = undo(editor.view().state, (tr) => editor.view().dispatch(tr))
    expect(did).toBe(true)
    expect(editor.getMarkdown()).not.toContain('A-EDIT')
    editor.switchTo('b')
    expect(editor.getMarkdown()).toContain('bravo')
    // nothing to undo in B
    expect(undo(editor.view().state, (tr) => editor.view().dispatch(tr))).toBe(false)
  })

  test('2: scroll position is restored per doc; new docs start at top', async () => {
    editor.open('tall', docMd(1))
    await frame()
    expect(scrollWrap.scrollHeight).toBeGreaterThan(scrollWrap.clientHeight)
    const mid = Math.floor((scrollWrap.scrollHeight - scrollWrap.clientHeight) / 2)
    scrollWrap.scrollTop = mid
    await sleep(200)
    // Not the offset: blocks that are out of sight have an estimated height, and
    // a document that was hidden is estimated anew.
    const atTop = () => {
      const edge = scrollWrap.getBoundingClientRect().top
      const el = [...editor.view().dom.children].find((e) => e.getBoundingClientRect().bottom > edge + 1)!
      return { text: el.textContent, y: Math.round(el.getBoundingClientRect().top - edge) }
    }
    const seen = atTop()
    expect(seen.text).toMatch(/doc1_section_|文档 1 的第/)

    editor.open('short', '# short\n\n一段。\n')
    await frame()
    expect(scrollWrap.scrollTop).toBe(0)

    // right at once and still right when the page has settled
    editor.switchTo('tall')
    expect(atTop()).toEqual(seen)
    await sleep(200)
    expect(atTop()).toEqual(seen)
    editor.switchTo('short')
    editor.switchTo('tall')
    expect(atTop()).toEqual(seen)
  })

  test('3: more docs than slots — content, modified, dirty, save round-trip', async () => {
    const { editor: ed2, store, files } = await mountApp()
    const N = MAX_SLOTS + 2
    const ids: string[] = []
    for (let i = 0; i < N; i++) {
      const name = `sw-${i}.md`
      files.put(`D:\\sw\\${name}`, docMd(100 + i, 8))
      const r = await store.open(`D:\\sw\\${name}`)
      if (!('id' in r)) throw new Error(`open failed: ${JSON.stringify(r)}`)
      await store.ready(r.id)
      ids.push(r.id)
    }
    const host = document.getElementById('editor-host')!
    await waitFor(() => allSlotsIn(host).length >= MAX_SLOTS, 10_000, 'spare slots built')

    // edit every doc a little (first block), switching through them all
    for (let i = 0; i < N; i++) {
      store.activate(ids[i])
      const v = ed2.view()
      const pos = firstTextPos(v, 1)
      if (pos < 0) throw new Error('no editable block')
      v.dispatch(v.state.tr.insertText(`EDIT-${i} `, pos))
    }
    await frame()

    // cycle through all: content + isModified + store dirty
    for (let i = 0; i < N; i++) {
      store.activate(ids[i])
      expect(ed2.getMarkdown()).toContain(`EDIT-${i}`)
      expect(ed2.isModified(ids[i])).toBe(true)
      expect(store.get(ids[i])!.dirty).toBe(true)
    }

    // save one doc that was evicted from its slot by later opens;
    // untouched blocks must round-trip byte-identically
    const firstId = ids[0]
    expect(await store.save(firstId)).toBe(true)
    const written = parseFile(new TextEncoder().encode(files.text('D:\\sw\\sw-0.md')))
    if (!written.ok) throw new Error('written not utf8')
    const orig = parseFile(new TextEncoder().encode(docMd(100, 8)))
    if (!orig.ok) throw new Error('orig not utf8')
    const diff = diffBlocks(eolLf(orig.body), eolLf(written.body))
    expect(diff.length).toBe(1)
    expect(written.bom).toBe(orig.bom)
    expect(written.frontMatter).toBe(orig.frontMatter)
  })

  test('4: staged doc switched away mid-load — ready resolves, full doc on return', async () => {
    const big = docMd(2, 200) // well over STAGED_THRESHOLD
    editor.open('staged-doc', big)
    editor.switchTo('short') // leave before the full load lands
    await editor.ready('staged-doc')
    editor.switchTo('staged-doc')
    const md2 = editor.getMarkdown()
    expect(md2).toContain('doc2_section_199')
    expect(editor.view().editable).toBe(true)
    expect(editor.isModified('staged-doc')).toBe(false)
  })

  test('5: closing frees the slot for reuse', async () => {
    await waitFor(() => allSlotsIn(scrollWrap).length >= 2, 10_000, 'at least one spare slot')
    const before = allSlotsIn(scrollWrap).length
    editor.open('closer', '# closer\n\nx\n')
    await frame()
    editor.close('closer')
    await frame()
    expect(allSlotsIn(scrollWrap).length).toBeLessThanOrEqual(MAX_SLOTS)
    expect(visibleSlotsIn(scrollWrap).length).toBe(1)
    // the freed slot is reused: a new doc opens without exceeding MAX_SLOTS
    editor.open('reuse', '# reuse\n\ny\n')
    await frame()
    expect(editor.getMarkdown()).toContain('reuse')
    expect(allSlotsIn(scrollWrap).length).toBeLessThanOrEqual(Math.max(before, MAX_SLOTS))
  })

  test('6: exactly one slot visible; toolbar/menu overlays only in the visible slot', async () => {
    await waitFor(() => allSlotsIn(scrollWrap).length >= 2, 10_000, 'spare slots for v1/v2')
    editor.open('v1', docMd(3, 10))
    await frame()
    editor.open('v2', docMd(4, 10))
    await frame()
    editor.switchTo('v1')
    await frame()
    expect(visibleSlotsIn(scrollWrap).length).toBe(1)
    const wasVisible = visibleSlotsIn(scrollWrap)[0]
    // each overlay must live inside a slot subtree (never mounted on
    // document.body or a shared container), so it is hidden with its slot
    for (const el of scrollWrap.querySelectorAll(
      '.milkdown-toolbar, .milkdown-slash-menu, .milkdown-block-handle, .milkdown-link-edit, .milkdown-link-preview',
    )) {
      expect(el.closest('.mdr-editor-slot')).not.toBe(null)
    }
    editor.switchTo('v2')
    await frame()
    expect(visibleSlotsIn(scrollWrap).length).toBe(1)
    const nowVisible = visibleSlotsIn(scrollWrap)[0]
    expect(nowVisible).not.toBe(wasVisible)
    for (const el of scrollWrap.querySelectorAll(
      '.milkdown-toolbar, .milkdown-slash-menu, .milkdown-block-handle, .milkdown-link-edit, .milkdown-link-preview',
    )) {
      const slot = el.closest('.mdr-editor-slot')
      expect(slot).not.toBe(null)
      // a shown overlay can only belong to the visible slot
      if ((el as HTMLElement).getAttribute('data-show') !== 'false') {
        expect(nowVisible.contains(el)).toBe(true)
      }
    }
  })

  test('7: readonly belongs to the doc, not the slot or other docs', () => {
    editor.open('ro', '# ro\n\nlocked\n')
    editor.setReadonly(true)
    expect(editor.view().editable).toBe(false)
    editor.open('rw', '# rw\n\neditable\n')
    expect(editor.view().editable).toBe(true)
    editor.switchTo('ro')
    expect(editor.view().editable).toBe(false)
    editor.switchTo('rw')
    expect(editor.view().editable).toBe(true)
    editor.setReadonly(true)
    editor.switchTo('ro')
    expect(editor.view().editable).toBe(false)
    editor.switchTo('rw')
    expect(editor.view().editable).toBe(false)
    editor.setReadonly(false)
    expect(editor.view().editable).toBe(true)
  })
})
