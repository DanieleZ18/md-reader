import type { Node as PMNode } from 'prosemirror-model'

/** a match as document positions, or as offsets in the text of a source-mode file */
export interface Match {
  from: number
  to: number
  /** offsets in the text a single node shows by itself, raw HTML for example */
  inner?: { from: number; to: number }
}

function eachMatch(text: string, query: string, found: (from: number, to: number) => void) {
  if (!query) return
  // The pattern runs over the text itself: lower-casing first can change its
  // length ("İ") and shift every later offset.
  const pattern = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'giu')
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    found(m.index, m.index + m[0].length)
  }
}

export function findInText(text: string, query: string): Match[] {
  const out: Match[] = []
  eachMatch(text, query, (from, to) => out.push({ from, to }))
  return out
}

/** the text an inline node without content puts on the page */
function ownText(node: PMNode): string {
  if (node.type.name === 'html') return String(node.attrs.value ?? '')
  if (node.type.name === 'footnote_reference') return String(node.attrs.label ?? '')
  return ''
}

/** Matches in each text block, across bold, links and other inline formatting. */
export function findInDoc(doc: PMNode, query: string): Match[] {
  const out: Match[] = []
  doc.descendants((block, pos) => {
    if (!block.isTextblock) return true
    const start = pos + 1
    const first = out.length
    let text = ''
    let mixed = false
    // one character per position, so that offsets in `text` are positions
    block.forEach((node, offset) => {
      if (node.isText) {
        text += node.text
        return
      }
      // a line break inside a paragraph is shown as a space
      text += node.attrs.isInline === true ? ' ' : '\uFFFC'.repeat(node.nodeSize)
      eachMatch(ownText(node), query, (from, to) => {
        mixed = true
        out.push({ from: start + offset, to: start + offset + node.nodeSize, inner: { from, to } })
      })
    })
    eachMatch(text, query, (from, to) => out.push({ from: start + from, to: start + to }))
    if (mixed) {
      const own = out.splice(first)
      own.sort((a, b) => a.from - b.from || (a.inner?.from ?? 0) - (b.inner?.from ?? 0))
      own.forEach((m) => out.push(m))
    }
    return false
  })
  return out
}

/**
 * Where a position is after the text has changed. Everything from the first
 * difference on counts as moved, which is exact for a single edit before it.
 */
export function followEdit(
  before: PMNode | string,
  after: PMNode | string,
  pos: number,
): number {
  let start: number | null
  let grown: number
  /** the text from `pos` on is still the same, so all that changed is before it */
  let kept: boolean
  if (typeof before === 'string' || typeof after === 'string') {
    if (typeof before !== 'string' || typeof after !== 'string') return pos
    start = 0
    while (start < pos && before[start] === after[start]) start++
    grown = after.length - before.length
    kept = after.endsWith(before.slice(pos))
  } else {
    start = before.content.findDiffStart(after.content)
    grown = after.content.size - before.content.size
    const end = before.content.findDiffEnd(after.content)
    kept = end === null || end.a <= pos
  }
  if (kept) return pos + grown
  return start === null || start >= pos ? pos : Math.max(start, pos + grown)
}

/** index of the first match at or after `pos` */
export function matchFrom(matches: Match[], pos: number): number {
  let lo = 0
  let hi = matches.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (matches[mid].from < pos) lo = mid + 1
    else hi = mid
  }
  return lo
}
