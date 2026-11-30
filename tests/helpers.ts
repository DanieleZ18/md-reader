import type { EditorView } from 'prosemirror-view'
import { splitBlocks } from '../src/lib/sourceMap'

export const M = '⟦X⟧'
export const enc = (s: string) => new TextEncoder().encode(s)
export const count = (s: string, ch: string) => s.split(ch).length - 1

export function diffBlocks(before: string, after: string) {
  const a = splitBlocks(before).blocks.map((b) => b.text)
  const b = splitBlocks(after).blocks.map((b) => b.text)
  if (a.length !== b.length) {
    throw new Error(`block count changed: ${a.length} -> ${b.length}`)
  }
  const out: { index: number; before: string; after: string }[] = []
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) out.push({ index: i, before: a[i], after: b[i] })
  }
  return out
}

export function firstTextPos(view: EditorView, i: number): number {
  const doc = view.state.doc
  if (i >= doc.childCount) return -1
  const node = doc.child(i)
  let nodeStart = 0
  for (let k = 0; k < i; k++) nodeStart += doc.child(k).nodeSize
  let target = -1
  doc.nodesBetween(nodeStart, nodeStart + node.nodeSize, (n, pos) => {
    if (target !== -1) return false
    if (n.isText) {
      target = pos
      return false
    }
    return true
  })
  return target
}
