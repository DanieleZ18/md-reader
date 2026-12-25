import { afterEach, expect, test, vi } from 'vitest'
import { mockConvertFileSrc, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import type { Settings } from '../src/state/themes'
import { ui } from '../src/state/ui'
import type { Session } from '../src/state/workspace'

// Starts the real main.tsx on a mocked backend, once per test.

const NAS = '//nas/docs'
const TODAY = 'C:/notes/today.md'
const OLD = 'C:/notes/old.md'

const until = (check: () => unknown) =>
  vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 8000, interval: 20 })
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

function reply(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  const buf = new ArrayBuffer(16 + bytes.length)
  const view = new DataView(buf)
  view.setFloat64(0, 1000, true)
  view.setBigUint64(8, BigInt(bytes.length), true)
  new Uint8Array(buf, 16).set(bytes)
  return buf
}

let boots = 0

async function boot(o: {
  startup?: string[]
  session?: Partial<Session>
  files?: Record<string, string>
  /** a path below which nothing is answered before answer() */
  silent?: string
  /** if only these commands are not */
  silentTo?: string[]
  /** commands that are not answered before answer(), whatever they are about */
  held?: string[]
  settings?: Partial<Settings>
  /** what the page of the app that this one replaces had saved last */
  handedOver?: Partial<Session>
}) {
  const key = `boot${++boots}`
  if (o.settings) localStorage.setItem(`mdr.settings.${key}`, JSON.stringify(o.settings))
  const files: Record<string, string> = { [TODAY]: '# Today\n\nhello\n', [OLD]: '# Old\n', ...o.files }
  const none: Session = { v: 1, root: null, current: null, recents: [], expanded: [] }
  if (o.session) localStorage.setItem(`mdr.session.${key}`, JSON.stringify({ ...none, ...o.session }))
  let answer!: () => void
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const queue = o.startup ?? []
  const calls: { cmd: string; args: Record<string, unknown> }[] = []
  const listeners: Record<string, number[]> = {}
  /** what was on screen when the page asked for the window to be shown */
  let firstFrame: { doc: string; tree: string } | null = null

  const backend = (cmd: string, args: Record<string, unknown>) => {
    const path = args.path as string
    switch (cmd) {
      case 'ui_overrides':
        return {
          sessionKey: key,
          recovered: o.handedOver !== undefined,
          session: o.handedOver ? JSON.stringify({ ...none, ...o.handedOver }) : null,
        }
      case 'take_startup_paths':
        return queue.splice(0)
      case 'path_kind':
        return files[path] !== undefined ? 'file' : 'dir'
      case 'stat_file':
        return files[path] === undefined
          ? null
          : { mtimeMs: 1000, size: new TextEncoder().encode(files[path]).length }
      case 'read_file':
        return reply(files[path])
      case 'list_markdown_dir':
        return [{ name: 'listed.md', path: `${path}/listed.md`, isDir: false }]
      case 'list_markdown_tree':
        return []
      default:
        return null
    }
  }
  mockWindows('main')
  mockConvertFileSrc('windows')
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as Record<string, unknown>
    calls.push({ cmd, args })
    const later = o.held?.includes(cmd)
    if (cmd === 'plugin:event|listen') {
      ;(listeners[args.event as string] ??= []).push(args.handler as number)
      return later ? answered.then(() => args.handler) : args.handler
    }
    if (cmd === 'reveal_window') {
      firstFrame ??= {
        doc: document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')?.textContent ?? '',
        tree: document.querySelector('.mdr-sidebar')?.textContent ?? '',
      }
    }
    const silent =
      o.silent !== undefined &&
      typeof args.path === 'string' &&
      args.path.startsWith(o.silent) &&
      (o.silentTo?.includes(cmd) ?? true)
    if (later || silent) return answered.then(() => backend(cmd, args))
    return backend(cmd, args)
  })

  document.getElementById('root')?.remove()
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)
  const previous = ui.get().store
  // the query makes it a module of its own, which runs again
  await import(/* @vite-ignore */ `/src/main.tsx?${key}`)
  await until(() => ui.get().store !== previous)

  const count = (cmd: string) => calls.filter((c) => c.cmd === cmd).length
  const emit = (event: string) => {
    for (const id of listeners[event] ?? []) {
      const internals = (window as unknown as { __TAURI_INTERNALS__: { runCallback(id: number, e: unknown): void } })
        .__TAURI_INTERNALS__
      internals.runCallback(id, { event, id, payload: null })
    }
  }
  return {
    calls,
    count,
    answer,
    firstFrame: () => firstFrame,
    store: () => ui.get().store!,
    workspace: () => ui.get().workspace!,
    current: () => ui.get().store?.current()?.path ?? null,
    listens: (event: string) => listeners[event] !== undefined,
    forward(path: string) {
      queue.push(path)
      emit('open-paths')
    },
    requestClose: () => emit('tauri://close-requested'),
    /** what page.rs has heard, also for when Windows shuts down */
    told: () => calls.filter((c) => c.cmd === 'set_unsaved').map((c) => c.args.unsaved),
    /** what page.rs would hand over; the apps of earlier tests go on saving too */
    kept: () => calls.filter((c) => c.cmd === 'keep_session').map((c) => JSON.parse(c.args.session as string)),
    saved: () => JSON.parse(localStorage.getItem(`mdr.session.${key}`) ?? 'null') as Session,
    async type(text: string) {
      const doc = ui.get().store!.current()!
      await ui.get().store!.ready(doc.id)
      document.querySelector<HTMLElement>('.mdr-editor-slot:not([hidden]) .ProseMirror')!.focus()
      document.execCommand('insertText', false, text)
      await until(() => ui.get().store!.get(doc.id)?.dirty)
      return doc.id
    },
  }
}

