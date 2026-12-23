// The same promises as in fidelity.test.ts, in the real app with real keys.
import { beforeAll, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'

const wait = async (done: () => boolean, what: string) => {
  for (const start = Date.now(); !done(); ) {
    if (Date.now() - start > 5_000) throw new Error(`waited for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Presses keys with a pause a person needs, too: without one the browser loses the caret behind Enter. */
async function press(...keys: string[]) {
  for (const key of keys) {
    await userEvent.keyboard(key)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let app: Awaited<ReturnType<typeof mountApp>>
beforeAll(async () => {
  await page.viewport(1200, 800)
  app = await mountApp()
})

let count = 0
async function open(text: string) {
  const { store, files, editor } = app
  const path = `D:\\fidelity\\${++count}.md`
  files.put(path, text)
  const result = await store.open(path)
  if (!('id' in result)) throw new Error('not opened')
  const { id } = result
  await store.ready(id)
  await wait(() => store.get(id)!.mode !== 'pending', 'the document')
  const view = () => editor.view()
  const find = (needle: string): number => {
    let at = -1
    view().state.doc.descendants((node, pos) => {
      const i = node.isTextblock ? node.textContent.indexOf(needle) : -1
      if (at === -1 && i !== -1) at = pos + 1 + i
      return at === -1
    })
    if (at === -1) throw new Error(`not in the document: ${needle}`)
    return at
  }
  return {
    doc: () => store.get(id)!,
    text: () => files.text(path),
    /** selects from the start of one text to the end of another, or puts the caret behind the first */
    select(from: string, to?: string) {
      const start = find(from)
      const { state } = view()
      const range = to === undefined ? [start + from.length] : [start, find(to) + to.length]
      view().focus()
      view().dispatch(state.tr.setSelection(TextSelection.create(state.doc, range[0], range[1])))
    },
    async save() {
      expect(await store.save(id)).toBe(true)
      expect(store.get(id)!.dirty).toBe(false)
      return files.text(path)
    },
    async changeOutside(next: string) {
      files.put(path, next)
      files.fireChanged(path, 'modified')
    },
  }
}

describe('opening and clicking', () => {
  const endings: Record<string, string> = {
    'a list': 'x\n\n- a\n- b\n',
    'a numbered list': 'x\n\n1. a\n1. b\n',
    'tasks': '- [ ] a\n- [x] b\n',
    'code': 'x\n\n```js\na\n```\n',
    'a table with short rows': 'x\n\n| a | b |\n|---|---|\n| 1 |\n| 2 |\n',
    'a quote': 'x\n\n> a\n',
    'a rule': 'a\n\n---\n',
  }
  for (const [name, text] of Object.entries(endings)) {
    test(`a file that ends with ${name} is not modified and follows the disk`, async () => {
      const file = await open(text)
      expect(file.doc().mode).toBe('rich')
      const shown = [...document.querySelectorAll('.mdr-editor-slot:not([hidden]) .ProseMirror p')].find((p) => p.textContent)!
      await userEvent.click(shown)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(file.doc().dirty).toBe(false)
      await file.changeOutside(`新的\n\n${text}`)
      await wait(() => app.editor.view().state.doc.textContent.startsWith('新的'), 'the new text')
      expect(file.doc()).toMatchObject({ dirty: false, external: 'none' })
    })
  }

  test('files with empty items and lines are shown formatted, those of earlier versions too', async () => {
    for (const text of ['- a\n-\n- c\n', '# T\n\n>\n', 'a\n\n<br />\n\nb\n', '- <br />\n- b\n', '- ```js\n  x\n  ```\n']) {
      expect((await open(text)).doc().mode, text).toBe('rich')
    }
  })
})

describe('keys', () => {
  test('Enter leaves only what was typed', async () => {
    const file = await open('hello world\n\nafter\n')
    file.select('hello')
    await press('{Enter}', '{Enter}')
    expect(await file.save()).toBe('hello\n\nworld\n\nafter\n')
    file.select('after')
    await press('{Enter}', '{Enter}', 'n', 'e', 'w', '{Enter}')
    expect(await file.save()).toBe('hello\n\nworld\n\nafter\n\nnew\n')
  })

  test('undo in a numbered list leads back to an unmodified document', async () => {
    const file = await open('1. one\n2. two\n3. three\n')
    file.select('one')
    await press('{Enter}', 'x', '{Tab}')
    expect(file.doc().dirty).toBe(true)
    await press(...Array<string>(6).fill('{Control>}z{/Control}'))
    await wait(() => !file.doc().dirty, 'the document to be unmodified')
  })

  test('bold text with a colon stays bold', async () => {
    const file = await open('注意：内容\n')
    file.select('注', '：')
    await press('{Control>}b{/Control}')
    expect(await file.save()).toBe('**注意**：内容\n')
  })

  test('a footnote reference can be typed and saved', async () => {
    const file = await open('段落\n\n正文[^1]\n\n[^1]: note\n')
    file.select('段落')
    await press('[[', '^', '1', ']')
    expect(await file.save()).toBe('段落\\[^1]\n\n正文[^1]\n\n[^1]: note\n')
  })

  test('typing in a code block keeps the line that opens it', async () => {
    const text = 'x\n\n~~~js title="a.js" {1,3}\nconst a\\_b\n~~~\n'
    const file = await open(text)
    const line = document.querySelector('.mdr-editor-slot:not([hidden]) .cm-line')!
    await userEvent.click(line)
    await press('{End}', 'Q')
    expect(await file.save()).toBe(text.replace('a\\_b', 'a\\_bQ'))
  })

  test('deleting what stands above a table does not touch it', async () => {
    const table = '| a | b | c |\n|---|---|---|\n| 1 | 2 |\n| 3 | 4 |\n'
    const file = await open(`一\n\n二\n\n三\n\n四\n\n五\n\n${table}`)
    file.select('一', '五')
    await press('{Delete}')
    expect(await file.save()).toBe(table)
    file.select('c')
    await press('X')
    expect(await file.save()).toBe(table.replace('c', 'cX'))
  })
})
