import { afterEach, describe, expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mockIPC } from '@tauri-apps/api/mocks'
import { mountApp } from './mountApp'
import { askBeforeClose, openDropped } from '../src/app/wire'
import { ui } from '../src/state/ui'
import { closeDoc, openFiles } from '../src/ui/actions'
import { confirmDialog } from '../src/ui/Dialog'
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

// what has been closed fades out for a moment, which does not count
const dialogButton = (label: string) => {
  const all = [...document.querySelectorAll(':not(.mdr-leaving) > .mdr-dialog .mdr-dialog-btn')] as HTMLElement[]
  const b = all.find((x) => x.textContent === label)
  if (!b) throw new Error(`no dialog button ${label}`)
  return b
}
const dialogShown = () => document.querySelector(':not(.mdr-leaving) > .mdr-dialog') !== null
const dialogs = () => document.querySelectorAll(':not(.mdr-leaving) > [role=alertdialog]').length
const shellInert = () => [...document.querySelectorAll<HTMLElement>('.mdr-shell')].at(-1)!.inert
const inDocument = (editor: EditorHandle) => editor.view().hasFocus()

afterEach(() => {
  ui.set({ quickOpen: false, settingsOpen: false, findOpen: false })
  // the next app must be the only one on the page
  document.querySelectorAll('#root').forEach((r) => r.remove())
})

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

  test('a key that is held down stays ours, but acts only once', async () => {
    await mountApp({ markdown: 'x\n' })
    for (const init of [{ code: 'F5' }, { code: 'KeyR', ctrlKey: true }, { code: 'KeyP', ctrlKey: true }]) {
      expect(key({ ...init, repeat: true }).defaultPrevented, init.code).toBe(true)
    }
    expect(ui.get().quickOpen).toBe(false)
  })
})

describe('shortcuts behind a dialog or the settings', () => {
  test('a confirm dialog blocks them all', async () => {
    const { store, editor, files } = await mountApp({ markdown: 'one\n', name: 'm1.md' })
    await makeDirty(store, editor)
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    const before = ui.get()
    for (const code of ['KeyN', 'KeyP', 'KeyF', 'KeyS', 'Comma', 'Backslash']) {
      // still ours: Ctrl+P must not fall through to the browser's own
      expect(key({ code, ctrlKey: true }).defaultPrevented).toBe(true)
    }
    expect(key({ code: 'F5' }).defaultPrevented).toBe(true)
    await sleep(100)
    expect(store.snapshot().docs.length).toBe(1)
    expect(files.writes.length).toBe(0)
    expect(ui.get()).toBe(before)
    dialogButton('取消').click()
    expect(await answer).toBe(false)
  })

  test('the settings leave only the shortcut that closes them', async () => {
    const { store } = await mountApp({ markdown: 'one\n' })
    key({ code: 'KeyP', ctrlKey: true })
    key({ code: 'Comma', ctrlKey: true })
    // quick open would keep the keyboard under the settings
    expect(ui.get()).toMatchObject({ settingsOpen: true, quickOpen: false })
    key({ code: 'KeyP', ctrlKey: true })
    key({ code: 'KeyN', ctrlKey: true })
    expect(ui.get().quickOpen).toBe(false)
    expect(store.snapshot().docs.length).toBe(1)
    key({ code: 'Comma', ctrlKey: true })
    expect(ui.get().settingsOpen).toBe(false)
  })
})