// what has been closed fades out for a moment, which does not count
const dialogs = () => document.querySelectorAll(':not(.mdr-leaving) > .mdr-dialog').length
const cancel = () => document.querySelector<HTMLElement>(':not(.mdr-leaving) > .mdr-dialog .cancel')!.click()

afterEach(() => {
  while (dialogs() > 0) cancel()
  ui.set({ message: '' })
  localStorage.clear()
})

test('the first frame shows the document and the tree of the saved folder', async () => {
  const app = await boot({
    session: { root: { path: 'C:/notes', single: false }, current: OLD, recents: [OLD] },
  })
  await until(() => app.firstFrame())
  expect(app.firstFrame()!.doc).toContain('Old')
  expect(app.firstFrame()!.tree).toContain('listed.md')
})

test('a page that replaces a lost one opens what that one had last', async () => {
  // WebView2 is slow to write localStorage to the disk, and loses the latest when it ends
  const app = await boot({
    session: { current: OLD, recents: [OLD] },
    handedOver: { current: TODAY, recents: [TODAY, OLD] },
  })
  await until(() => app.count('reveal_window'))
  expect(app.current()).toBe(TODAY)
  expect(ui.get().message).toContain('已自动恢复')
  // and it does the same for the next one
  await until(() => app.saved().current === TODAY)
  expect(app.kept()).toContainEqual(app.saved())
})

test('a saved folder that does not answer holds up nothing, and comes back when it does', async () => {
  const session = {
    root: { path: NAS, single: false },
    current: OLD,
    recents: [OLD],
    expanded: [`${NAS}/a`],
  }
  const app = await boot({ startup: [TODAY], session, silent: NAS })
  await until(() => app.count('reveal_window'))
  expect(app.current()).toBe(TODAY)
  await until(() => app.listens('open-paths'))
  app.forward('C:/notes/other.md')
  await until(() => ui.get().message.includes('无法打开'))
  app.forward(OLD)
  await until(() => app.current() === OLD)

  // closing now must neither lose the folder nor unsaved text
  await app.type('x')
  app.requestClose()
  await until(dialogs)
  cancel()
  app.workspace().saveSessionNow()
  expect(app.saved()).toMatchObject({ root: session.root, expanded: session.expanded })

  app.answer()
  await until(() => app.workspace().snapshot().root?.path === NAS)
  expect([...app.workspace().snapshot().expanded.values()]).toEqual(session.expanded)
  expect(app.current()).toBe(OLD)
})

test('a folder opened by the user stays when the saved one answers late', async () => {
  const app = await boot({
    startup: [TODAY],
    session: { root: { path: NAS, single: false } },
    silent: NAS,
  })
  await until(() => app.count('reveal_window'))
  await app.workspace().openFolder('D:/work')
  app.answer()
  await pause(300)
  expect(app.workspace().snapshot().root?.path).toBe('D:/work')
})

