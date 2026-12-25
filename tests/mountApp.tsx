import { StrictMode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import '@fontsource-variable/inter'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { AppShell } from '../src/ui/AppShell'
import { applyTheme } from '../src/state/themes'
import { wireApp, type AppHost } from '../src/app/wire'
import type { DocumentStore } from '../src/state/documents'
import { nullSession, type Workspace } from '../src/state/workspace'
import { workerSourceMap } from '../src/lib/sourceMapService'
import type { EditorHandle } from '../src/editor/createEditor'
import { MemoryFiles } from './memoryFiles'
import '../src/ui/base.css'

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => {
      void document.body.offsetHeight
      resolve()
    }),
  )

/** stands in for the Tauri window: records what the app asked of it */
export class TestHost implements AppHost {
  opened: string[] = []
  titles: string[] = []
  openExternal(url: string) {
    this.opened.push(url)
  }
  assetUrl(path: string) {
    return `asset://localhost/${path}`
  }
  setTitle(title: string) {
    this.titles.push(title)
  }
}

/**
 * The window of the test before. All of them follow the one state of the page, so
 * a shell that is no longer on it would still open its panels and move the focus.
 */
let shown: Root | null = null

export async function mountApp(opts?: {
  markdown?: string
  name?: string
}): Promise<{
  editor: EditorHandle
  store: DocumentStore
  files: MemoryFiles
  workspace: Workspace
  host: TestHost
}> {
  let eventId = 0
  mockWindows('main')
  mockIPC((cmd) => {
    switch (cmd) {
      case 'plugin:event|listen':
        return ++eventId
      case 'plugin:window|is_maximized':
        return false
      case 'plugin:window|set_theme':
        return null
      default:
        return null
    }
  })

  shown?.unmount()
  document.getElementById('root')?.remove()
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)

  applyTheme()
  shown = createRoot(root)
  flushSync(() => {
    shown!.render(
      <StrictMode>
        <AppShell />
      </StrictMode>,
    )
  })
  await nextFrame()

  const { createEditor } = await import('../src/editor/createEditor')
  const editor = await createEditor(document.getElementById('editor-host')!)
  const files = new MemoryFiles()
  const host = new TestHost()
  // the same wiring the real window uses, on in-memory files
  const { store, workspace } = wireApp({
    editor,
    files,
    sourceMap: workerSourceMap(),
    session: nullSession,
    host,
  })

  if (opts?.markdown !== undefined) {
    const name = opts.name ?? 'doc.md'
    const path = `D:\\test\\${name}`
    files.put(path, opts.markdown)
    const r = await store.open(path)
    if ('id' in r) await store.ready(r.id)
  }
  await nextFrame()
  return { editor, store, files, workspace, host }
}