describe('keyboard focus', () => {
  test('a cancelled dialog gives it back to the document', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n', name: 'f1.md' })
    await makeDirty(store, editor)
    editor.view().focus()
    const answer = askBeforeClose(store)
    await waitFor(() => document.activeElement?.textContent === '保存全部')
    await userEvent.keyboard('{Escape}')
    expect(await answer).toBe(false)
    await userEvent.keyboard('zz')
    expect(editor.getMarkdown()).toContain('zz')
  })

  test('a cancelled dialog gives it back to the field that had it', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n', name: 'f2.md' })
    await makeDirty(store, editor)
    key({ code: 'KeyF', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-find-input')
    const answer = askBeforeClose(store)
    await waitFor(() => document.activeElement?.textContent === '保存全部')
    await userEvent.keyboard('{Escape}')
    expect(await answer).toBe(false)
    // the find bar is behind the dialog: the same Escape must not close it
    expect(ui.get().findOpen).toBe(true)
    expect(document.activeElement?.className).toBe('mdr-find-input')
  })

  test('leaving quick open gives it back, in either mode', async () => {
    const { store, editor, files } = await mountApp({ markdown: 'one\n' })
    const leave = {
      escape: () => userEvent.keyboard('{Escape}'),
      again: async () => void key({ code: 'KeyP', ctrlKey: true }),
      outside: () =>
        userEvent.click(document.querySelector('.mdr-overlay')!, { position: { x: 5, y: 300 } }),
    }
    const shut = async (how: () => Promise<void>) => {
      key({ code: 'KeyP', ctrlKey: true })
      await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
      await how()
      await waitFor(() => document.querySelector('.mdr-quickopen') === null)
      await sleep(50)
    }
    for (const how of Object.values(leave)) {
      editor.view().focus()
      await shut(how)
      expect(inDocument(editor)).toBe(true)
    }
    files.put('D:\\test\\src.md', '[r]: /u "t"\n\nx\n')
    const r = await store.open('D:\\test\\src.md')
    if (!('id' in r)) throw new Error('open failed')
    await store.ready(r.id)
    expect(store.current()!.mode).toBe('source')
    await waitFor(() => document.querySelector('textarea.mdr-source') !== null)
    for (const how of Object.values(leave)) {
      await shut(how)
      expect(document.activeElement?.className).toContain('mdr-source')
    }
  })

  test('the find bar keeps it when it takes the place of quick open', async () => {
    await mountApp({ markdown: 'one\n' })
    key({ code: 'KeyP', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
    key({ code: 'KeyF', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-find-input')
    await sleep(50)
    expect(document.activeElement?.className).toBe('mdr-find-input')
  })

  test('Ctrl+N: what is typed next goes into the new document', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n' })
    editor.view().focus()
    key({ code: 'KeyN', ctrlKey: true })
    await store.ready(store.current()!.id)
    await waitFor(() => inDocument(editor))
    await userEvent.keyboard('new')
    expect(editor.getMarkdown()).toBe('new\n')
  })

  test('quick open with Enter: the caret is in the document it opened', async () => {
    const { store, editor, files, workspace } = await mountApp({ markdown: 'one\n', name: 'first.md' })
    files.put('D:\\test\\other.md', 'x\n')
    files.put('D:\\test\\plain.md', '[r]: /u "t"\n\nx\n')
    await workspace.openFolder('D:\\test')
    const pick = async (name: string) => {
      key({ code: 'KeyP', ctrlKey: true })
      await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
      await userEvent.keyboard(name)
      await waitFor(() => document.querySelector('.mdr-quickrow.sel')?.textContent?.startsWith(name) === true)
      await userEvent.keyboard('{Enter}')
      await waitFor(() => store.current()?.name === name)
    }
    editor.view().focus()
    await pick('other.md') // from the disk
    await waitFor(() => inDocument(editor))
    await pick('first.md') // open already
    await waitFor(() => inDocument(editor))
    await pick('plain.md') // shown as source
    await waitFor(() => document.activeElement?.className.includes('mdr-source') === true)
  })

  test('Ctrl+O: the caret is in the document that was picked', async () => {
    const { store, editor, files } = await mountApp({ markdown: 'one\n' })
    files.put('D:\\test\\picked.md', 'x\n')
    let answer: string[] | null = null
    mockIPC((cmd) => (cmd === 'plugin:dialog|open' ? answer : null))
    key({ code: 'KeyF', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-find-input')
    key({ code: 'KeyO', ctrlKey: true })
    await sleep(100)
    expect(document.activeElement?.className).toBe('mdr-find-input') // cancelled
    answer = ['D:\\test\\picked.md']
    key({ code: 'KeyO', ctrlKey: true })
    await waitFor(() => store.current()?.name === 'picked.md')
    await waitFor(() => inDocument(editor))
  })

  test('the button of the empty window does the same as Ctrl+O', async () => {
    const { store, editor, files } = await mountApp()
    files.put('D:\\test\\picked.md', 'x\n')
    mockIPC((cmd) => (cmd === 'plugin:dialog|open' ? ['D:\\test\\picked.md'] : null))
    const button = [...document.querySelectorAll('.mdr-empty-action')].find((b) => b.textContent!.includes('打开文件'))!
    await userEvent.click(button)
    await waitFor(() => store.current()?.name === 'picked.md')
    await waitFor(() => inDocument(editor))
  })

  test('a click in the sidebar: the caret is in the document that was clicked', async () => {
    const { store, editor, files, workspace } = await mountApp({ markdown: 'one\n', name: 'first.md' })
    files.put('D:\\test\\other.md', 'x\n')
    await workspace.openFolder('D:\\test')
    const row = (section: string, name: string) =>
      [...document.querySelectorAll<HTMLElement>(`${section} .mdr-row`)].filter(
        (r) => r.querySelector('.name')?.textContent === name,
      )
    await waitFor(() => row('.mdr-sidebar', 'other.md').length === 1)
    await userEvent.click(row('.mdr-sidebar', 'other.md')[0]) // in the folder tree
    await waitFor(() => store.current()?.name === 'other.md')
    await waitFor(() => inDocument(editor))
    await userEvent.click(row('.mdr-sidebar', 'first.md')[0]) // in the opened list
    await waitFor(() => store.current()?.name === 'first.md')
    await waitFor(() => inDocument(editor))
  })

  test('a field the user moved to meanwhile keeps it', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n' })
    editor.view().focus()
    key({ code: 'KeyN', ctrlKey: true })
    key({ code: 'KeyF', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-find-input')
    await store.ready(store.current()!.id)
    await sleep(100)
    expect(document.activeElement?.className).toBe('mdr-find-input')
  })

  test('a field that is typed in while the document loads keeps it', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n' })
    editor.view().focus()
    key({ code: 'KeyF', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-find-input')
    const ready = store.ready
    let release = () => {}
    store.ready = async (id) => {
      await new Promise<void>((r) => (release = r))
      return ready(id)
    }
    key({ code: 'KeyN', ctrlKey: true })
    await userEvent.keyboard('ab')
    release()
    await sleep(100)
    await userEvent.keyboard('cd')
    expect(document.querySelector<HTMLInputElement>('.mdr-find-input')!.value).toBe('abcd')
    expect(editor.getMarkdown()).toBe('')
    // but what is typed before the document can take it does not keep it out
    document.querySelector<HTMLInputElement>('.mdr-find-input')!.blur()
    key({ code: 'KeyN', ctrlKey: true })
    await userEvent.keyboard('x')
    release()
    await waitFor(() => inDocument(editor))
  })

  describe('a file that takes long to read', () => {
    /** chooses slow.md with quick open; its text arrives with release() */
    async function chooseSlow() {
      const app = await mountApp({ markdown: 'one\n', name: 'first.md' })
      const { files, editor, store } = app
      files.put('D:\\test\\slow.md', 'slow text\n')
      await app.workspace.openFolder('D:\\test')
      let arrive!: () => void
      const gate = new Promise<void>((r) => (arrive = r))
      const read = files.readFile.bind(files)
      files.readFile = (p) => (p.endsWith('slow.md') ? gate.then(() => read(p)) : read(p))
      editor.view().focus()
      key({ code: 'KeyP', ctrlKey: true })
      await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
      await userEvent.keyboard('slow')
      await waitFor(() => document.querySelector('.mdr-quickrow.sel')?.textContent?.startsWith('slow') === true)
      await userEvent.keyboard('{Enter}')
      await waitFor(() => document.querySelector('.mdr-quickopen') === null)
      await sleep(50)
      const release = async () => {
        arrive()
        await waitFor(() => store.current()?.name === 'slow.md')
        await store.ready(store.current()!.id)
        await sleep(100)
      }
      return { ...app, release }
    }

    test('gets the keyboard when the user has waited for it', async () => {
      const { editor, release } = await chooseSlow()
      await release()
      expect(inDocument(editor)).toBe(true)
    })

    test.each([
      ['KeyF', 'mdr-find-input'],
      ['KeyP', 'mdr-quickopen-input'],
    ])('leaves it in a field the user has moved to: %s', async (code, field) => {
      const { store, editor, release } = await chooseSlow()
      key({ code, ctrlKey: true })
      await waitFor(() => document.activeElement?.className === field)
      await userEvent.keyboard('ab')
      await release()
      await userEvent.keyboard('cd')
      expect((document.activeElement as HTMLInputElement).value).toBe('abcd')
      expect(editor.getMarkdown()).toBe('slow text\n')
      expect(store.current()!.dirty).toBe(false)
    })

    test('does not get what the user goes on typing in the document before it', async () => {
      const { store, editor, release } = await chooseSlow()
      await userEvent.keyboard('aa')
      await release()
      await userEvent.keyboard('bb')
      expect(editor.getMarkdown()).toBe('slow text\n')
      expect(store.current()!.dirty).toBe(false)
    })
  })

  test.each(['KeyN', 'KeyO'])('a document opened over quick open takes its place: %s', async (code) => {
    const { store, editor, files } = await mountApp({ markdown: 'one\n' })
    files.put('D:\\test\\picked.md', '\n')
    mockIPC((cmd) => (cmd === 'plugin:dialog|open' ? ['D:\\test\\picked.md'] : null))
    key({ code: 'KeyP', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
    key({ code, ctrlKey: true })
    await waitFor(() => store.snapshot().docs.length === 2)
    await store.ready(store.current()!.id)
    await waitFor(() => inDocument(editor))
    expect(document.querySelector(':not(.mdr-leaving) > .mdr-quickopen')).toBeNull()
    await userEvent.keyboard('note')
    expect(editor.getMarkdown()).toBe('note\n')
  })

  test('a click on an empty part of quick open leaves it in the search field', async () => {
    await mountApp({ markdown: 'one\n' })
    key({ code: 'KeyP', ctrlKey: true })
    await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
    await userEvent.keyboard('zzzz')
    await waitFor(() => document.querySelector('.mdr-quickopen-empty') !== null)
    await userEvent.click(document.querySelector('.mdr-quickopen-empty')!)
    await userEvent.keyboard('y')
    const field = document.querySelector<HTMLInputElement>('.mdr-quickopen-input')!
    expect(field.value).toBe('zzzzy')
    // the caret can still be set with the mouse
    await userEvent.click(field, { position: { x: 15, y: 20 } })
    expect(field.selectionStart).toBe(0)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => document.querySelector('.mdr-quickopen') === null)
  })

  test('leaving quick open gives it back to the properties field', async () => {
    const { store, editor, workspace } = await mountApp({ markdown: '---\nt: 1\n---\n\none\n', name: 'fm.md' })
    await workspace.openFolder('D:\\test')
    const field = () => [...document.querySelectorAll<HTMLElement>('.mdr-fm-text')].at(-1)!
    const search = async () => {
      field().focus()
      key({ code: 'KeyP', ctrlKey: true })
      await waitFor(() => document.activeElement?.className === 'mdr-quickopen-input')
    }
    await search()
    await userEvent.keyboard('{Escape}')
    await sleep(50)
    expect(document.activeElement).toBe(field())
    // but not when a document was chosen, even if it is the same one
    await search()
    await userEvent.keyboard('fm.md{Enter}')
    await waitFor(() => inDocument(editor))
    await sleep(50)
    expect(inDocument(editor)).toBe(true)
    expect(store.snapshot().docs.length).toBe(1)
  })

  test('a code block keeps its caret and its selection while something else is open', async () => {
    await page.viewport(1000, 700)
    const { store, editor } = await mountApp({
      markdown: 'before\n\n```ts\nconst aaa = 1\nconst bbb = 2\n```\n\nafter\n',
    })
    const line = () => document.querySelectorAll('.mdr-editor-slot:not([hidden]) .cm-line')[1]
    await waitFor(() => line() !== undefined)
    const focused = (sel: string) => () => document.activeElement?.matches(sel) === true
    const settings = focused('.mdr-settings')
    const visits: Record<string, () => Promise<unknown>> = {
      gear: async () => {
        await userEvent.click(document.querySelector('.mdr-gear')!)
        await waitFor(settings)
        await userEvent.keyboard('{Escape}')
      },
      shortcut: async () => {
        key({ code: 'Comma', ctrlKey: true })
        await waitFor(settings)
        key({ code: 'Comma', ctrlKey: true })
      },
      'quick open': async () => {
        key({ code: 'KeyP', ctrlKey: true })
        await waitFor(focused('.mdr-quickopen-input'))
        await userEvent.keyboard('{Escape}')
      },
      'quick open, then the settings': async () => {
        key({ code: 'KeyP', ctrlKey: true })
        await waitFor(focused('.mdr-quickopen-input'))
        key({ code: 'Comma', ctrlKey: true })
        await waitFor(settings)
        await userEvent.keyboard('{Escape}')
      },
      dialog: async () => {
        const answer = askBeforeClose(store)
        await waitFor(focused('.mdr-dialog-btn.primary'))
        await userEvent.keyboard('{Escape}')
        await answer
      },
    }
    await makeDirty(store, editor)
    for (const [name, visit] of Object.entries(visits)) {
      for (const [keys, text] of [
        ['{End}', 'const bbb = 2Y'],
        ['{End}{Shift>}{Home}{/Shift}', 'Y'],
      ]) {
        await userEvent.click(line())
        await userEvent.keyboard(keys)
        await visit()
        await sleep(100)
        await userEvent.keyboard('Y')
        await waitFor(() => line().textContent!.includes('Y'))
        expect(line().textContent, `${name} ${keys}`).toBe(text)
        await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}const bbb = 2')
      }
    }
  })
})

test('a document saved under a new name shows up in the folder tree', async () => {
  const { store, files, workspace } = await mountApp({})
  files.put('D:\\saveas\\a.md', 'x\n')
  await workspace.openFolder('D:\\saveas')
  const d = store.newUntitled()
  await store.ready(d.id)
  await store.saveAs(d.id, 'D:\\saveas\\new.md')
  const listed = () => {
    const state = workspace.snapshot().dirs.get('d:\\saveas')?.state
    return Array.isArray(state) ? state.map((e) => e.name) : []
  }
  await waitFor(() => listed().includes('new.md'), 2000)
})

test('a document that gets another path has its images resolved again', async () => {
  const { store, editor } = await mountApp({})
  const setResolver = vi.spyOn(editor, 'setResolver')
  const d = store.newUntitled()
  await store.ready(d.id)
  expect(setResolver).not.toHaveBeenCalled()
  await store.saveAs(d.id, 'D:\\pics\\new.md')
  await waitFor(() => setResolver.mock.calls.length > 0, 2000)
  expect(setResolver.mock.calls[0][0](d.id, 'a.png')).toBe('asset://localhost/D:\\pics\\a.png')
})

test('files that arrive behind the one in front are recent files too, below it', async () => {
  const { files, workspace } = await mountApp({})
  files.put('D:\\recent\\a.md', 'a\n')
  files.put('D:\\recent\\b.md', 'b\n')
  const read = files.readFile.bind(files)
  files.readFile = async (p) => {
    if (p.endsWith('a.md')) await sleep(100)
    return read(p)
  }
  await openFiles(['D:\\recent\\a.md', 'D:\\recent\\b.md'])
  expect(workspace.snapshot().recents).toEqual(['D:\\recent\\b.md', 'D:\\recent\\a.md'])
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
    await openDropped(['D:\\drop\\note.txt'], { files, workspace })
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

  test('asking again while the question is open does not ask twice', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n', name: 'c5.md' })
    await makeDirty(store, editor)
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    expect(await askBeforeClose(store)).toBe(false)
    expect(dialogs()).toBe(1)
    dialogButton('取消').click()
    expect(await answer).toBe(false)
    // and neither the question before nor open settings stand in the way
    ui.set({ settingsOpen: true })
    const next = askBeforeClose(store)
    await waitFor(() => dialogs() === 1)
    dialogButton('不保存').click()
    expect(await next).toBe(true)
  })

  test('asking again while a place to save is being picked does not ask twice', async () => {
    const { store, editor } = await mountApp({})
    await store.ready(store.newUntitled().id)
    await makeDirty(store, editor)
    let pick: ((path: string | null) => void) | undefined
    mockIPC((cmd) =>
      cmd === 'plugin:dialog|save' ? new Promise((resolve) => { pick = resolve }) : null,
    )
    const answer = askBeforeClose(store)
    await waitFor(dialogShown)
    dialogButton('保存全部').click()
    await waitFor(() => pick !== undefined)
    expect(await askBeforeClose(store)).toBe(false)
    expect(dialogShown()).toBe(false)
    pick!(null)
    expect(await answer).toBe(false)

    // the same picker, opened with Ctrl+S
    pick = undefined
    key({ code: 'KeyS', ctrlKey: true })
    await waitFor(() => pick !== undefined)
    expect(await askBeforeClose(store)).toBe(false)
    expect(dialogShown()).toBe(false)
    pick!(null)
  })

  test('the question names the folder when another open file has the same name', async () => {
    const { store, editor, files } = await mountApp({ markdown: 'one\n', name: 'CLAUDE.md' })
    files.put('D:\\work\\CLAUDE.md', 'two\n')
    const other = await store.open('D:\\work\\CLAUDE.md')
    if (!('id' in other)) throw new Error('open failed')
    await store.ready(other.id)
    await makeDirty(store, editor)
    const title = async (answer: Promise<unknown>) => {
      await waitFor(dialogShown)
      const text = document.querySelector('.mdr-dialog-title')!.textContent
      dialogButton('取消').click()
      await answer
      return text
    }
    expect(await title(askBeforeClose(store))).toBe('“CLAUDE.md（work）”还没保存')
  })

  test('of two dialogs only the top one answers Escape', async () => {
    const { store, editor } = await mountApp({ markdown: 'one\n', name: 'c6.md' })
    editor.view().focus()
    const ask = (title: string) => confirmDialog({ title, text: '', primary: '好', secondary: '不' })
    const lower = ask('下面')
    await waitFor(() => document.activeElement?.textContent === '好')
    const upper = ask('上面')
    await waitFor(() => document.activeElement?.closest('[aria-label=上面]') != null)
    await userEvent.keyboard('{Escape}')
    expect(await upper).toBe('cancel')
    expect(dialogs()).toBe(1)
    expect(shellInert()).toBe(true)
    // the keyboard is in the remaining dialog
    await userEvent.keyboard('{Enter}')
    expect(await lower).toBe('primary')
    expect(shellInert()).toBe(false)
    expect(inDocument(editor)).toBe(true)
    void store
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
