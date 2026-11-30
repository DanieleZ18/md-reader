import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { commands } from 'vitest/browser'
import { undo } from 'prosemirror-history'
import { parseFile } from '../src/lib/markdownFile'
import {
  blockPlainText,
  buildBaseline,
  mergeForSave,
} from '../src/lib/sourceMap'
import { createEditor, type EditorHandle } from '../src/editor/createEditor'
import { count, diffBlocks, enc, firstTextPos, M } from './helpers'

const fixtures = import.meta.glob('./fixtures/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

let editor: EditorHandle

interface FixtureResult {
  aligned: boolean | null
  byteIdentical: boolean | null
  normalized: string
  total: number
  passed: number
  skipped: { index: number; type: string }[]
  failures: { index: number; type: string; message: string; before?: string; after?: string }[]
}
const results: Record<string, FixtureResult> = {}

beforeAll(async () => {
  const root = document.createElement('div')
  root.id = 'editor-root'
  document.body.appendChild(root)
  editor = await createEditor(root)
})

afterAll(async () => {
  try {
    await commands.writeFile(
      'work/roundtrip-results.json',
      JSON.stringify(results, null, 2),
    )
  } catch {
    // best effort only
  }
  editor?.destroy()
})

describe('roundtrip fixtures', () => {
  const entries = Object.entries(fixtures).sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) throw new Error('no fixtures found')

  for (const [path, raw] of entries) {
    const name = path.split('/').pop()!
    results[name] = {
      aligned: null,
      byteIdentical: null,
      normalized: '',
      total: 0,
      passed: 0,
      skipped: [],
      failures: [],
    }

    test(`align + no-edit byte-identical: ${name}`, () => {
      const p = parseFile(enc(raw))
      if (!p.ok) throw new Error('not utf8')
      const body = p.body
      editor.open(name, body.replace(/\r\n/g, '\n'))
      const normalized = editor.getMarkdown()
      const base = buildBaseline(body, normalized)
      results[name].normalized = normalized
      results[name].aligned = base !== null
      results[name].byteIdentical =
        base !== null && mergeForSave(base, normalized, p.eol) === body
      expect(base).not.toBeNull()
      expect(mergeForSave(base!, normalized, p.eol)).toBe(body)
      expect(editor.isModified(name)).toBe(false)
      expect(editor.getLoadedMarkdown(name)).toBe(normalized)
    })
  }

  for (const [path, raw] of entries) {
    const name = path.split('/').pop()!

    test(`per-block edit: ${name}`, () => {
      const p = parseFile(enc(raw))
      if (!p.ok) throw new Error('not utf8')
      const body = p.body
      const lf = body.replace(/\r\n/g, '\n')
      editor.open(name, lf)
      const normalized = editor.getMarkdown()
      const base = buildBaseline(body, normalized)
      expect(base).not.toBeNull()

      const doc = editor.view().state.doc
      const total = doc.childCount
      results[name].total = total

      for (let i = 0; i < total; i++) {
        const nodeType = doc.child(i).type.name
        editor.open(name, lf)
        const pos = firstTextPos(editor.view(), i)
        if (pos === -1) {
          results[name].skipped.push({ index: i, type: nodeType })
          continue
        }
        try {
          const v = editor.view()
          v.dispatch(v.state.tr.insertText(M, pos))
          const out = mergeForSave(base!, editor.getMarkdown(), p.eol)
          const changed = diffBlocks(body, out)
          expect(changed).toHaveLength(1)
          expect(blockPlainText(changed[0].after).replace(M, '')).toBe(
            blockPlainText(changed[0].before),
          )
          expect(count(changed[0].after, '\\')).toBeLessThanOrEqual(
            count(changed[0].before, '\\'),
          )
          expect(editor.isModified(name)).toBe(true)
          results[name].passed++
        } catch (e) {
          const fail: FixtureResult['failures'][number] = {
            index: i,
            type: nodeType,
            message: e instanceof Error ? e.message : String(e),
          }
          results[name].failures.push(fail)
        }
      }

      console.log(
        `@@RESULT@@ ${JSON.stringify({ name, ...results[name], normalized: undefined })}`,
      )
      expect(results[name].failures).toEqual([])
    })
  }
})

describe('editor behavior', () => {
  test('open does not fire onChange', async () => {
    const fired: string[] = []
    const off = editor.onChange((id) => fired.push(id))
    editor.open('t1', '# hello\n\nworld\n')
    await new Promise((r) => setTimeout(r, 300))
    expect(fired).toEqual([])
    off()
    editor.close('t1')
  })

  test('switchTo preserves edits', () => {
    editor.open('a.md', '# A doc\n\npara a\n')
    const v = editor.view()
    const pos = firstTextPos(v, 1)
    v.dispatch(v.state.tr.insertText('EDITED', pos))
    expect(editor.getMarkdown()).toContain('EDITED')
    editor.open('b.md', '# B doc\n\npara b\n')
    editor.switchTo('a.md')
    expect(editor.getMarkdown()).toContain('EDITED')
    expect(editor.isModified('a.md')).toBe(true)
    expect(editor.isModified('b.md')).toBe(false)
    editor.close('a.md')
    editor.close('b.md')
  })

  test('undo restores unmodified', () => {
    editor.open('u.md', '# undo doc\n\norig text\n')
    const v = editor.view()
    const pos = firstTextPos(v, 1)
    v.dispatch(v.state.tr.insertText('XYZ', pos))
    expect(editor.isModified('u.md')).toBe(true)
    const did = undo(v.state, (tr) => v.dispatch(tr))
    expect(did).toBe(true)
    expect(editor.isModified('u.md')).toBe(false)
    editor.close('u.md')
  })
})
