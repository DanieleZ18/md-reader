// Reads Markdown into the pieces src/lib/replay.ts compares: the blocks in
// reading order, the quotes and list items around them, and every character of
// their text together with the range of the source that spells it.

import { endOf, isSelfLink, parseTree, startOf, type Tree } from './markdownTree'

/** one character or element of a text; [from, to) is how the source spells it */
export interface Unit {
  key: string
  from: number
  to: number
  /**
   * Where the piece itself begins and ends, if spaces beside it are spelled out,
   * `&#x20;`. At the edge of a line these mean nothing, and only there do they
   * belong to it.
   */
  begin?: number
  end?: number
  /** HTML over several lines, without what the lines begin with */
  html?: string
}

/** a mark or a link around units[from, to) */
export interface Span {
  node: Tree
  from: number
  to: number
  open: string
  close: string
  /** where the two stand in the text */
  openAt: number
  closeAt: number
  /** as in a Unit, for what closes it */
  end?: number
}

export interface Inline {
  units: Unit[]
  spans: Span[]
}

export interface Cell {
  text: string
  inline: Inline
  /** the pipe and spaces around the content */
  before: string
  after: string
}

export interface Row {
  /** the line break and what stands before the row on its line */
  gapAt: number
  gap: string
  cells: Cell[]
  /** spaces behind the last pipe */
  tail: string
}

export interface Table {
  rows: Row[]
  ruler: { gapAt: number; gap: string; open: string; cells: string[]; close: string }
}

export interface Line {
  text: string
  from: number
  to: number
}

/** a quote, list item or footnote around blocks */
export interface Box {
  node: Tree
  parent: Box | undefined
  list: List | undefined
  /** its place in the list */
  place: number
  start: number
  /** the first leaf inside, and the line in front of the box if that leaf's line begins with it */
  leaf: number
  lead: string | undefined
  /** what opens it, up to the content: `- `, `> `, `3. [ ] ` */
  open: string
}

export interface List {
  node: Tree
  items: Box[]
  /** the list right before it, if nothing but blank lines separates the two */
  previous: List | undefined
}

/** a block that holds no other blocks, or a box without content */
export interface Leaf {
  node: Tree
  index: number
  /** which of the blocks passed in it belongs to */
  block: number
  path: Box[]
  /** the boxes from here on begin with this leaf */
  opens: number
  /** line breaks and blank lines before it, then the start of its line */
  gapAt: number
  gap: string
  lead: string
  start: number
  end: number
  /** spaces behind it */
  tail: string
  /** what a heading or a fence has around its content */
  head: string
  foot: string
  /** a fence that is never closed */
  open?: boolean
  inline?: Inline
  table?: Table
  lines?: Line[]
}

export interface Reading {
  text: string
  leaves: Leaf[]
}

export const SOFT_BREAK = '\n'
export const HARD_BREAK = 'break'
/** in code a line break is a space */
export const CODE_SPACE = 'code  '

