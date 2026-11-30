import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createEditor, type EditorHandle } from '../src/editor/createEditor'

let editor: EditorHandle

beforeAll(async () => {
  const root = document.createElement('div')
  document.body.appendChild(root)
  editor = await createEditor(root)
})

afterAll(() => {
  editor?.destroy()
})

describe('capture + markSaved', () => {
  test('markSaved with a fresh capture makes isModified false', () => {
    editor.open('a', 'hello\n')
    const cap = editor.capture('a')
    expect(cap.markdown).toBe('hello\n')
    const view = editor.view()
    view.dispatch(view.state.tr.insertText('!', 1))
    expect(editor.isModified('a')).toBe(true)
    const cap2 = editor.capture('a')
    editor.markSaved('a', cap2.token)
    expect(editor.isModified('a')).toBe(false)
  })

  test('markSaved with a stale capture keeps isModified true', () => {
    editor.open('b', 'hello\n')
    const cap = editor.capture('b')
    const view = editor.view()
    view.dispatch(view.state.tr.insertText('!', 1))
    editor.markSaved('b', cap.token)
    expect(editor.isModified('b')).toBe(true)
  })

  test('capture throws while loading', async () => {
    editor.open('c', ('para\n\n'.repeat(5000)))
    expect(() => editor.capture('c')).toThrow()
    await editor.ready('c')
  })
})
