import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { EditorHandle } from './editor/createEditor'
import { splitBlocks } from './lib/sourceMap'
import type { DocumentStore } from './state/documents'

const M = '⟦X⟧'

export function diffBlocksSelftest(
  before: Uint8Array,
  after: Uint8Array,
): { changed: number; marker: boolean } {
  const dec = new TextDecoder()
  const a = splitBlocks(dec.decode(before).replace(/\uFEFF/g, '')).blocks.map((b) => b.text)
  const b = splitBlocks(dec.decode(after).replace(/\uFEFF/g, '')).blocks.map((b) => b.text)
  if (a.length !== b.length) return { changed: -1, marker: false }
  let changed = 0
  let marker = false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      changed++
      if (b[i].includes(M)) marker = true
    }
  }
  return { changed, marker }
}

export function insertMarkerSelftest(editor: EditorHandle): void {
  const view = editor.view()
  const doc = view.state.doc
  if (doc.childCount < 2) {
    view.dispatch(view.state.tr.insertText(M, 0))
    return
  }
  let nodeStart = 0
  for (let k = 0; k < 1; k++) nodeStart += doc.child(k).nodeSize
  const node = doc.child(1)
  let target = -1
  doc.nodesBetween(nodeStart, nodeStart + node.nodeSize, (n, pos) => {
    if (target !== -1) return false
    if (n.isText) {
      target = pos
      return false
    }
    return true
  })
  view.dispatch(view.state.tr.insertText(M, Math.max(0, target)))
}

/**
 * Shutdown. With unsaved text Windows is told to wait, and the question comes
 * up, once, in a window that is no longer minimized. Without unsaved text
 * nothing stands in the way. Our own window is asked, nothing really ends.
 */
export async function endSessionSelftest(
  store: DocumentStore,
  editor: EditorHandle,
): Promise<{ pass: boolean; detail: string }> {
  interface Reply {
    agrees: boolean
    reason: string
  }
  const ask = (minimize: boolean) => invoke<Reply | null>('selftest_end_session', { minimize })
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const dialogs = () => document.querySelectorAll('.mdr-dialog')

  const doc = store.newUntitled()
  await store.ready(doc.id)
  const view = editor.view()
  view.dispatch(view.state.tr.insertText('x', 1))
  await pause(300)
  const first = await ask(true)
  const second = await ask(false)
  await pause(1500)
  const questions = dialogs().length
  const minimized = await getCurrentWindow().isMinimized()
  dialogs()[0]?.querySelector<HTMLElement>('.cancel')?.click()
  await pause(300)
  const cancelled = dialogs().length === 0

  store.close(doc.id)
  await pause(300)
  const clean = await ask(false)
  await pause(500)
  const quiet = dialogs().length === 0

  const refused = (r: Reply | null) => r !== null && !r.agrees && r.reason !== ''
  return {
    pass:
      refused(first) &&
      refused(second) &&
      questions === 1 &&
      !minimized &&
      cancelled &&
      clean !== null &&
      clean.agrees &&
      clean.reason === '' &&
      quiet,
    detail:
      `unsaved=${JSON.stringify([first, second])} questions=${questions} minimized=${minimized}` +
      ` cancelled=${cancelled} clean=${JSON.stringify(clean)} quiet=${quiet}`,
  }
}
