import type { EditorHandle } from './editor/createEditor'
import { splitBlocks } from './lib/sourceMap'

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