test.each([
  ['the drive', undefined],
  ['only its content', ['read_file']],
])('a saved document that comes late does not replace what the user is writing: %s', async (_, silentTo) => {
  const late = `${NAS}/late.md`
  const app = await boot({
    session: { current: late, recents: [late] },
    files: { [late]: '# Late\n' },
    silent: NAS,
    silentTo,
  })
  await until(() => app.count('reveal_window'))
  expect(app.store().snapshot().docs).toHaveLength(0)
  app.store().newUntitled()
  const id = await app.type('my new text')
  app.answer()
  await pause(300)
  expect(app.store().current()?.id).toBe(id)
  document.execCommand('insertText', false, ', and more')
  const shown = document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')
  expect(shown?.textContent).toContain('my new text, and more')
})

test('open files are compared with the disk when the window gets the focus', async () => {
  const app = await boot({ startup: [TODAY] })
  await until(() => app.listens('open-paths'))
  await pause(200)
  const looks = () => app.calls.filter((c) => c.cmd === 'stat_file' && c.args.path === TODAY).length
  const before = looks()
  window.dispatchEvent(new Event('focus'))
  await until(() => looks() > before)
})

test('closing: one question, with the window in front, and none without unsaved text', async () => {
  const app = await boot({ startup: [TODAY] })
  await until(() => app.listens('tauri://close-requested') && app.count('reveal_window'))
  const id = await app.type('x')
  expect(app.told()).toEqual([false, true])

  app.requestClose()
  await until(dialogs)
  expect(app.count('come_forward')).toBe(1)
  app.requestClose()
  await until(() => app.count('come_forward') === 2)
  await pause(100)
  expect(dialogs()).toBe(1)
  cancel()
  await until(() => dialogs() === 0)
  expect(app.count('plugin:window|destroy')).toBe(0)

  app.store().close(id)
  expect(app.told()).toEqual([false, true, false])
  app.requestClose()
  await until(() => app.count('plugin:window|destroy') === 1)
  expect(dialogs()).toBe(0)
  expect(app.count('come_forward')).toBe(2)
})

// until it says so, page.rs closes the window without the page
test('the page says that it answers close requests, but not before it does', async () => {
  const app = await boot({ startup: [TODAY], held: ['plugin:event|listen'] })
  await until(() => app.current() === TODAY && app.count('reveal_window'))
  expect(app.told()).toEqual([])
  app.answer()
  await until(() => app.told().length > 0)
  expect(app.told()).toEqual([false])
})

test('a theme that is never read holds up neither the requested files nor later ones', async () => {
  const app = await boot({
    startup: [TODAY],
    held: ['read_theme'],
    settings: { lightTheme: 'file:x.css', darkTheme: 'file:x.css' },
  })
  await until(() => app.current() === TODAY)
  await until(() => app.count('reveal_window') && app.listens('open-paths'))
  app.forward(OLD)
  await until(() => app.current() === OLD)
})

test('the last document is not opened over what the user has begun', async () => {
  const app = await boot({
    session: { current: OLD, recents: [OLD] },
    held: ['read_theme'],
    settings: { lightTheme: 'file:x.css', darkTheme: 'file:x.css' },
  })
  app.store().newUntitled()
  const id = await app.type('my new text')
  app.answer()
  await until(() => app.listens('open-paths'))
  await pause(200)
  expect(app.store().snapshot().docs.map((d) => d.id)).toEqual([id])
})

test('when no requested file can be opened, the message says so and the last one is there', async () => {
  const app = await boot({ startup: ['C:/notes/gone.md'], session: { current: OLD, recents: [OLD] } })
  await until(() => app.current() === OLD)
  expect(ui.get().message).toContain('无法打开“gone.md”')
})

test('a page that dies right after the start comes back with the requested file', async () => {
  const app = await boot({ startup: [TODAY], session: { current: OLD, recents: [OLD] } })
  await until(() => app.current() === TODAY)
  // the queue is empty by now, so only the session knows
  expect(app.saved()).toMatchObject({ current: TODAY, recents: [TODAY, OLD] })
})
