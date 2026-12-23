import type { Node as PMNode, ResolvedPos } from 'prosemirror-model'
import { Selection, TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { matchBlocks } from '../lib/blockMatch'

// Where the user is in a document, and where that is in another version of its
// text. Offsets in pixels are no use for that: they change with every line that
// is added above, and with every block that is drawn for the first time.

/** the block at the upper edge of the view */
export interface Top {
  doc: PMNode
  /** -1 at the very start, where whatever comes first is shown */
  pos: number
  /** how far below the edge the block begins, negative when it is cut off */
  y: number
}

export const startOf = (doc: PMNode): Top => ({ doc, pos: -1, y: 0 })

/**
 * Finds the text block that is cut by the line `edge` of the window, or the
 * first one below it. Blocks follow one another down the page, so those above
 * are skipped by halving.
 */
export function topBlock(view: EditorView, edge: number): Top {
  const { doc } = view.state
  const boxAt = (pos: number) => {
    const dom = view.nodeDOM(pos)
    return dom instanceof Element ? dom.getBoundingClientRect() : null
  }
  let parent = doc
  let start = 0
  for (;;) {
    const at: number[] = []
    parent.forEach((_node, offset) => at.push(start + offset))
    let lo = 0
    let hi = at.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const box = boxAt(at[mid])
      if (box && box.bottom <= edge + 1) lo = mid + 1
      else hi = mid
    }
    const node = parent.child(lo)
    if (node.isTextblock || node.childCount === 0) {
      return { doc, pos: at[lo], y: (boxAt(at[lo])?.top ?? edge) - edge }
    }
    parent = node
    start = at[lo] + 1
  }
}

function textBlocks(doc: PMNode) {
  const blocks: { pos: number[]; text: string[] } = { pos: [], text: [] }
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    blocks.pos.push(pos)
    // an image or a line break takes up one position like a letter
    blocks.text.push(node.textBetween(0, node.content.size, undefined, '\ufffc'))
    return false
  })
  return blocks
}

/** Finds the text blocks of `old` in `doc` by what is in them. */
function compare(old: PMNode, doc: PMNode) {
  const from = textBlocks(old)
  const to = textBlocks(doc)
  return { from: from.pos, to: to.pos, match: matchBlocks(from.text, to.text) }
}

/**
 * The same text in another version of the document. When its block is gone the
 * view stays where it was among the neighbours, and `exact` is false.
 */
export function followTop(top: Top, doc: PMNode): { top: Top; exact: boolean } {
  if (top.doc === doc) return { top, exact: true }
  if (top.pos < 0) return { top: startOf(doc), exact: true }
  const { from, to, match } = compare(top.doc, doc)
  let i = from.findIndex((pos) => pos >= top.pos)
  if (i < 0) i = from.length - 1
  let before = i
  while (before >= 0 && match[before] === null) before--
  let after = i
  while (after < match.length && match[after] === null) after++
  const at = Math.min(
    (before < 0 ? -1 : match[before]!) + i - before,
    after < match.length ? match[after]! : to.length - 1,
  )
  if (at < 0) return { top: startOf(doc), exact: false }
  return { top: { doc, pos: to[at], y: top.y }, exact: match[i] !== null }
}

/** where the caret is before the user has put it anywhere */
export const isAtStart = (caret: Selection) => caret.eq(Selection.atStart(caret.$head.doc))

/**
 * The same caret or selection in another version of the document. Null when its
 * paragraph is gone: what is typed next must not land in another one.
 */
export function followCaret(caret: Selection, doc: PMNode): Selection | null {
  if (caret.$head.doc === doc) return caret
  const { from, to, match } = compare(caret.$head.doc, doc)
  const follow = ($pos: ResolvedPos): number | null => {
    const $at = $pos.parent.isTextblock ? $pos : Selection.near($pos, -1).$head
    if (!$at.parent.isTextblock) return null
    const at = match[from.indexOf($at.before())]
    return at == null ? null : to[at] + 1 + $at.parentOffset
  }
  const head = follow(caret.$head)
  if (head === null) return isAtStart(caret) ? Selection.atStart(doc) : null
  return TextSelection.create(doc, follow(caret.$anchor) ?? head, head)
}
