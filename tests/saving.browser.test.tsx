import { afterEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mockIPC } from '@tauri-apps/api/mocks'
import { mountApp } from './mountApp'
import { ui } from '../src/state/ui'
import { closeDoc, openViaDialog, saveCurrentDoc } from '../src/ui/actions'

type App = Awaited<ReturnType<typeof mountApp>>

async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 30))
  }
}

/** answers the system's file dialogs; returns the paths that "save" proposed */
function fileDialog(answer: { save?: string | null; open?: string[] }): string[] {
  const proposed: string[] = []
  mockIPC((cmd, args) => {
    const a = args as { paths: string[]; options: { defaultPath: string } }
    if (cmd === 'plugin:path|join') return a.paths.join('\\')
    if (cmd === 'plugin:dialog|open') return answer.open ?? null
    if (cmd !== 'plugin:dialog|save') return null
    proposed.push(a.options.defaultPath)
    return answer.save ?? null
  })
  return proposed
}

async function openDoc({ store, files }: App, path: string, text: string | Uint8Array) {
  files.put(path, text)
  const r = await store.open(path)
  if (!('id' in r)) throw new Error('open failed')
  await store.ready(r.id)
  return r.id
}

async function edit({ store, editor }: App) {
  const view = editor.view()
  view.dispatch(view.state.tr.insertText('EDIT ', 1))
  await waitFor(() => store.current()!.dirty)
}

const banners = () => [...document.querySelectorAll('.mdr-banner-text')].map((e) => e.textContent)
/** not in the picture of a dialog that is just fading out, as the test before may leave one */
const button = (label: string) =>
  [
    ...document.querySelectorAll<HTMLElement>(
      '.mdr-banner-btn, :not(.mdr-leaving) > .mdr-dialog .mdr-dialog-btn',
    ),
  ].find((b) => b.textContent === label)
const press = async (label: string) => {
  await waitFor(() => button(label) !== undefined)
  button(label)!.click()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const scroller = () => document.querySelector<HTMLElement>('.mdr-scroll')!
const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `Paragraph ${i} lorem ipsum dolor sit amet.`).join('\n\n') + '\n'
/** the text that has the keyboard, null when nothing or something else has it */
const typingIn = () => document.activeElement?.closest('.ProseMirror, .mdr-source')?.textContent ?? null

afterEach(() => {
  ui.set({ message: '' })
  document.querySelectorAll('#root').forEach((r) => r.remove())
})

