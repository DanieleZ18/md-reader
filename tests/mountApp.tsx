import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { AppShell } from '../src/ui/AppShell'
import { applyTheme } from '../src/state/themes'
import { ui } from '../src/state/ui'
import { createDocumentStore, type DocumentStore } from '../src/state/documents'
import { createWorkspace, nullSession, type Workspace } from '../src/state/workspace'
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

export async function mountApp(opts?: {
  markdown?: string
  name?: string
}): Promise<{
  editor: EditorHandle
  store: DocumentStore
  files: MemoryFiles
  workspace: Workspace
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

  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)

  applyTheme()
  createRoot(root).render(
    <StrictMode>
      <AppShell />
    </StrictMode>,
  )
  await nextFrame()

  const { createEditor } = await import('../src/editor/createEditor')
  const editor = await createEditor(document.getElementById('editor-host')!)
  ui.registerEditor(editor)
  const files = new MemoryFiles()
  const store = createDocumentStore(files, editor, workerSourceMap())
  ui.registerStore(store)
  const workspace = createWorkspace(
    files,
    nullSession,
    () => store.current()?.path ?? null,
  )
  ui.registerWorkspace(workspace)
  editor.onChange((id) => store.noteEdit(id))
  let lastViewed: string | null = null
  store.subscribe(() => {
    const p = store.current()?.path ?? null
    if (p !== null && p !== lastViewed) {
      lastViewed = p
      workspace.noteFileViewed(p)
    }
  })

  if (opts?.markdown !== undefined) {
    const name = opts.name ?? 'doc.md'
    const path = `D:\\test\\${name}`
    files.put(path, opts.markdown)
    const r = await store.open(path)
    if ('id' in r) await store.ready(r.id)
    ui.set({ headings: editor.headings() })
  }
  await nextFrame()
  return { editor, store, files, workspace }
}
