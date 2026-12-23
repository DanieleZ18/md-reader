import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { commands, page } from 'vitest/browser'
import { buildBaseline, mergeForSave } from '../src/lib/sourceMap'
import { createEditor, type EditorHandle } from '../src/editor/createEditor'
import { diffBlocks, firstTextPos, M } from './helpers'

function bigDoc(): string {
  const byteLen = (s: string) => new TextEncoder().encode(s).length
  let md = '# 大文件 staged 测试\n\n'
  let n = 0
  while (byteLen(md) < 120 * 1024) {
    md += `## 第 ${n} 节 staged_section_${n}\n\n`
    md += `段落 ${n}，中文和 English words 混排，包含 snake_case_identifier_${n} 这样的标识符，继续填充一些文字到足够长。\n\n`
    md += `- 列表项 ${n}-a\n- 列表项 ${n}-b\n- 列表项 ${n}-c\n\n`
    md += '```txt\nfirst code line\n\nsecond code line\n```\n\n'
    if (n % 10 === 0) {
      md += '| 列一 | 列二 |\n|---|---|\n| a | b |\n\n'
    }
    n++
  }
  return md
}

const md = bigDoc()
let editor: EditorHandle
let refTextLen = -1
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
  editor.open('ref-full', md, { staged: false })
  refTextLen = editor.view().state.doc.textContent.length
})

afterAll(() => {
  editor?.destroy()
})

describe('staged open', () => {
  test('1: head is shown synchronously, not editable, not modified', () => {
    editor.open('big', md)
    expect(editor.view().state.doc.textContent.length).toBeLessThan(refTextLen / 4)
    expect(editor.view().editable).toBe(false)
    expect(editor.isModified('big')).toBe(false)
    expect(() => editor.getLoadedMarkdown('big')).toThrow('document still loading: big')
  })

  test('2: after ready the full doc is loaded and round-trips', async () => {
    editor.open('big-ref', md, { staged: false })
    const refMd = editor.getMarkdown()
    editor.open('big', md)
    const headFirstEl = editor.view().dom.firstElementChild
    await editor.ready('big')
    const fullFirstEl = editor.view().dom.firstElementChild
    await commands.writeFile(
      'work/staged-info.json',
      JSON.stringify({ firstTopLevelDomReused: headFirstEl === fullFirstEl }),
    )
    expect(editor.view().editable).toBe(true)
    expect(editor.isModified('big')).toBe(false)
    expect(editor.getLoadedMarkdown('big')).toBe(refMd)
    expect(editor.getMarkdown()).toBe(refMd)
    const base = buildBaseline(md, editor.getLoadedMarkdown('big'))
    expect(base).not.toBeNull()
    expect(mergeForSave(base!, editor.getMarkdown(), '\n')).toBe(md)
  })

  test('3: onChange never fires during staged open', async () => {
    const fired: string[] = []
    const off = editor.onChange((id) => fired.push(id))
    editor.open('nc', md)
    await editor.ready('nc')
    await new Promise((r) => setTimeout(r, 300))
    expect(fired).toEqual([])
    off()
    editor.close('nc')
  })

  test('4: editing last non-empty block after ready diffs in exactly one block', async () => {
    editor.open('edit', md)
    await editor.ready('edit')
    const view = editor.view()
    const doc = view.state.doc
    let lastNonEmpty = -1
    for (let i = doc.childCount - 1; i >= 0; i--) {
      if (doc.child(i).textContent.length > 0) {
        lastNonEmpty = i
        break
      }
    }
    const pos = firstTextPos(view, lastNonEmpty)
    expect(pos).toBeGreaterThan(-1)
    view.dispatch(view.state.tr.insertText(M, pos))
    expect(editor.isModified('edit')).toBe(true)
    const base = buildBaseline(md, editor.getLoadedMarkdown('edit'))
    const out = mergeForSave(base!, editor.getMarkdown(), '\n')
    const changed = diffBlocks(md, out)
    expect(changed).toHaveLength(1)
    editor.close('edit')
  })

  test('5: load completing while another doc is current keeps it intact', async () => {
    editor.open('bigA', md)
    editor.open('small', '# s\n\ntext\n')
    await editor.ready('bigA')
    const smallMd = editor.getMarkdown()
    expect(smallMd).toContain('text')
    expect(smallMd).not.toContain('staged_section_0')
    expect(editor.isModified('small')).toBe(false)
    editor.open('bigA-ref', md, { staged: false })
    const refMd = editor.getMarkdown()
    editor.switchTo('bigA')
    expect(editor.getMarkdown()).toBe(refMd)
    expect(editor.isModified('bigA')).toBe(false)
    editor.close('bigA')
    editor.close('bigA-ref')
    editor.close('small')
  })

  test('6: closing a loading doc resolves ready and leaves view alone', async () => {
    editor.open('gone', md)
    editor.close('gone')
    editor.open('after-gone', '# g\n\nok\n')
    await editor.ready('gone')
    expect(editor.getMarkdown()).toContain('ok')
    editor.close('after-gone')
  })

  test('7: staged:false loads the full doc immediately', async () => {
    editor.open('x', md, { staged: false })
    expect(editor.view().state.doc.textContent.length).toBe(refTextLen)
    await editor.ready('x')
    editor.close('x')
  })

  test('8: the text at the top survives the head to full swap', async () => {
    const top = () => {
      const edge = scrollWrap.getBoundingClientRect().top
      const el = [...editor.view().dom.children].find((x) => x.getBoundingClientRect().bottom > edge + 1)!
      return { text: el.textContent, y: Math.round(el.getBoundingClientRect().top - edge) }
    }
    const settled = () => new Promise((r) => setTimeout(r, 100))
    const release = editor.holdFullLoads()
    editor.open('scroll-doc', md)
    scrollWrap.scrollTop = 400
    await settled()
    const before = top()
    release()
    await editor.ready('scroll-doc')
    await settled()
    expect(scrollWrap.scrollTop).toBeGreaterThan(0)
    expect(top().text).toBe(before.text)
    expect(Math.abs(top().y - before.y)).toBeLessThanOrEqual(1)
    scrollWrap.scrollTop = 0
    editor.close('scroll-doc')
  })

  test('9: holdFullLoads keeps the doc on its head until released', async () => {
    const release = editor.holdFullLoads()
    let readyResolved = false
    editor.open('held', md)
    void editor.ready('held').then(() => {
      readyResolved = true
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(readyResolved).toBe(false)
    expect(() => editor.getLoadedMarkdown('held')).toThrow('document still loading: held')
    expect(editor.view().state.doc.textContent.length).toBeLessThan(refTextLen / 4)
    release()
    await editor.ready('held')
    expect(readyResolved).toBe(true)
    expect(editor.view().state.doc.textContent.length).toBe(refTextLen)
    editor.close('held')
  })
})