describe('a save that fails', () => {
  test('while closing a document in the background: it comes to the front and says why', async () => {
    const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
    const a = app.store.current()!
    await edit(app)
    await openDoc(app, 'D:\\test\\b.md', 'b\n')
    app.files.put(a.path!, 'changed elsewhere\n')
    const closing = closeDoc(app.store.get(a.id)!)
    await press('保存')
    await closing
    expect(app.store.current()!.id).toBe(a.id)
    await waitFor(() => banners().includes('文件已被其他程序修改'))
  })

  test('a cancelled file dialog while closing is no failure and switches nothing', async () => {
    const app = await mountApp()
    const untitled = app.store.newUntitled()
    await app.store.ready(untitled.id)
    await edit(app)
    const b = await openDoc(app, 'D:\\test\\b.md', 'b\n')
    const proposed = fileDialog({ save: null })
    const closing = closeDoc(app.store.get(untitled.id)!)
    await press('保存')
    await closing
    expect(proposed.length).toBe(1)
    expect(app.store.current()!.id).toBe(b)
    expect(app.store.get(untitled.id)!.dirty).toBe(true)
    expect(banners()).toEqual([])
  })

  test('the folder is gone: the second Ctrl+S asks for a place', async () => {
    const app = await mountApp()
    await openDoc(app, 'D:\\kept\\b.md', 'b\n')
    const id = await openDoc(app, 'D:\\gone\\a.md', 'one\n')
    await edit(app)
    app.files.remove('D:\\gone\\a.md')
    app.files.goneDirs.push('D:\\gone')
    const proposed = fileDialog({ save: 'D:\\kept\\a.md' })
    await saveCurrentDoc()
    await waitFor(() => banners().length === 1)
    expect(banners()[0]).toContain('文件已被删除或移动')
    expect(proposed).toEqual([])
    await saveCurrentDoc()
    // not the folder that is gone
    expect(proposed).toEqual(['D:\\kept\\a.md'])
    expect(app.files.text('D:\\kept\\a.md')).toBe('EDIT one\n')
    expect(app.store.get(id)).toMatchObject({ path: 'D:\\kept\\a.md', dirty: false })
    await waitFor(() => banners().length === 0)
  })

  test('for another reason: its banner offers to save elsewhere', async () => {
    const app = await mountApp()
    await openDoc(app, 'D:\\other\\b.md', 'b\n')
    await openDoc(app, 'D:\\full\\a.md', 'one\n')
    await app.workspace.openFolder('D:\\other')
    await edit(app)
    const write = app.files.writeFileIfUnchanged
    app.files.writeFileIfUnchanged = async () => {
      throw new Error('磁盘空间不足')
    }
    await saveCurrentDoc()
    app.files.writeFileIfUnchanged = write
    await waitFor(() => banners().includes('保存失败：磁盘空间不足'))
    const proposed = fileDialog({ save: 'D:\\other\\c.md' })
    await press('另存为…')
    await waitFor(() => banners().length === 0)
    expect(proposed).toEqual(['D:\\full\\a.md'])
    expect(app.files.text('D:\\other\\c.md')).toBe('EDIT one\n')
    // and the folder tree shows the new file
    const inTree = () =>
      app.workspace.snapshot().dirs.get('d:\\other')?.state as { name: string }[] | undefined
    await waitFor(() => inTree()?.some((e) => e.name === 'c.md') === true)
  })

  test('after another document has been brought to the front: a message says so', async () => {
    const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
    await edit(app)
    let refuse!: (e: Error) => void
    app.files.writeFileIfUnchanged = () => new Promise((_, no) => { refuse = no })
    const saving = saveCurrentDoc()
    await waitFor(() => refuse !== undefined)
    const b = await openDoc(app, 'D:\\test\\b.md', 'b\n')
    refuse(new Error('io fail'))
    await saving
    expect(app.store.current()!.id).toBe(b)
    await waitFor(() => banners().some((t) => t!.includes('“a.md”')))
  })

  test('after its document has been closed: nobody is asked to look at it', async () => {
    const app = await mountApp({ markdown: 'b\n', name: 'b.md' })
    const a = await openDoc(app, 'D:\\test\\a.md', 'one\n')
    await edit(app)
    let refuse!: (e: Error) => void
    app.files.writeFileIfUnchanged = () => new Promise((_, no) => { refuse = no })
    const saving = saveCurrentDoc()
    await waitFor(() => refuse !== undefined)
    const closing = closeDoc(app.store.get(a)!)
    await press('不保存')
    await closing
    refuse(new Error('io fail'))
    await saving
    expect(ui.get().message).toBe('')
  })
})

describe('changes by another program', () => {
  test('a slow load the user asked for leaves the document in front where it is', async () => {
    await page.viewport(1200, 800)
    const app = await mountApp()
    const b = await openDoc(app, 'D:\\test\\b.md', paragraphs(300))
    scroller().scrollTop = 300
    await sleep(50)
    const a = await openDoc(app, 'D:\\test\\a.md', paragraphs(300))
    await edit(app)
    app.files.put('D:\\test\\a.md', 'theirs\n\n' + paragraphs(300))
    app.files.fireChanged('D:\\test\\a.md', 'modified')
    const read = app.files.readFile.bind(app.files)
    let go: (() => void) | undefined
    app.files.readFile = async (p) => {
      await new Promise<void>((r) => { go = r })
      return read(p)
    }
    await press('载入磁盘版本')
    await waitFor(() => go !== undefined)
    app.store.activate(b)
    await sleep(50)
    go!()
    await waitFor(() => app.store.get(a)!.loadVersion === 1)
    await sleep(100)
    expect(scroller().scrollTop).toBe(300)
  })

  test('a document reloaded behind another one keeps its reading position', async () => {
    await page.viewport(1200, 800)
    const app = await mountApp()
    const path = 'D:\\test\\a.md'
    const a = await openDoc(app, path, paragraphs(300))
    scroller().scrollTop = 4000
    await sleep(50)
    await openDoc(app, 'D:\\test\\b.md', 'b\n')
    app.files.put(path, paragraphs(300) + '\nmore\n')
    app.files.fireChanged(path, 'modified')
    await waitFor(() => app.store.get(a)!.loadVersion === 1)
    app.store.activate(a)
    await app.store.ready(a)
    await sleep(50)
    expect(scroller().scrollTop).toBe(4000)
    expect(app.editor.getMarkdown()).toBe(paragraphs(300) + '\nmore\n')
  })

  test('a deleted file that can only be viewed: no promise that Ctrl+S brings it back', async () => {
    const app = await mountApp()
    const path = 'D:\\test\\gbk.md'
    await openDoc(app, path, new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0x0a]))
    app.files.remove(path)
    app.files.fireChanged(path, 'removed')
    await waitFor(() => banners().length === 2)
    expect(banners()[0]).toBe('文件已被删除或移动')
  })
})