const BOXES = new Set(['blockquote', 'listItem', 'footnoteDefinition'])
const PUNCTUATION = /[!-/:-@[-`{-~]/
const REFERENCE = /&(?:#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z\d]{0,30});/iy

const references = new Map<string, string>()

/** the characters a reference such as `&amp;` stands for */
function decode(reference: string): string {
  let value = references.get(reference)
  if (value === undefined) {
    value = parseTree(reference).children[0]?.children?.[0]?.value ?? ''
    references.set(reference, value)
  }
  return value
}

const isBlank = (ch: string | undefined) => ch === ' ' || ch === '\t'

function blanksThenBreak(value: string, i: number): boolean {
  while (isBlank(value[i])) i++
  return value[i] === '\n'
}

/** the type of a leaf; HTML on one line counts as a paragraph, which is how the editor shows it */
export const typeOf = (leaf: Leaf) => (leaf.node.type === 'html' && leaf.inline ? 'paragraph' : leaf.node.type)

/** the start of a line inside `quotes` quotes; more than that many `>` are text */
export const linePrefix = (quotes: number) => `(?:[ \\t]*>){0,${quotes}}[ \\t]*`

export const quotesAround = (path: Box[]) => path.filter((box) => box.node.type === 'blockquote').length

/** Reads the inline content of `nodes`, or returns null if it does not match the text. */
function readInline(
  text: string,
  nodes: Tree[],
  start: number,
  quotes: number,
  inTable = false,
): (Inline & { end: number }) | null {
  const prefix = new RegExp(linePrefix(quotes), 'y')
  const units: Unit[] = []
  const spans: Span[] = []
  let at = start
  // Spaces at the edges of a line mean nothing, and the serializer leaves them
  // out. Those spelled `&#x20;` stay in the file with the character beside them.
  /** where such spaces at the start of a line begin, or -1 */
  let blanks = -1
  /** takes the spaces off the end of a line */
  const endLine = () => {
    while (units.length > 1 && isBlank(units[units.length - 1].key)) {
      const n = units.length - 1
      if (spans.some((s) => s.from >= n)) return
      const { from, to } = units.pop()!
      const closed = spans.filter((s) => s.to === n).sort((a, b) => b.closeAt - a.closeAt)[0]
      if (closed) closed.close = text.slice(closed.closeAt, to)
      else units[n - 1].to = to
      ;(closed ?? units[n - 1]).end = from
      for (const s of spans) s.to = Math.min(s.to, n)
    }
  }

  /** the line break at `p` with the start of the next line, which belongs to the boxes around */
  const lineBreak = (key: string, from: number, p: number) => {
    if (key !== CODE_SPACE) endLine()
    prefix.lastIndex = p + 1
    at = p + 1 + prefix.exec(text)![0].length
    units.push({ key, from, to: at })
  }

  const align = (value: string, code: boolean): boolean => {
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]
      const key = code ? `code ${ch}` : ch
      const last = units[units.length - 1]
      if (!code && isBlank(ch) && (!last || last.key === SOFT_BREAK || last.key === HARD_BREAK)) {
        REFERENCE.lastIndex = at
        const spelled = REFERENCE.exec(text)?.[0]
        if (spelled && decode(spelled) === ch) {
          if (blanks < 0) blanks = at
          at += spelled.length
          continue
        }
        if (!last) {
          if (text[at] === ch) at++
          continue
        }
      }
      const begin = at
      const from = blanks >= 0 ? blanks : at
      blanks = -1
      if (ch === '\n' || (code && isBlank(ch) && blanksThenBreak(value, i))) {
        let p = at
        while (isBlank(text[p])) p++
        if (text[p] !== '\n') return false
        lineBreak(code ? CODE_SPACE : SOFT_BREAK, from, p)
        while (code && isBlank(value[i + 1])) i++
        if (code && value[i + 1] === '\n') i++
        while (code && isBlank(value[i + 1])) i++
        continue
      }
      if (text[at] === '\\' && text[at + 1] === ch && (code ? inTable && ch === '|' : PUNCTUATION.test(ch))) {
        at += 2
      } else if (!code && text[at] === '&') {
        REFERENCE.lastIndex = at
        const reference = REFERENCE.exec(text)?.[0]
        const stands = reference ? decode(reference) : ''
        if (reference && stands !== reference && value.startsWith(stands, i)) {
          at += reference.length
          units.push(from < begin ? { key, from, to: at, begin } : { key, from, to: at })
          for (let k = 1; k < stands.length; k++) units.push({ key: value[++i], from: at, to: at })
          continue
        }
        if (ch !== '&') return false
        at++
      } else if (text[at] === ch || (ch === '\uFFFD' && text[at] === '\0')) {
        at++
      } else {
        return false
      }
      units.push(from < begin ? { key, from, to: at, begin } : { key, from, to: at })
    }
    blanks = -1
    return true
  }

  const element = (key: string, to: number, html?: string) => {
    units.push(html?.includes('\n') ? { key, from: at, to, html } : { key, from: at, to })
    at = to
  }

  const visit = (node: Tree): boolean => {
    let from = startOf(node)
    // the text behind a task box may begin on the next line, with its indentation
    if (from >= 0 && from < at && text.slice(from, at).trim() === '') from = at
    if (from >= 0) {
      if (from < at) return false
      // nothing should be left between two nodes; if there is, it stays with the first
      if (from > at && units.length > 0) units[units.length - 1].to = from
      at = from
    }
    switch (node.type) {
      case 'text':
        return align(node.value!, false)
      case 'break':
        lineBreak(HARD_BREAK, at, text.indexOf('\n', at))
        return true
      case 'inlineCode': {
        const raw = text.slice(at, endOf(node))
        const fence = /^`+/.exec(raw)![0].length
        const inner = raw.slice(fence, raw.length - fence)
        const padded = /^[ \n]/.test(inner) && /[ \n]$/.test(inner) && /[^ \n]/.test(inner)
        const start = at
        const span: Span = { node, from: units.length, to: 0, open: '', close: '', openAt: start, closeAt: 0 }
        at += fence + Number(padded)
        let value = node.value!
        if (padded && inner.startsWith('\n')) {
          // of the spaces that begin the next line only those in `value` belong to the code
          const line = at
          prefix.lastIndex = at
          at += prefix.exec(text)![0].length
          const blanks = /^[ \t]*/.exec(value)![0].length
          for (let i = 0; i < blanks; i++) units.push({ key: `code ${value[i]}`, from: i === 0 ? line : at, to: at })
          value = value.slice(blanks)
          span.open = text.slice(start, blanks > 0 ? line : at)
        } else {
          span.open = text.slice(start, at)
        }
        if (!align(value, true)) return false
        span.to = units.length
        span.closeAt = at
        span.close = text.slice(at, endOf(node))
        at = endOf(node)
        spans.push(span)
        return true
      }
      case 'emphasis':
      case 'strong':
      case 'delete':
      case 'link': {
        const children = node.children ?? []
        const span: Span = { node, from: units.length, to: 0, open: '', close: '', openAt: at, closeAt: 0 }
        if (children.length === 0) break
        // an address found in the text has no place of its own
        const marker = node.type === 'emphasis' ? 1 : 2
        const first = startOf(children[0]) >= 0 || from < 0 ? startOf(children[0]) : from + marker
        if (first > at) {
          span.open = text.slice(at, first)
          at = first
        }
        spans.push(span)
        if (isSelfLink(node) && span.open !== '[' && text.startsWith(children[0].value!, at)) {
          // nothing is escaped in an address
          for (const key of children[0].value!.split('')) units.push({ key, from: at, to: ++at })
        } else if (!children.every(visit)) {
          return false
        }
        span.to = units.length
        span.closeAt = at
        if (from >= 0) {
          span.close = text.slice(at, endOf(node))
          at = endOf(node)
        }
        // it holds nothing but such spaces
        if (span.to === span.from) spans.splice(spans.indexOf(span), 1)
        return true
      }
      case 'html':
        // a tag typed as text may be read as HTML later, so the two look the same here
        if (node.value!.includes('\n') || !text.startsWith(node.value!, at)) break
        for (const key of node.value!.split('')) units.push({ key, from: at, to: ++at })
        return true
    }
    element(`${node.type} ${JSON.stringify([node.value, node.url, node.title, node.alt, node.identifier])}`, endOf(node), node.type === 'html' ? node.value : undefined)
    return at >= 0
  }

  if (!nodes.every(visit)) return null
  endLine()
  return { units, spans, end: at }
}

function readTable(text: string, node: Tree): Table | null {
  const rows: Row[] = []
  let ruler: Table['ruler'] | undefined
  let at = startOf(node)
  for (const row of node.children ?? []) {
    let gap = text.slice(at, startOf(row))
    if (rows.length === 1) {
      ruler = readRuler(gap, at)
      if (!ruler) return null
      gap = gap.slice(ruler.gap.length).replace(/^[^\n]*/, '')
    }
    const cells: Cell[] = []
    for (const cell of row.children ?? []) {
      const raw = text.slice(startOf(cell), endOf(cell))
      const pipe = /^\|?/.exec(raw)![0].length
      if ((cell.children ?? []).length === 0) {
        // the first space stays in front of what is typed here
        const split = pipe + Number(isBlank(raw[pipe]))
        cells.push({ text: '', inline: { units: [], spans: [] }, before: raw.slice(0, split), after: raw.slice(split) })
        continue
      }
      const first = startOf(cell.children![0])
      const from = first >= 0 ? first : startOf(cell) + /^\|?[ \t]*/.exec(raw)![0].length
      const inline = readInline(text, cell.children!, from, 0, true)
      if (!inline) return null
      cells.push({
        text: text.slice(from, inline.end),
        inline,
        before: text.slice(startOf(cell), from),
        after: text.slice(inline.end, endOf(cell)),
      })
    }
    const last = cells[cells.length - 1]
    const tail = /\|([ \t]+)$/.exec(last?.after ?? '')?.[1] ?? ''
    if (tail) last.after = last.after.slice(0, -tail.length)
    rows.push({ gapAt: startOf(row) - gap.length, gap, cells, tail })
    at = endOf(row)
  }
  ruler ??= readRuler(text.slice(at, endOf(node)), at)
  return ruler ? { rows, ruler } : null
}

/** the line of dashes under the header, `text` begins right behind the header */
function readRuler(text: string, gapAt: number): Table['ruler'] | undefined {
  const m = /^([ \t]*\n[ \t>]*)([^\n]*)/.exec(text)
  if (!m) return undefined
  const [line, spaces] = [m[2].trimEnd(), /[ \t]*$/.exec(m[2])![0]]
  const open = line.startsWith('|') ? '|' : ''
  const close = line.length > 1 && line.endsWith('|') ? '|' : ''
  const cells = line.slice(open.length, line.length - close.length).split('|')
  return { gapAt, gap: m[1], open, cells, close: close + spaces }
}

/** the lines of a code block, its fences go to `head` and `foot` */
function readCode(text: string, leaf: Leaf): Line[] | undefined {
  const value = leaf.node.value ? leaf.node.value.split('\n') : []
  const raw = text.slice(leaf.start, leaf.end)
  const fence = /^(`{3,}|~{3,})/.exec(raw)?.[0]
  let from = leaf.start
  let end = leaf.end
  if (fence) {
    const first = raw.indexOf('\n')
    leaf.head = first === -1 ? raw : raw.slice(0, first)
    const last = raw.lastIndexOf('\n')
    const closing = new RegExp(`^[ \\t>]*${fence[0]}{${fence.length},}[ \\t]*$`)
    if (last !== -1 && closing.test(raw.slice(last + 1))) {
      leaf.foot = raw.slice(last)
      end = leaf.start + last
    } else {
      leaf.open = true
    }
    from += leaf.head.length + 1
  }
  const lines: Line[] = []
  for (const content of value) {
    if (from > end) return undefined
    const next = text.indexOf('\n', from)
    const to = next === -1 || next > end ? end : next
    lines.push({ text: content, from, to })
    from = to + 1
  }
  if (leaf.open) leaf.foot = text.slice(Math.min(from - 1, leaf.end), leaf.end)
  return lines
}

/** Reads `nodes`, which lie in `text` from `from` on. */
export function readBlocks(text: string, nodes: Tree[], from: number): Reading {
  const leaves: Leaf[] = []
  let previousEnd = from

  const add = (node: Tree, block: number, path: Box[], start: number, end: number): Leaf => {
    let opens = path.length
    while (opens > 0 && path[opens - 1].leaf === -1) opens--
    for (let i = opens; i < path.length; i++) {
      path[i].leaf = leaves.length
      path[i].open = text.slice(path[i].start, i + 1 < path.length ? path[i + 1].start : start)
    }
    const before = text.slice(previousEnd, opens < path.length ? path[opens].start : start)
    const tail = leaves.length > 0 ? /^[ \t]*/.exec(before)![0] : ''
    const lineStart = before.lastIndexOf('\n') + 1
    if (leaves.length > 0) leaves[leaves.length - 1].tail = tail
    const leaf: Leaf = {
      node,
      index: leaves.length,
      block,
      path,
      opens,
      gapAt: previousEnd + tail.length,
      gap: before.slice(tail.length, lineStart),
      lead: before.slice(Math.max(lineStart, tail.length)),
      start,
      end,
      tail: '',
      head: '',
      foot: '',
    }
    if (opens < path.length) path[opens].lead = leaf.lead
    leaves.push(leaf)
    previousEnd = end
    return leaf
  }

  const visit = (node: Tree, block: number, path: Box[], previous: List | undefined, list?: List): List | undefined => {
    if (node.type === 'list') {
      const same = previous && Boolean(previous.node.ordered) === Boolean(node.ordered)
      const own: List = { node, items: [], previous: same ? previous : undefined }
      for (const item of node.children ?? []) visit(item, block, path, undefined, own)
      return own
    }
    if (BOXES.has(node.type)) {
      const box: Box = {
        node,
        parent: path[path.length - 1],
        list,
        place: list?.items.length ?? 0,
        start: startOf(node),
        leaf: -1,
        lead: undefined,
        open: '',
      }
      list?.items.push(box)
      const inner = [...path, box]
      let last: List | undefined
      for (const child of node.children ?? []) last = visit(child, block, inner, last)
      if (box.leaf === -1) add({ type: 'empty' }, block, inner, endOf(node), endOf(node))
      return undefined
    }

    const children = node.children ?? []
    const first = children[0] ? startOf(children[0]) : -1
    let start = startOf(node)
    if (node.type === 'paragraph') {
      // the box of a task is not part of its text
      const box = path.length > 0 && path[path.length - 1].leaf === -1 && path[path.length - 1].node.checked != null
      start = first >= 0 ? first : start + /^(?:\[[^\]]\])?\s*/.exec(box ? text.slice(start, start + 100) : '')![0].length
      while (isBlank(text[start])) start++
    }
    const leaf = add(node, block, path, start, endOf(node))
    if (node.type === 'html') {
      leaf.inline = node.value!.includes('\n') ? undefined : (readInline(text, [node], start, 0) ?? undefined)
    } else if (node.type === 'paragraph' || node.type === 'heading') {
      // an address found in the text has no place of its own
      const marks = node.type === 'heading' && first < 0 ? /^(?:#{1,6}[ \t]+)?/.exec(text.slice(start, start + 100))![0].length : 0
      const content = children.length === 0 ? leaf.end : Math.max(first, start + marks)
      const inline = readInline(text, children, content, quotesAround(path))
      if (inline) {
        leaf.inline = inline
        if (node.type === 'heading') {
          leaf.head = text.slice(start, content)
          leaf.foot = text.slice(inline.end, leaf.end)
        } else {
          previousEnd = leaf.end = inline.end
        }
      }
    } else if (node.type === 'table') {
      leaf.table = readTable(text, node) ?? undefined
    } else if (node.type === 'code') {
      leaf.lines = readCode(text, leaf)
    }
    return undefined
  }

  let last: List | undefined
  nodes.forEach((node, i) => {
    last = visit(node, i, [], last)
  })
  if (leaves.length > 0) leaves[leaves.length - 1].tail = /^[ \t]*/.exec(text.slice(previousEnd))![0]
  return { text, leaves }
}
