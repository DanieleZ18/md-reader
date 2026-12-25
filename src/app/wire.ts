// Connects the editor, the document store, the workspace and the UI state.
// The real window (main.tsx) and the browser tests (tests/mountApp.tsx) both
// go through here, so what is tested is what ships.
import type { EditorHandle } from '../editor/createEditor'
import type { FileApi } from '../platform/files'
import type { SourceMapService } from '../lib/sourceMapService'
import { classifyImage, classifyLink, remoteImagePlaceholder } from '../lib/mediaUrl'
import { createDocumentStore, type DocumentStore } from '../state/documents'
import { themes } from '../state/themes'
import { createWorkspace, type SessionStore, type Workspace } from '../state/workspace'
import {
  showFilesSidebar,
  toggleFind,
  toggleQuickOpen,
  toggleSettings,
  toggleSidebar,
  ui,
} from '../state/ui'
import { confirmDialog, confirmDialogOpen } from '../ui/Dialog'
import {
  newDocument,
  openFiles,
  openFolderViaDialog,
  openViaDialog,
  pickSavePath,
  saveCurrentDoc,
  savePickerOpen,
} from '../ui/actions'
import { tellingName } from '../lib/paths'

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

  // link clicks and image display URLs resolve against the doc's directory
  editor.setLinkHandler((docId, href) => {
    const t = classifyLink(docId !== null ? store.get(docId)?.path : null, href)
    if (t.kind === 'http') {
      host.openExternal(t.url)
    } else if (t.kind === 'local') {
      void openFiles([t.path])
    }
  })
  const imageUrl = (docId: string | null, url: string) => {
    const t = classifyImage(docId !== null ? store.get(docId)?.path : null, url)
    if (t.kind === 'remote') return remoteImagePlaceholder(url)
    if (t.kind === 'local') return host.assetUrl(t.path)
    return url
  }
  editor.setResolver(imageUrl)

  let lastViewed: string | null = null
  let paths = new Map<string, string | null>()
  store.subscribe(() => {
    const { docs } = store.snapshot()
    const current = store.current()?.path ?? null
    const known = paths
    paths = new Map(docs.map((d) => [d.id, d.path]))
    const changed = docs.filter((d) => d.path !== null && known.get(d.id) !== d.path)

    // recent files: also those that came late and stay behind the one in front
    const behind = changed.filter((d) => d.path !== current)
    for (const d of behind) workspace.noteFileViewed(d.path!)
    if (current !== null && (current !== lastViewed || behind.length > 0)) {
      lastViewed = current
      workspace.noteFileViewed(current)
    }

    // saved under a new name: the tree may not list the file yet, and relative
    // images are looked for in its new folder
    if (changed.some((d) => known.has(d.id))) {
      void workspace.refresh()
      editor.setResolver(imageUrl)
    }
  })

  editor.setNoticeHandler((message) => ui.set({ message }))

  // Other letters break the lines anew, and the spaces between the blocks go with
  // them; then the browser leaves the text wherever that takes it.
  themes.subscribe(() => editor.keepPlace())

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

// Something else is opened instead of a file from quick open: it closes, or it
// would lie above the new document without the keyboard.
const leaveQuickOpen = () => ui.set({ quickOpen: false })

function newFromKeyboard() {
  leaveQuickOpen()
  newDocument()
}

function openFromKeyboard() {
  leaveQuickOpen()
  return openViaDialog()
}

function openFolderFromKeyboard() {
  leaveQuickOpen()
  return openFolderViaDialog()
}

/** what an app shortcut does, null for any other key */
function shortcut(e: KeyboardEvent): (() => unknown) | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null
  switch (e.code) {
    case 'KeyP':
      return e.shiftKey ? null : toggleQuickOpen
    case 'KeyO':
      return e.shiftKey ? openFolderFromKeyboard : openFromKeyboard
    case 'KeyS':
      return saveCurrentDoc
    case 'KeyN':
      return e.shiftKey ? null : newFromKeyboard
    case 'Backslash':
      return e.shiftKey ? null : toggleSidebar
    case 'Comma':
      return toggleSettings
    case 'KeyF':
      return toggleFind
    default:
      return null
  }
}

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
      // a reload would throw away unsaved edits
      if (e.code === 'F5' || ((e.ctrlKey || e.metaKey) && e.code === 'KeyR')) {
        e.preventDefault()
        return
      }
      const run = shortcut(e)
      if (!run) return
      e.preventDefault()
      // a key held down must not open and close a panel again and again
      if (e.repeat) return
      // nothing behind a dialog reacts; the settings can still be closed
      if (confirmDialogOpen()) return
      if (ui.get().settingsOpen && run !== toggleSettings) return
      void run()
    },
    true,
  )

  // Before the new width is laid out: afterwards the editor would take the place
  // to which the text has slipped for the one the user has chosen.
  window.addEventListener('resize', () => ui.editor()?.keepPlace())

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
  o: { files: FileApi; workspace: Workspace },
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
  void openFiles(docs)
  if (dir !== null) {
    void o.workspace.openFolder(dir)
    showFilesSidebar()
  }
}

export const unsavedDocs = (store: DocumentStore) => store.snapshot().docs.filter((d) => d.dirty)

/**
 * Whether the window may close: yes when nothing is unsaved, otherwise the
 * user's answer — "save all" counts only if every save went through. While a
 * question or the system's save dialog is on screen already, that one has to be
 * answered first. A save that hangs is no reason to refuse: the window could never be closed.
 */
export async function askBeforeClose(store: DocumentStore): Promise<boolean> {
  const dirty = unsavedDocs(store)
  if (dirty.length === 0) return true
  if (confirmDialogOpen() || savePickerOpen()) return false
  const choice = await confirmDialog({
    title:
      dirty.length === 1
        ? `“${tellingName(dirty[0], store.snapshot().docs)}”还没保存`
        : `有 ${dirty.length} 个文件还没保存`,
    text: '关闭前要保存吗？',
    primary: '保存全部',
    secondary: '不保存',
  })
  if (choice === 'primary') return store.saveAll(pickSavePath)
  return choice === 'secondary'
}
