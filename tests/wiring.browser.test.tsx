import { describe, expect, test } from 'vitest'
import { mountApp } from './mountApp'
import { askBeforeClose, openDropped } from '../src/app/wire'
import { ui } from '../src/state/ui'
import { closeDoc } from '../src/ui/actions'
import type { EditorHandle } from '../src/editor/createEditor'
import type { DocumentStore } from '../src/state/documents'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(30)
  }
}

const key = (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  window.dispatchEvent(e)
  return e
}

async function makeDirty(store: DocumentStore, editor: EditorHandle) {
  const view = editor.view()
  view.dispatch(view.state.tr.insertText('EDIT ', 1))
  await waitFor(() => store.current()?.dirty === true)
}

const dialogButton = (label: string) => {
  const all = [...document.querySelectorAll('.mdr-dialog-btn')] as HTMLElement[]
  const b = all.find((x) => x.textContent === label)
  if (!b) throw new Error(`no dialog button ${label}`)
  return b
}
const dialogShown = () => document.querySelector('.mdr-dialog') !== null

describe('keyboard shortcuts', () => {
  test('Ctrl+N opens an untitled document', async () => {
    const { store } = await mountApp({ markdown: 'x\n' })
    key({ code: 'KeyN', ctrlKey: true })
    await waitFor(() => store.snapshot().docs.length === 2)
    expect(store.current()!.name).toBe('未命名.md')
  })

  test('Ctrl+S saves the current document', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'keys.md' })
    await makeDirty(store, editor)
    key({ code: 'KeyS', ctrlKey: true })
    await waitFor(() => files.writes.length === 1)
    expect(files.text('D:\\test\\keys.md')).toBe('EDIT one\n')
    await waitFor(() => store.current()!.dirty === false)
  })

  test('panel shortcuts toggle their panel', async () => {
    await mountApp({ markdown: 'x\n' })
    key({ code: 'KeyP', ctrlKey: true })
    expect(ui.get().quickOpen).toBe(true)
    key({ code: 'KeyF', ctrlKey: true })
    expect(ui.get().findOpen).toBe(true)
    expect(ui.get().quickOpen).toBe(false)
    key({ code: 'KeyF', ctrlKey: true })
    expect(ui.get().findOpen).toBe(false)
    key({ code: 'Comma', ctrlKey: true })
    expect(ui.get().settingsOpen).toBe(true)
    key({ code: 'Comma', ctrlKey: true })
    expect(ui.get().settingsOpen).toBe(false)
    const collapsed = ui.get().sidebarCollapsed
    key({ code: 'Backslash', ctrlKey: true })
    expect(ui.get().sidebarCollapsed).toBe(!collapsed)
    key({ code: 'Backslash', ctrlKey: true })
    expect(ui.get().sidebarCollapsed).toBe(collapsed)
  })

  test('reload keys are swallowed so unsaved edits cannot be reloaded away', async () => {
    await mountApp({})
    expect(key({ code: 'F5' }).defaultPrevented).toBe(true)
    expect(key({ code: 'KeyR', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(key({ code: 'KeyA', ctrlKey: true }).defaultPrevented).toBe(false)
  })
})

describe('window title', () => {
  test('follows the current document and its unsaved mark', async () => {
    const { store, editor, host } = await mountApp({ markdown: 'one\n', name: 'title.md' })
    expect(host.titles[host.titles.length - 1]).toBe('title.md - MD Reader')
    await makeDirty(store, editor)
    expect(host.titles[host.titles.length - 1]).toBe('● title.md - MD Reader')
  })
})

describe('dropping onto the window', () => {
  test('markdown files open and a folder becomes the tree root', async () => {
    const { store, files, workspace } = await mountApp({})
    files.put('D:\\drop\\a.md', 'a\n')
    files.put('D:\\drop\\dir\\b.md', 'b\n')
    files.put('D:\\drop\\note.txt', 'n')
    await openDropped(['D:\\drop\\a.md', 'D:\\drop\\dir', 'D:\\drop\\note.txt'], {
      files,
      store,
      workspace,
    })
    await waitFor(() => store.snapshot().docs.some((d) => d.name === 'a.md'))
    expect(workspace.snapshot().root).toEqual({ path: 'D:\\drop\\dir', single: false })
    expect(ui.get().message).toBe('')
  })

  test('anything else opens nothing and says why', async () => {
    const { store, files, workspace } = await mountApp({})
    files.put('D:\\drop\\note.txt', 'n')
    const root = workspace.snapshot().root
    await openDropped(['D:\\drop\\note.txt'], { files, store, workspace })
    expect(store.snapshot().docs.length).toBe(0)
    expect(workspace.snapshot().root).toEqual(root)
    expect(ui.get().message).toBe('只能打开 .md、.markdown 文件或文件夹')
    ui.set({ message: '' })
  })
})

test('saving on document close keeps a newer edit open', async () => {
  const { store, editor, files } = await mountApp({ markdown: 'one\n' })
  await makeDirty(store, editor)
  const doc = store.current()!
  const write = files.writeFileIfUnchanged.bind(files)
  let release: (() => void) | undefined
  files.writeFileIfUnchanged = async (...args) => {
    await new Promise<void>((resolve) => { release = resolve })
    return write(...args)
  }
  const closing = closeDoc(doc)
  await waitFor(dialogShown)
  document.querySelector<HTMLButtonElement>('.mdr-dialog-btn.primary')!.click()
  await waitFor(() => !!release)
  await makeDirty(store, editor)
  release!()
  await closing
  expect(files.text(doc.path!)).toBe('EDIT one\n')
  expect(store.get(doc.id)?.dirty).toBe(true)
  expect(editor.getMarkdown()).toBe('EDIT EDIT one\n')
})

test('front matter is locked until the editor knows whether source mode is needed', async () => {
  const { store, editor, files } = await mountApp()
  const release = editor.holdFullLoads()
  const path = 'D:\\test\\pending.md'
  files.put(path, '---\ntitle: initial\n---\n' + 'a'.repeat(17000) + '\n\n[ref]: /abc\n')
  const doc = await store.open(path)
  if (!('id' in doc)) throw new Error('open failed')
  try {
    await waitFor(() => document.querySelector('.mdr-fm-text') !== null)
    const field = [...document.querySelectorAll<HTMLTextAreaElement>('.mdr-fm-text')].at(-1)!
    expect(store.get(doc.id)?.mode).toBe('pending')
    expect(field.readOnly).toBe(true)
  } finally {
    release()
  }
  await store.ready(doc.id)
  expect(store.get(doc.id)?.mode).toBe('source')
})

describe('closing the window with unsaved documents', () => {
  test('nothing unsaved: closes without asking', async () => {
    const { store } = await mountApp({ markdown: 'one\n', name: 'c0.md' })
    expect(await askBeforeClose(store)).toBe(true)
    expect(dialogShown()).toBe(false)
  })

  test('cancel keeps the window open and writes nothing', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'c1.md' })
    await makeDirty(store, editor)
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    dialogButton('取消').click()
    expect(await answer).toBe(false)
    expect(files.writes.length).toBe(0)
  })

  test('"不保存" closes without writing', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'c2.md' })
    await makeDirty(store, editor)
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    dialogButton('不保存').click()
    expect(await answer).toBe(true)
    expect(files.writes.length).toBe(0)
  })

  test('"保存全部" writes the document, then closes', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'c3.md' })
    await makeDirty(store, editor)
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    dialogButton('保存全部').click()
    expect(await answer).toBe(true)
    expect(files.text('D:\\test\\c3.md')).toBe('EDIT one\n')
  })

  test('a failed save keeps the window open', async () => {
    const { store, files, editor } = await mountApp({ markdown: 'one\n', name: 'c4.md' })
    await makeDirty(store, editor)
    files.failWrites = true
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    dialogButton('保存全部').click()
    expect(await answer).toBe(false)
    expect(store.current()!.dirty).toBe(true)
  })
})
