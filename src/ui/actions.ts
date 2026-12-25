import { open, save } from '@tauri-apps/plugin-dialog'
import { documentDir, join } from '@tauri-apps/api/path'
import { ui, showFilesSidebar } from '../state/ui'
import type { Doc, SaveResult } from '../state/documents'
import { baseName, dirName, tellingName } from '../lib/paths'
import { confirmDialog } from './Dialog'
import { focusOnceReady, inputsSoFar } from './focusDocument'

const MD_FILTERS = [{ name: 'Markdown', extensions: ['md', 'markdown'] }]

/**
 * Opens files the user chose, the last one in front. What cannot be opened is
 * told in one message that names the files. Returns the documents, null for a
 * file that was not opened.
 */
export async function openFiles(paths: string[]): Promise<(Doc | null)[]> {
  const store = ui.get().store
  if (!store) return paths.map(() => null)
  // all at once: they count as chosen now, not one after another
  const results = await Promise.all(paths.map((p) => store.open(p)))
  const failures = results.flatMap((r, i) => {
    const name = baseName(paths[i])
    if ('failed' in r) return [`无法打开“${name}”：${r.failed}`]
    return 'refused' in r ? [`“${name}”超过 5MB，无法打开`] : []
  })
  if (failures.length > 0) ui.set({ message: failures.join('；') })
  return results.map((r) => ('id' in r ? r : null))
}

export function newDocument() {
  const doc = ui.get().store?.newUntitled()
  if (doc) void focusOnceReady(doc.id)
}

export async function openViaDialog() {
  const store = ui.get().store
  if (!store) return
  const before = store.current()?.id
  // the window takes no input while the system's dialog is open
  const since = inputsSoFar()
  const picked = await open({ multiple: true, filters: MD_FILTERS })
  if (!picked) return
  // not after a success: a failure among several files has to stay readable
  ui.set({ message: '' })
  await openFiles(picked)
  const shown = store.current()
  if (shown && shown.id !== before) void focusOnceReady(shown.id, since)
}

export async function openFolderViaDialog() {
  const ws = ui.get().workspace
  if (!ws) return
  const picked = await open({ directory: true })
  if (typeof picked !== 'string' || !picked) return
  ui.set({ message: '' })
  void ws.openFolder(picked)
  showFilesSidebar()
}

let picking = false

/** whether the system's dialog that asks for a place to save is on screen */
export const savePickerOpen = () => picking

/** null when the user chose no place, or has another file dialog to answer first */
export async function pickSavePath(doc: Doc): Promise<string | null> {
  if (picking) return null
  picking = true
  try {
    return await save({ defaultPath: await proposePath(doc), filters: MD_FILTERS })
  } finally {
    picking = false
  }
}

async function proposePath(doc: Doc): Promise<string | undefined> {
  const docs = ui.get().store?.snapshot().docs ?? []
  const root = ui.get().workspace?.snapshot().root
  // a file that is gone may have taken its folder with it
  const there = (d: Doc) => d.path !== null && d.external !== 'removed'
  const titled = docs.find(there)
  try {
    const dir = there(doc)
      ? dirName(doc.path!)
      : root && !root.single
        ? root.path
        : titled
          ? dirName(titled.path!)
          : await documentDir()
    return await join(dir, doc.name)
  } catch {
    return undefined
  }
}

export async function saveDoc(doc: Doc): Promise<SaveResult> {
  const store = ui.get().store
  if (!store) return 'failed'
  const wasRemoved = store.get(doc.id)?.external === 'removed'
  const result = await store.saveOrAsk(doc.id, pickSavePath)
  // the folder tree lists the file again
  if (result === 'saved' && wasRemoved) void ui.get().workspace?.refresh()
  return result
}

/** a slow save can fail when the banner that tells why is no longer on screen */
function reportFailedSave(doc: Doc) {
  const store = ui.get().store
  const now = store?.get(doc.id)
  // closed meanwhile, or on screen with its banner
  if (!store || !now || store.current() === now) return
  ui.set({
    message: `“${tellingName(now, store.snapshot().docs)}”没有保存成功，切换到它可以看到原因`,
    messageBad: true,
  })
}

/** the way out when a document cannot be saved where it is */
export async function saveDocElsewhere(doc: Doc): Promise<void> {
  const store = ui.get().store
  const path = await pickSavePath(doc)
  if (!store || path === null) return
  if (!(await store.saveAs(doc.id, path))) reportFailedSave(doc)
}

export async function saveCurrentDoc(): Promise<void> {
  const doc = ui.get().store?.current()
  if (doc && (await saveDoc(doc)) === 'failed') reportFailedSave(doc)
}

export async function closeDoc(doc: Doc): Promise<void> {
  const store = ui.get().store
  if (!store) return
  let since = inputsSoFar()
  if (doc.dirty) {
    const choice = await confirmDialog({
      title: `要保存对“${tellingName(doc, store.snapshot().docs)}”的修改吗？`,
      text: '不保存的话，修改会丢失。',
      primary: '保存',
      secondary: '不保存',
    })
    if (choice === 'cancel') return
    since = inputsSoFar()
    if (choice === 'primary') {
      const result = await saveDoc(doc)
      if (result === 'cancelled') return
      if (result === 'failed' || store.get(doc.id)?.dirty) {
        // its banner tells why
        store.activate(doc.id)
        return
      }
    }
  }
  store.close(doc.id)
  // the button that was clicked is gone with its row
  const shown = store.current()
  if (shown) void focusOnceReady(shown.id, since)
}
