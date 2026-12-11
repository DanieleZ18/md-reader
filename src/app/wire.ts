// Connects the editor, the document store, the workspace and the UI state.
// The real window (main.tsx) and the browser tests (tests/mountApp.tsx) both
// go through here, so what is tested is what ships.
import type { EditorHandle } from '../editor/createEditor'
import type { FileApi } from '../platform/files'
import type { SourceMapService } from '../lib/sourceMapService'
import { classifyImage, classifyLink, remoteImagePlaceholder } from '../lib/mediaUrl'
import { createDocumentStore, type DocumentStore } from '../state/documents'
import { createWorkspace, type SessionStore, type Workspace } from '../state/workspace'
import {
  showFilesSidebar,
  toggleFind,
  toggleQuickOpen,
  toggleSettings,
  toggleSidebar,
  ui,
} from '../state/ui'
import { confirmDialog } from '../ui/Dialog'
import {
  openFolderViaDialog,
  openViaDialog,
  pickSavePath,
  reportOpenResult,
  saveCurrentDoc,
} from '../ui/actions'

/** what the wiring needs from the window it runs in */
export interface AppHost {
  /** hands an http(s) address to the system browser */
  openExternal(url: string): void
  /** address the webview can load a local image from */
  assetUrl(path: string): string
  setTitle(title: string): void
}

export interface AppWiring {
  store: DocumentStore
  workspace: Workspace
}

export function wireApp(o: {
  editor: EditorHandle
  files: FileApi
  sourceMap: SourceMapService
  session: SessionStore
  host: AppHost
}): AppWiring {
  const { editor, files, host } = o
  ui.registerEditor(editor)
  const store = createDocumentStore(files, editor, o.sourceMap)
  ui.registerStore(store)
  const workspace = createWorkspace(files, o.session, () => store.current()?.path ?? null)
  ui.registerWorkspace(workspace)

  // recently viewed files
  let lastViewed: string | null = null
  store.subscribe(() => {
    const p = store.current()?.path ?? null
    if (p !== null && p !== lastViewed) {
      lastViewed = p
      workspace.noteFileViewed(p)
    }
  })

  // link clicks and image display URLs resolve against the doc's directory
  editor.setLinkHandler((docId, href) => {
    const t = classifyLink(docId !== null ? store.get(docId)?.path : null, href)
    if (t.kind === 'http') {
      host.openExternal(t.url)
    } else if (t.kind === 'local') {
      void store.open(t.path).then(reportOpenResult)
    }
  })
  editor.setResolver((docId, url) => {
    const t = classifyImage(docId !== null ? store.get(docId)?.path : null, url)
    if (t.kind === 'remote') return remoteImagePlaceholder(url)
    if (t.kind === 'local') return host.assetUrl(t.path)
    return url
  })

  // edits: unsaved mark right away, outline a moment later
  let outlineTimer: ReturnType<typeof setTimeout> | undefined
  editor.onChange((id) => {
    store.noteEdit(id)
    clearTimeout(outlineTimer)
    outlineTimer = setTimeout(() => {
      ui.set({ headings: editor.headings() })
    }, 200)
  })

  // window title, and the outline of whichever document is shown
  let lastTitle = ''
  let lastDocKey = ''
  store.subscribe(() => {
    const doc = store.current()
    const title = doc ? `${doc.dirty ? '● ' : ''}${doc.name} - MD Reader` : 'MD Reader'
    if (title !== lastTitle) {
      lastTitle = title
      host.setTitle(title)
    }
    const key = doc ? `${doc.id}:${doc.mode}:${doc.loadVersion}` : ''
    if (key !== lastDocKey) {
      lastDocKey = key
      ui.set({ headings: doc && doc.mode !== 'source' ? editor.headings() : [] })
    }
  })

  installGlobalHandlers()
  return { store, workspace }
}

let globalHandlersInstalled = false

/**
 * Shortcuts and the context-menu rule. They act on whatever store the UI
 * state currently holds, so one set of listeners serves the page.
 */
function installGlobalHandlers() {
  if (globalHandlersInstalled) return
  globalHandlersInstalled = true

  window.addEventListener(
    'keydown',
    (e) => {
      const mod = e.ctrlKey || e.metaKey
      if (e.repeat) return
      // a reload would throw away unsaved edits
      if (e.code === 'F5' || (mod && e.code === 'KeyR')) {
        e.preventDefault()
        return
      }
      if (!mod || e.altKey) return
      if (e.code === 'KeyP' && !e.shiftKey) {
        e.preventDefault()
        toggleQuickOpen()
      } else if (e.code === 'KeyO' && e.shiftKey) {
        e.preventDefault()
        void openFolderViaDialog()
      } else if (e.code === 'KeyO' && !e.shiftKey) {
        e.preventDefault()
        void openViaDialog()
      } else if (e.code === 'KeyS') {
        e.preventDefault()
        void saveCurrentDoc()
      } else if (e.code === 'KeyN' && !e.shiftKey) {
        e.preventDefault()
        ui.get().store?.newUntitled()
      } else if (!e.shiftKey && e.code === 'Backslash') {
        e.preventDefault()
        toggleSidebar()
      } else if (e.code === 'Comma') {
        e.preventDefault()
        toggleSettings()
      } else if (e.code === 'KeyF') {
        e.preventDefault()
        toggleFind()
      }
    },
    true,
  )

  // the context menu only where text can be edited
  window.addEventListener(
    'contextmenu',
    (e) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('[contenteditable], textarea, input')) return
      e.preventDefault()
    },
    true,
  )
}

/** files and folders dropped onto the window */
export async function openDropped(
  paths: string[],
  o: { files: FileApi; store: DocumentStore; workspace: Workspace },
): Promise<void> {
  const isDoc = (p: string) => /\.(md|markdown)$/i.test(p)
  const docs = paths.filter(isDoc)
  let dir: string | null = null
  for (const p of paths.filter((x) => !isDoc(x))) {
    if ((await o.files.pathKind(p).catch(() => null)) === 'dir') {
      dir = p
      break
    }
  }
  if (docs.length === 0 && dir === null) {
    ui.set({ message: '只能打开 .md、.markdown 文件或文件夹' })
    return
  }
  ui.set({ message: '' })
  docs.forEach((p) => void o.store.open(p).then(reportOpenResult))
  if (dir !== null) {
    void o.workspace.openFolder(dir)
    showFilesSidebar()
  }
}

export const unsavedDocs = (store: DocumentStore) => store.snapshot().docs.filter((d) => d.dirty)

/**
 * Whether the window may close: yes when nothing is unsaved, otherwise the
 * user's answer — "save all" counts only if every save went through.
 */
export async function askBeforeClose(store: DocumentStore): Promise<boolean> {
  const dirty = unsavedDocs(store)
  if (dirty.length === 0) return true
  const choice = await confirmDialog({
    title: dirty.length === 1 ? `“${dirty[0].name}”还没保存` : `有 ${dirty.length} 个文件还没保存`,
    text: '关闭前要保存吗？',
    primary: '保存全部',
    secondary: '不保存',
  })
  if (choice === 'primary') return store.saveAll(pickSavePath)
  return choice === 'secondary'
}
