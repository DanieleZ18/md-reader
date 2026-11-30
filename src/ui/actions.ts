import { open, save } from '@tauri-apps/plugin-dialog'
import { documentDir, join } from '@tauri-apps/api/path'
import { ui, showFilesSidebar } from '../state/ui'
import type { Doc } from '../state/documents'
import { confirmDialog } from './Dialog'

const MD_FILTERS = [{ name: 'Markdown', extensions: ['md', 'markdown'] }]

export function reportOpenResult(r: unknown) {
  if (r && typeof r === 'object' && 'refused' in r) {
    ui.set({ message: '文件超过 5MB，无法打开' })
  } else if (r && typeof r === 'object' && 'failed' in r) {
    ui.set({ message: `无法打开：${(r as { failed: string }).failed}` })
  }
}

export async function openViaDialog() {
  const store = ui.get().store
  if (!store) return
  const picked = await open({ multiple: true, filters: MD_FILTERS })
  if (!picked) return
  for (const p of picked) {
    reportOpenResult(await store.open(p))
  }
}

export async function openFolderViaDialog() {
  const ws = ui.get().workspace
  if (!ws) return
  const picked = await open({ directory: true })
  if (typeof picked !== 'string' || !picked) return
  void ws.openFolder(picked)
  showFilesSidebar()
}

export async function pickSavePath(doc: Doc): Promise<string | null> {
  const store = ui.get().store
  const root = ui.get().workspace?.snapshot().root
  const titled = store?.snapshot().docs.find((d) => d.path !== null)
  let defaultPath: string | undefined
  try {
    const dir =
      root && !root.single
        ? root.path
        : titled?.path
          ? titled.path.slice(
              0,
              Math.max(titled.path.lastIndexOf('\\'), titled.path.lastIndexOf('/')),
            )
          : await documentDir()
    defaultPath = await join(dir, doc.name)
  } catch {
    defaultPath = undefined
  }
  return await save({ defaultPath, filters: MD_FILTERS })
}

export async function saveDoc(doc: Doc): Promise<boolean> {
  const store = ui.get().store
  if (!store) return false
  if (doc.path === null) {
    const p = await pickSavePath(doc)
    if (p === null) return false
    return store.saveAs(doc.id, p)
  }
  return store.save(doc.id)
}

export async function saveCurrentDoc(): Promise<void> {
  const store = ui.get().store
  const doc = store?.current()
  if (!store || !doc) return
  await saveDoc(doc)
}

export async function closeDoc(doc: Doc): Promise<void> {
  const store = ui.get().store
  if (!store) return
  if (doc.dirty) {
    const choice = await confirmDialog({
      title: `要保存对“${doc.name}”的修改吗？`,
      text: '不保存的话，修改会丢失。',
      primary: '保存',
      secondary: '不保存',
    })
    if (choice === 'cancel') return
    if (choice === 'primary') {
      if (!(await saveDoc(doc))) return
    }
  }
  store.close(doc.id)
}

export async function saveAllDocs(): Promise<boolean> {
  const store = ui.get().store
  if (!store) return false
  return store.saveAll(pickSavePath)
}