describe('the keyboard stays in the text', () => {
  test('after a button of a banner has been clicked', async () => {
    const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
    app.editor.view().focus()
    await edit(app)
    app.files.put('D:\\test\\a.md', 'theirs\n')
    app.files.fireChanged('D:\\test\\a.md', 'modified')
    await waitFor(() => button('保留我的修改') !== undefined)
    await userEvent.click(button('保留我的修改')!)
    await waitFor(() => banners().length === 0)
    expect(typingIn()).toBe('EDIT one')
  })

  test('after a document has been closed, the shown one or another', async () => {
    await page.viewport(1200, 800)
    const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
    await openDoc(app, 'D:\\test\\b.md', 'two\n')
    await openDoc(app, 'D:\\test\\c.md', '[x]: /url\n\nthree\n')
    await openDoc(app, 'D:\\test\\d.md', 'four\n')
    const close = async (name: string) => {
      const cross = document.querySelector(`[aria-label="关闭 ${name}"]`)!
      await userEvent.hover(cross.parentElement!)
      await userEvent.click(cross)
    }
    await close('a.md')
    await waitFor(() => typingIn() === 'four')
    // to one that is shown as source
    await close('d.md')
    await waitFor(() => typingIn()?.includes('three') === true)
    await close('c.md')
    await waitFor(() => typingIn() === 'two')
  })
})

test('files from the file dialog do not come in front of what was chosen after them', async () => {
  const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
  const a = app.store.current()!.id
  app.files.put('D:\\test\\x.md', 'x\n')
  app.files.put('D:\\test\\y.md', 'y\n')
  const read = app.files.readFile.bind(app.files)
  let go!: () => void
  const wait = new Promise<void>((r) => { go = r })
  app.files.readFile = async (p) => {
    await wait
    return read(p)
  }
  fileDialog({ open: ['D:\\test\\x.md', 'D:\\test\\y.md'] })
  const opening = openViaDialog()
  await new Promise((r) => setTimeout(r, 50))
  app.store.activate(a)
  go()
  await opening
  expect(app.store.current()!.id).toBe(a)
  expect(app.store.snapshot().docs.map((d) => d.name)).toEqual(['a.md', 'x.md', 'y.md'])
})

test('messages: a new open clears the old one, a failure among several stays until closed', async () => {
  await page.viewport(1200, 800)
  const app = await mountApp({ markdown: 'one\n', name: 'a.md' })
  app.files.put('D:\\test\\ok.md', 'ok\n')
  ui.set({ message: '旧消息' })
  fileDialog({})
  await openViaDialog()
  expect(ui.get().message).toBe('旧消息')
  fileDialog({ open: ['D:\\test\\ok.md'] })
  await openViaDialog()
  expect(ui.get().message).toBe('')
  fileDialog({ open: ['D:\\test\\none.md', 'D:\\test\\ok.md'] })
  await openViaDialog()
  await waitFor(() => banners().length === 1)
  expect(banners()).toEqual(['无法打开“none.md”：文件不存在'])
  await press('关闭')
  await waitFor(() => banners().length === 0)
  // one message for all of them
  app.files.put('D:\\test\\big.md', 'x'.repeat(5 * 1024 * 1024 + 1))
  fileDialog({ open: ['D:\\test\\big.md', 'D:\\test\\none.md', 'D:\\test\\ok.md'] })
  await openViaDialog()
  await waitFor(() => banners().length === 1)
  expect(banners()).toEqual(['“big.md”超过 5MB，无法打开；无法打开“none.md”：文件不存在'])
})
