// Carries an edit over to the source text of the blocks it was made in.
//
// The editor knows a block only the way its serializer writes it. Written back
// like that, a block with one new word would lose everything the source spells
// differently: escapes, entities, bare addresses, line breaks, list markers,
// numbers, table padding. So three texts of the same blocks are compared: the
// source, what the serializer made of it before the edit, and what it makes of
// it now. The first two match one to one; the last two differ by the edit. What
// is in both comes from the source, only the rest from the serializer.
//
// The result counts only if it reads as the same document as the new text.

import { matchBlocks } from './blockMatch'
import {
  cellKey,
  compareLeaves,
  compareUnits,
  leafKey,
  matchColumns,
  matchRows,
  sameUnits,
  twins,
  unknown,
  type Matched,
  type Origin,
} from './compareBlocks'
import { ADDRESS, isSelfLink, moveBy, parseBlocks, sameBlocks, type Tree } from './markdownTree'
import {
  HARD_BREAK,
  SOFT_BREAK,
  linePrefix,
  quotesAround,
  readBlocks,
  type Box,
  type Inline,
  type Leaf,
  type List,
  type Reading,
  type Span,
  type Unit,
} from './readBlocks'

/** a list directly before or after the blocks, which must not merge with theirs */
export interface Neighbour {
  ordered: boolean
  bullet: string
}

/** some blocks as they were before the edit */
export interface OldBlocks {
  /** their source, from the start of the first line, with LF line ends */
  source: string
  /** the serializer's text of them */
  before: string
  /** line ends in `source` that differ from those of the file, by offset */
  oddEnds: ReadonlyMap<number, string>
}

export interface Edit {
  /** the blocks that stood here, if any */
  here?: OldBlocks
  /** blocks deleted elsewhere in the document, which may have been moved here */
  gone: OldBlocks[]
  /** the new blocks, and the text they were parsed from */
  after: Reading
  nodes: Tree[]
  /** labels of the footnotes defined in the document before and after the edit */
  labelsBefore: string[]
  labelsAfter: string[]
  previous?: Neighbour
  next?: Neighbour
  /** nothing follows the blocks in the document */
  atEnd: boolean
  /** how many characters may still be parsed to find out which escapes are needed */
  budget: { left: number }
}

export interface Replayed {
  text: string
  /** whether it still begins with the first old block, and ends with the last one */
  starts: boolean
  ends: boolean
  /** the marker of the list it ends with, if any */
  bullet: string
  /** line ends that differ from those of the file, by their number in `text` */
  oddEnds: ReadonlyMap<number, string>
}

const hasBlankLine = (gap: string) => gap.indexOf('\n') !== gap.lastIndexOf('\n')

// ---------------------------------------------------------------- output

type Piece = string | { plain: string; safe: string; choice: number }

/** the pieces and choices of one leaf */
interface Body {
  leaf: Leaf
  pieces: [number, number]
  choices: [number, number]
}

/**
 * The new text. A character may have two spellings, the plain one and the
 * serializer's escaped one; which of them is needed is decided at the end.
 */
class Output {
  pieces: Piece[] = []
  bodies: Body[] = []
  choices = 0
  oddEnds = new Map<number, string>()
  private breaks = 0
  /** pieces before this one are complete */
  private sealed = 0

  constructor(
    private source: string,
    private sourceEnds: ReadonlyMap<number, string> | undefined,
  ) {}

  add(text: string) {
    if (!text) return
    const last = this.pieces.length - 1
    if (last >= this.sealed && typeof this.pieces[last] === 'string') this.pieces[last] += text
    else this.pieces.push(text)
    if (this.sourceEnds?.size) for (const ch of text) if (ch === '\n') this.breaks++
  }

  /** a stretch of the source, as it is */
  copy(from: number, to: number) {
    if (this.sourceEnds?.size) {
      let n = this.breaks
      for (let i = from; i < to; i++) {
        if (this.source[i] !== '\n') continue
        const odd = this.sourceEnds.get(i)
        if (odd !== undefined) this.oddEnds.set(n, odd)
        n++
      }
    }
    this.add(this.source.slice(from, to))
  }

  either(plain: string, safe: string, choice = this.choices++) {
    this.pieces.push({ plain, safe, choice })
  }

  /** text of the serializer, whose escapes may not all be needed */
  loose(text: string) {
    text.split(/(\\[!-/:-@[-`{-~])/).forEach((part, i) => (i % 2 ? this.either(part[1], part) : this.add(part)))
  }

  /** what `write` adds can be built on its own */
  body(leaf: Leaf, write: () => void) {
    const [piece, choice] = [this.pieces.length, this.choices]
    this.sealed = piece
    write()
    this.sealed = this.pieces.length
    this.bodies.push({ leaf, pieces: [piece, this.pieces.length], choices: [choice, this.choices] })
  }

  build(safe: ReadonlySet<number>, from = 0, to = this.pieces.length): string {
    let text = ''
    for (let i = from; i < to; i++) {
      const piece = this.pieces[i]
      text += typeof piece === 'string' ? piece : safe.has(piece.choice) ? piece.safe : piece.plain
    }
    return text
  }
}

// ---------------------------------------------------------------- lists and quotes

/** the character that tells one list from the next: `-`, or the `.` in `1.` */
export const bulletOf = (open: string) => /^(?:\d+([.)])|([-*+]))/.exec(open)?.slice(1).find(Boolean) ?? ''
const digitsOf = (open: string) => /^\d*/.exec(open)![0]

/** splits `- [ ] ` behind its marker into spaces, box, spaces */
const behindMarker = (open: string) => /^(?:\d+[.)]|[-*+])?(\s*)(\[[^\]]\])?([\s\S]*)$/.exec(open)!.slice(1, 4)

const columns = (text: string, from = 0) => {
  let column = from
  for (const ch of text) column = ch === '\t' ? column + 4 - (column % 4) : column + 1
  return column
}

/** what a line inside a box begins with, `line` being what stands in front of the box */
function inside(box: Box, line: string, open: string): string {
  if (box.node.type === 'blockquote') return `${line}${/^>[ \t]/.test(open) || open === '>' ? '> ' : '>'}`
  if (box.node.type === 'footnoteDefinition') return `${line}    `
  const [, marker, spaces, rest] = /^(\S*)([ \t]*)([^]*)$/.exec(open)!
  const at = columns(line)
  const content = columns(marker + spaces, at) - at
  // one space counts if the content is on the next line or is indented code
  const usual = spaces !== '' && !rest.startsWith('\n') && content - marker.length <= 4
  return line + ' '.repeat(usual ? content : marker.length + 1)
}

/** the break before a line of code or HTML; an empty line gets no spaces */
const lineStart = (content: string, cont: string) => `\n${content ? cont : cont.trimEnd()}`

// ---------------------------------------------------------------- writing

interface Placed {
  /** lines inside may start the way they do in the source */
  keeps: boolean
  /** what they start with otherwise */
  cont: string
}

/**
 * How much of the source's spelling a text may take over: all of it (0), its
 * characters but not its marks (1), nothing (2). Texts are named by `leaf` or,
 * in a table, `leaf:row:cell`. `box:leaf` is set if the markers, gaps and
 * indentation in front of a leaf are not those of the source.
 */
type Levels = ReadonlyMap<string, number>
const NOTHING_KEPT = 2

class Replay {
  private readonly out: Output
  private readonly source: Reading | undefined
  private readonly before: Reading | undefined
  private readonly twin: (Leaf | undefined)[] = []
  private readonly matched: Matched
  private readonly placed = new Map<Box, Placed>()
  /** the source of a new box, and the serializer's old text of a source box */
  private readonly boxes = new Map<Box, Box>()
  private readonly oldBoxes = new Map<Box, Box>()
  private readonly bullets = new Map<List, string>()
  private readonly kins = new Map<List, Box | undefined>()
  /** the number all items of a source list have, if they do */
  private readonly sameNumbers = new Map<List, string>()
  /** lists whose first item now stands right behind another marker, `3. - a` */
  private readonly inlined = new Set<List>()
  /** how a line break is written: like the others here, else with a backslash */
  private readonly breakMark: string
  /**
   * Texts nobody edited, in the new tree and in the source, where the serializer
   * does not write what the source shows. Copied, they read as in the source.
   */
  readonly copied = new Map<Tree, Tree>()

  constructor(
    private readonly edit: Edit,
    private readonly old: Old | undefined,
    private readonly levels: Levels,
  ) {
    this.source = old?.source
    this.before = old?.before
    this.out = new Output(old?.source.text ?? '', old?.oddEnds)
    this.matched = old?.matched ?? { origin: edit.after.leaves.map(() => -1), units: new Map() }
    if (old) this.twin = twins(old.source, old.before)
    const breaks = (this.source?.leaves ?? []).flatMap((l) => (l.inline?.units ?? []).filter((u) => u.key === HARD_BREAK))
    this.breakMark = breaks.length > 0 && breaks.every((u) => this.source!.text[u.from] !== '\\') ? '  ' : '\\'
    this.mapBoxes()
  }

  private get leaves() {
    return this.edit.after.leaves
  }

  /** whether the new blocks begin with the first old one that stood here, and end with the last */
  get starts() {
    return this.old !== undefined && this.old.here > 0 && this.sourceOf(0)?.index === 0
  }

  get ends() {
    return this.sourceOf(this.leaves.length - 1)?.index === (this.old?.here ?? 0) - 1
  }

  get lastBullet() {
    const list = this.leaves[this.leaves.length - 1].path[0]?.list
    return list ? this.bullet(list) : ''
  }

  private level(k: number, cell = ''): number {
    return Math.max(this.levels.get(`${k}`) ?? 0, this.levels.get(`${k}${cell}`) ?? 0)
  }

  private sourceOf(k: number): Leaf | undefined {
    return this.level(k) === NOTHING_KEPT ? undefined : this.twin[this.matched.origin[k]]
  }

  private mapBoxes() {
    this.twin.forEach((s, j) => s?.path.forEach((box, d) => this.oldBoxes.set(box, this.before!.leaves[j].path[d])))
    const pairs = this.leaves.map((leaf, k) => [leaf.path, this.sourceOf(k)?.path ?? []] as const)
    for (const [now, was] of pairs) {
      for (let d = 0; d < now.length && now[d].node.type === was[d]?.node.type; d++) {
        const known = this.boxes.get(now[d])
        if (known && known !== was[d]) break
        this.boxes.set(now[d], was[d])
      }
    }
    // indented or lifted items: compare from the inside
    for (const [now, was] of pairs) {
      for (let d = 1; d <= now.length && now[now.length - d].node.type === was[was.length - d]?.node.type; d++) {
        const box = now[now.length - d]
        if (!this.boxes.has(box)) this.boxes.set(box, was[was.length - d])
      }
    }
  }

  // -------------------------------------------------------------- boxes

  /** an item of the source list that `list` continues */
  private kin(list: List): Box | undefined {
    if (!this.kins.has(list)) {
      const alike = (box: Box | undefined) => box?.list && Boolean(box.list.node.ordered) === Boolean(list.node.ordered)
      const item = list.items.find((box) => alike(this.boxes.get(box)))
      this.kins.set(list, item && this.boxes.get(item))
    }
    return this.kins.get(list)
  }

  /** `-`, `*`, `+`, or the `.` or `)` behind a number; two lists in a row need different ones */
  private bullet(list: List): string {
    const known = this.bullets.get(list)
    if (known) return known
    const ordered = Boolean(list.node.ordered)
    const { previous, next } = this.edit
    const nodes = this.edit.nodes
    const above = list.previous
      ? this.bullet(list.previous)
      : list.node === nodes[0] && previous?.ordered === ordered
        ? previous.bullet
        : undefined
    const below = list.node === nodes[nodes.length - 1] && next?.ordered === ordered ? next.bullet : undefined
    let bullet = bulletOf((this.kin(list) ?? list.items[0]).open)
    if (bullet === above || bullet === below) {
      const others = (ordered ? ['.', ')'] : ['-', '*', '+']).filter((b) => b !== above)
      bullet = others.find((b) => b !== below) ?? others[0]
    }
    this.bullets.set(list, bullet)
    return bullet
  }

  private number(box: Box): string {
    const now = digitsOf(box.open)
    // the first one counts, whatever the others say
    if (box.place === 0) return now
    const src = this.boxes.get(box)
    if (src?.list?.node.ordered && now === digitsOf(this.oldBoxes.get(src)?.open ?? '')) return digitsOf(src.open)
    // a list that says 1. 1. 1. goes on like that
    const kin = this.kin(box.list!)?.list
    if (!kin) return now
    if (!this.sameNumbers.has(kin)) {
      const [first, ...others] = kin.items.map((item) => digitsOf(item.open))
      this.sameNumbers.set(kin, others.length > 0 && others.every((n) => n === first) ? first : '')
    }
    return this.sameNumbers.get(kin) || now
  }

  private itemOpen(box: Box, keeps: boolean, empty: boolean, plain: boolean): string {
    const list = box.list!
    const marker = (list.node.ordered ? (plain ? digitsOf(box.open) : this.number(box)) : '') + this.bullet(list)
    const src = this.boxes.get(box)
    const kin = src ?? this.kin(list)
    let [spaces, check = '', gap] = behindMarker(box.open)
    if (kin && !plain) {
      const was = behindMarker(kin.open)
      const wasMarker = /^\S*/.exec(kin.open)![0]
      if (src && src.node.checked === box.node.checked) {
        ;[, check = '', gap] = was
      } else if (src && check && was[1]) {
        gap = was[2]
      }
      spaces = was[0]
      if (spaces.includes('\n') && (!keeps || !src)) spaces = ' '
      if (/^ {2,4}$/.test(spaces) && src) {
        // the content stays where it is if there is room for a longer number
        spaces = ' '.repeat(Math.max(1, spaces.length - Math.max(0, marker.length - wasMarker.length)))
      }
    }
    if (empty) return (marker + spaces + check).trimEnd()
    return marker + (spaces || ' ') + check + (check ? gap || ' ' : gap.trimStart())
  }

  /** writes what opens the boxes that begin with leaf `k` */
  private openBoxes(leaf: Leaf, line: string, keeps: boolean, plain: boolean) {
    for (let d = leaf.opens; d < leaf.path.length; d++) {
      const box = leaf.path[d]
      const src = this.boxes.get(box)
      const own = keeps && !plain && src !== undefined && src.parent === (box.parent && this.boxes.get(box.parent))
      const last = d === leaf.path.length - 1
      let open = box.open
      if (d > leaf.opens && box.list && src?.lead !== undefined) this.inlined.add(box.list)
      if (box.node.type === 'listItem') open = this.itemOpen(box, own, last && leaf.node.type === 'empty', plain)
      else if (src) open = own && !(last && leaf.node.type === 'empty') ? src.open : src.open.trimEnd() + (/\s$/.test(box.open) ? ' ' : '')
      const cont = inside(box, line, open)
      const wasLine = d === leaf.opens ? src?.lead : undefined
      keeps =
        own &&
        (d === leaf.opens ? wasLine === line : src!.lead === undefined) &&
        cont.length <= inside(src!, line, src!.open).length
      if (own && open === src!.open) this.out.copy(src!.start, src!.start + open.length)
      else this.out.add(open)
      this.placed.set(box, { keeps, cont })
      line = cont
    }
  }

  // -------------------------------------------------------------- blocks

  run(): Output {
    const { origin } = this.matched
    const seen = new Set<Leaf>()
    const lastUse = new Map(this.leaves.map((_, k) => [this.sourceOf(k), k]))
    this.leaves.forEach((leaf, k) => {
      const src = this.sourceOf(k)
      const old = src && this.before!.leaves[origin[k]]
      const outer = leaf.path[leaf.opens - 1]
      const { keeps, cont } = outer ? this.placed.get(outer)! : { keeps: true, cont: '' }
      const outerSrc = outer && this.boxes.get(outer)
      const plain = this.levels.has(`box:${k}`)
      const inPlace =
        src !== undefined &&
        !plain &&
        !seen.has(src) &&
        keeps &&
        src.opens === leaf.opens &&
        src.path[src.opens - 1] === outerSrc
      if (src) seen.add(src)

      if (k > 0) {
        const blank = hasBlankLine(leaf.gap)
        const follows = src !== undefined && this.sourceOf(k - 1)?.index === src.index - 1
        if (
          inPlace &&
          src.gap !== '' &&
          blank === hasBlankLine(old!.gap) &&
          (follows || !blank || hasBlankLine(src.gap))
        ) {
          this.out.copy(src.gapAt, src.gapAt + src.gap.length)
        } else {
          this.out.add(blank ? `\n${cont.trimEnd()}\n` : '\n')
        }
      }

      const box = leaf.path[leaf.opens]
      let lead = cont
      if (box) {
        const kin = this.boxes.get(box) ?? (box.list && this.kin(box.list))
        const fits = (b: Box | undefined) => b?.lead !== undefined && b.parent === outerSrc
        const beside = fits(kin) ? kin : kin?.list?.items.find(fits)
        if (keeps && beside && !plain && !(box.list && this.inlined.has(box.list))) lead = beside.lead!
      } else if (inPlace) {
        lead = src.lead
      }
      this.out.add(lead)
      this.openBoxes(leaf, lead, keeps, plain)

      const inner = leaf.path[leaf.path.length - 1]
      const own = inner ? this.placed.get(inner)! : { keeps: true, cont: '' }
      const sameLines =
        src !== undefined &&
        own.keeps &&
        src.path.length === leaf.path.length &&
        src.path[src.path.length - 1] === (inner && this.boxes.get(inner))
      this.out.body(leaf, () => this.content(k, leaf, sameLines, own.cont))
      if (src && lastUse.get(src) === k) this.out.add(src.tail)
    })
    return this.out
  }

  private content(k: number, leaf: Leaf, sameLines: boolean, cont: string) {
    const { out } = this
    const { type } = leaf.node
    const src = this.sourceOf(k)
    const old = src && this.before!.leaves[this.matched.origin[k]]
    if (type === 'empty') return
    const closed = !src?.open || this.isLast(leaf)
    if (src && old && sameLines && closed && !this.matched.units.has(k) && this.level(k) === 0 && leafKey(leaf) === leafKey(old)) {
      if (leaf.inline && leafKey(src) !== leafKey(old)) this.copied.set(leaf.node, src.node)
      out.copy(src.start, src.end)
      return
    }
    if (leaf.inline) return this.textBlock(k, leaf, src, old, sameLines, cont)
    if (leaf.table) return this.table(leaf, src, old, sameLines, cont)
    if (leaf.lines) return this.code(leaf, src, old, sameLines, cont)
    // HTML and rules are never edited, only moved
    const lines = (leaf.node.value ?? this.edit.after.text.slice(leaf.start, leaf.end)).split('\n')
    out.add(lines.map((line, i) => (i === 0 ? line : lineStart(line, cont) + line)).join(''))
  }

  private textBlock(k: number, leaf: Leaf, src: Leaf | undefined, old: Leaf | undefined, sameLines: boolean, cont: string) {
    const inline = leaf.inline!
    const sameHeading =
      src !== undefined &&
      leaf.node.type === 'heading' &&
      src.node.type === 'heading' &&
      src.node.depth === leaf.node.depth &&
      src.inline !== undefined &&
      src.inline.units.length > 0 &&
      inline.units.length > 0 &&
      // # stands before a single line only, an underline has a line of its own
      (src.foot.includes('\n') ? sameLines : !inline.units.some((u) => u.key === SOFT_BREAK || u.key === HARD_BREAK))
    this.out.add(sameHeading ? src.head : leaf.head)
    let origin = this.matched.units.get(k)
    if (!origin) {
      origin = unknown(inline)
      if (old?.inline?.units.length === inline.units.length) {
        origin.part.fill(this.matched.origin[k])
        origin.unit.forEach((_, i) => (origin!.unit[i] = i))
      }
    }
    const level = this.level(k)
    const partOf = (p: number) => {
      const s = level === NOTHING_KEPT ? undefined : this.twin[p]?.inline
      const b = this.before?.leaves[p].inline
      return s && b && { source: known(s, b), before: b }
    }
    // the lines of a paragraph that was joined to this one began the same way
    const box = src?.path[src.path.length - 1]
    const lines = (p: number) => sameLines && this.twin[p] !== undefined && this.twin[p]!.path[this.twin[p]!.path.length - 1] === box
    this.inline(inline, origin, partOf, level === 0, lines, cont)
    if (sameHeading) this.out.copy(src.end - src.foot.length, src.end)
    else this.out.add(leaf.foot.replace(/\n[ \t>]*/g, `\n${cont}`))
  }

  /** Writes text with its marks. `lines` tells whose line starts are still good. */
  private inline(
    now: Inline,
    origin: Origin,
    partOf: (part: number) => { source: Known; before: Inline } | undefined,
    marksToo: boolean,
    lines: (part: number) => boolean,
    cont: string,
  ) {
    const { out } = this
    const text = this.edit.after.text
    const parts = new Map<number, ReturnType<typeof partOf>>()
    const part = (p: number) => {
      if (!parts.has(p)) parts.set(p, p === -1 ? undefined : partOf(p))
      return parts.get(p)
    }

    const marks = spell(now, origin, marksToo ? part : () => undefined, lines)
    // marks around the same text nest the way they do in the source
    const inner = (mark: Mark) => Number(mark.span.node.type === 'inlineCode')
    marks.sort(
      (x, y) =>
        x.from - y.from ||
        y.to - x.to ||
        inner(x) - inner(y) ||
        (x.was !== undefined && y.was !== undefined ? x.was - y.was : x.order - y.order),
    )
    const opening = new Map<number, Mark[]>()
    const closing = new Map<number, Mark[]>()
    for (const mark of marks) {
      opening.set(mark.from, [...(opening.get(mark.from) ?? []), mark])
      closing.set(mark.to, [mark, ...(closing.get(mark.to) ?? [])])
    }
    const choice = new Map<Mark, number>()
    /** inside an address, where nothing can be escaped */
    let address = false
    /** whether what stands beside it there is at the edge of a line */
    const isEdge = (i: number) => {
      const key = now.units[i]?.key
      return key === undefined || key === SOFT_BREAK || key === HARD_BREAK
    }
    const write = (mark: Mark, side: 'open' | 'close') => {
      const plain = mark.src?.open === ''
      const at = side === 'open' ? mark.src?.openAt : mark.src?.closeAt
      const end = side === 'close' && at !== undefined && !isEdge(mark.to) ? mark.src!.end : undefined
      const markup = mark.src?.[side].slice(0, end && end - at!) ?? ''
      if (mark.src && !mark.bare) {
        if (plain || mark.src.open === '<') address = side === 'open'
        // an address without markup is one only beside a space or punctuation
        if (!plain || !mark.now) return at === undefined ? out.add(markup) : out.copy(at, at + markup.length)
      }
      const own = mark.now![side]
      if (mark.now!.node.type === 'inlineCode') return out.add(own)
      // an address needs no markup around it, unless something in it does
      if (!mark.bare && !plain) return out.loose(own)
      if (!choice.has(mark)) choice.set(mark, out.choices++)
      // & needs an escape only where it could be read as a reference
      out.either(markup, own.replace(/\\&(?!#?[a-z\d]+;)/gi, '&'), choice.get(mark))
    }

    for (let i = 0; i <= now.units.length; i++) {
      closing.get(i)?.forEach((mark) => write(mark, 'close'))
      opening.get(i)?.forEach((mark) => write(mark, 'open'))
      if (i === now.units.length) break
      const unit = now.units[i]
      const src = part(origin.part[i])?.source.units[origin.unit[i]]
      const from = src?.begin !== undefined && !isEdge(i - 1) ? src.begin : src?.from
      const to = src?.end !== undefined && !isEdge(i + 1) ? src.end : src?.to
      const raw = src && this.source!.text.slice(from, to)
      const written = text.slice(unit.from, unit.to)
      if (raw?.includes('\n') && lines(origin.part[i])) {
        out.copy(from!, to!)
      } else if (unit.html) {
        out.add(unit.html.split('\n').map((line, n) => (n === 0 ? line : lineStart(line, cont) + line)).join(''))
      } else if (unit.key === SOFT_BREAK || unit.key === HARD_BREAK || raw?.includes('\n')) {
        if (raw?.includes('\n')) out.add(raw.slice(0, raw.indexOf('\n')))
        // behind an address only spaces make a break
        else if (unit.key === HARD_BREAK) out.either(this.breakMark, this.breakMark === '  ' ? '\\' : '  ')
        out.add(`\n${cont}`)
      } else if (unit.key.startsWith('image ') && raw === undefined) {
        out.loose(written)
      } else if (unit.key.length > 1) {
        // code and other elements are written literally
        out.add(raw ?? written)
      } else if (raw !== undefined && (raw !== unit.key || address)) {
        out.copy(from!, to!)
      } else if (/^&(?!#x)/.test(written) && written.length > 1) {
        // the serializer writes &#x…; only, so this is from inside of HTML
        out.add(written)
      } else if (written !== unit.key && !address) {
        out.either(unit.key, written)
      } else {
        out.add(unit.key)
      }
    }
  }

  private code(leaf: Leaf, src: Leaf | undefined, old: Leaf | undefined, sameLines: boolean, cont: string) {
    const { out } = this
    const lines = leaf.lines!
    const text = this.edit.after.text
    const wasIndented = src?.lines !== undefined && src.head === ''
    const canIndent = lines.length > 0 && lines[0].text.trim() !== '' && lines[lines.length - 1].text.trim() !== '' && !leaf.node.lang
    if (!src?.lines || !old?.lines || (wasIndented && !(canIndent && sameLines))) {
      out.add(text.slice(leaf.start, leaf.start + leaf.head.length))
      for (const line of lines) out.add(lineStart(line.text, cont) + line.text)
      out.add(`\n${cont}${leaf.foot.trim().replace(/^>[> ]*/, '')}`)
      return
    }

    if (!wasIndented) {
      const [, fence, , rest] = /^(`+|~+)[ \t]*(\S*)([^]*)$/.exec(src.head)!
      // a line of the new text must not close the block
      const closing = new RegExp(`^ {0,3}(\\${fence[0]}{3,})[ \\t]*$`)
      const longest = Math.max(0, ...lines.map((l) => closing.exec(l.text)?.[1].length ?? 0))
      const longer = longest >= fence.length ? fence[0].repeat(longest + 1) : fence
      const lang = leaf.node.lang ?? ''
      if (lang === (old.node.lang ?? '')) out.add(longer + src.head.slice(fence.length))
      else out.add(longer + (lang ? /^(?:`+|~+)[ \t]*(\S*)/.exec(leaf.head)![1] + rest : ''))
      this.codeLines(lines, src, old, sameLines, cont)
      const foot = src.open && !(sameLines && this.isLast(leaf)) ? `\n${cont}${fence}` : src.foot
      const closed = foot.replace(/(`+|~+)([ \t]*)$/, (_, _f, spaces: string) => longer + spaces)
      if (sameLines && closed === src.foot) out.copy(src.end - src.foot.length, src.end)
      else out.add(sameLines ? closed : closed.replace(/^\n[ \t>]*/, `\n${cont}`))
    } else {
      this.codeLines(lines, src, old, sameLines, `${cont}    `)
    }
  }

  /** an unclosed fence runs to the end of the file, so it may stay open only there */
  private isLast(leaf: Leaf) {
    return this.edit.atEnd && leaf.index === this.leaves.length - 1
  }

  private codeLines(
    lines: NonNullable<Leaf['lines']>,
    src: Leaf,
    old: Leaf,
    sameLines: boolean,
    cont: string,
  ) {
    const match = matchBlocks(lines.map((l) => l.text), old.lines!.map((l) => l.text))
    // new lines are indented like the others, a fence may stand further in than its box
    const sample = src.lines!.find((l, i) => l.text && (i > 0 || src.head) && this.source!.text.slice(l.from, l.to).endsWith(l.text))
    if (sample && sameLines) cont = this.source!.text.slice(sample.from, sample.to - sample.text.length)
    else if (sameLines && src.head && src.opens === src.path.length) cont = src.lead
    lines.forEach((line, i) => {
      const j = match[i]
      const was = j === null ? undefined : src.lines![j]
      const first = i === 0 && src.head === ''
      if (was && sameLines && !(first !== (j === 0 && src.head === ''))) {
        this.out.copy(first ? was.from : was.from - 1, was.to)
        return
      }
      // the line above ends the way it did
      const above = i === 0 ? -1 : match[i - 1]
      const end = above === -1 ? (src.lines![0]?.from ?? 0) - 1 : above === null ? -1 : src.lines![above].to
      if (!first && sameLines && this.source!.text[end] === '\n') {
        this.out.copy(end, end + 1)
        this.out.add(lineStart(line.text, cont).slice(1) + line.text)
      } else {
        this.out.add((first ? '    ' : lineStart(line.text, cont)) + line.text)
      }
    })
  }

  private table(leaf: Leaf, src: Leaf | undefined, old: Leaf | undefined, sameLines: boolean, cont: string) {
    const { out } = this
    const now = leaf.table!
    const was = src?.table && old?.table ? { source: src.table, before: old.table } : undefined
    const width = Math.max(...now.rows.map((r) => r.cells.length))
    const rows = was ? matchRows(was.before.rows, now.rows) : now.rows.map(() => -1)
    const cols = was ? matchColumns(was.before.rows, now.rows, rows, width) : Array.from({ length: width }, () => -1)
    let headerCells = 0

    now.rows.forEach((r, i) => {
      const source = rows[i] === -1 ? undefined : was!.source.rows[rows[i]]
      const before = rows[i] === -1 ? undefined : was!.before.rows[rows[i]]
      const empty = r.cells.every((c) => c.inline.units.length === 0)
      // a row the editor added to a table that has only a header
      if (before && !source && empty) return
      const style = source ?? was?.source.rows[0]
      const open = style ? style.cells[0]?.before.startsWith('|') : true
      const close = style ? style.cells[style.cells.length - 1]?.after.endsWith('|') : true

      const from = (c: number) => (source && cols[c] !== -1 ? source.cells[cols[c]] : undefined)
      // short rows stay short
      let count = r.cells.length
      while (source && count > 1 && cols[count - 1] !== -1 && !from(count - 1) && r.cells[count - 1].inline.units.length === 0) count--
      if (i === 0) headerCells = count

      if (i > 0) {
        if (sameLines && source?.gap && rows[i - 1] === rows[i] - 1) out.copy(source.gapAt, source.gapAt + source.gap.length)
        else out.add(`\n${cont}`)
      }
      r.cells.slice(0, count).forEach((cell, c) => {
        const s = from(c)
        const b = before && cols[c] !== -1 ? before.cells[cols[c]] : undefined
        const level = this.level(leaf.index, `:${i}:${c}`)
        const isLast = s !== undefined && s === source!.cells[source!.cells.length - 1]
        const pad = s
          ? [s.before.replace(/^\|/, ''), isLast && close ? s.after.replace(/\|$/, '') : s.after]
          : [' ', ' ']
        if (s && cell.inline.units.length > 0 && s.inline.units.length === 0) {
          pad[0] ||= ' '
          pad[1] ||= ' '
        }
        if (c > 0 || open) out.add('|')
        out.add(pad[0])
        if (s && b && level === 0 && cellKey(cell) === cellKey(b)) {
          const cellOf = (table: Leaf, row: number, column: number) => table.node.children![row].children![column]
          if (cellKey(s) !== cellKey(b)) this.copied.set(cellOf(leaf, i, c), cellOf(src!, rows[i], cols[c]))
          out.add(s.text)
        } else if (s && b && level < NOTHING_KEPT) {
          const [origin] = compareUnits([b.inline], [cell.inline])
          const source = known(s.inline, b.inline)
          this.inline(cell.inline, origin, () => ({ source, before: b.inline }), level === 0, () => false, '')
        } else {
          this.inline(cell.inline, unknown(cell.inline), () => undefined, false, () => false, '')
        }
        out.add(pad[1])
      })
      if (close) out.add('|')
      if (source) out.add(source.tail)

      if (i === 0) {
        const ruler = was?.source.ruler
        const cells = Array.from({ length: headerCells }, (_, c) => {
          const align = leaf.node.align?.[c] ?? null
          const kept = cols[c] !== -1 && ruler?.cells[cols[c]] !== undefined
          return kept && (old!.node.align?.[cols[c]] ?? null) === align ? ruler!.cells[cols[c]] : ` ${now.ruler.cells[c].trim()} `
        })
        if (sameLines && ruler) out.copy(ruler.gapAt, ruler.gapAt + ruler.gap.length)
        else out.add(`\n${cont}`)
        out.add((ruler?.open ?? '|') + cells.join('|') + (ruler?.close ?? '|'))
      }
    })
  }
}

/** a text of the source, its pieces numbered like those of the serializer's text */
interface Known {
  units: (Unit | undefined)[]
  spans: Span[]
}

/**
 * The two have the same pieces, unless the source holds something the editor
 * cannot write that way. Then all but that place is known: what is the same
 * from the start and from the end.
 */
function known(source: Inline, before: Inline): Known {
  const [a, b] = [source.units, before.units]
  const shorter = Math.min(a.length, b.length)
  let start = 0
  while (start < shorter && a[start].key === b[start].key) start++
  if (start === a.length && start === b.length) return source
  let end = 0
  while (end < shorter - start && a[a.length - 1 - end].key === b[b.length - 1 - end].key) end++
  const by = b.length - a.length
  const place = (i: number) => (i <= start ? i : i >= a.length - end ? i + by : -1)
  return {
    units: b.map((_, i) => (i < start ? a[i] : i >= b.length - end ? a[i - by] : undefined)),
    spans: source.spans.flatMap((s) => {
      const [from, to] = [place(s.from), place(s.to)]
      return from >= 0 && to > from ? [{ ...s, from, to }] : []
    }),
  }
}

/** the same mark in the source, which has the same text */
const twinOf = (span: Span, source: Known) =>
  source.spans.find((s) => s.node.type === span.node.type && s.from === span.from && s.to === span.to)

/** a link that is just text in the source: an address whose text was edited before */
const isBareAddress = (was: Span, source: Known) =>
  was.node.type === 'link' &&
  source.spans.every((s) => s.node.type !== 'link' || s.to <= was.from || s.from >= was.to || s.open !== '[')

/** a mark or link as it will be written around units[from, to) */
interface Mark {
  from: number
  to: number
  span: Span
  /** its place among the marks of the new text, and of the source */
  order: number
  was?: number
  /** as the source writes it, if it does */
  src?: { open: string; close: string; openAt?: number; closeAt?: number; end?: number }
  /** as the serializer writes it */
  now?: Span
  /** an address that can stand without its markup */
  bare?: boolean
}

/** Takes the markup of marks and links from the source: from where their first known character is. */
function spell(
  now: Inline,
  origin: Origin,
  part: (p: number) => { source: Known; before: Inline } | undefined,
  lines: (part: number) => boolean,
): Mark[] {
  const marks: Mark[] = []
  now.spans.forEach((span, i) => {
    const { from, to } = span
    const mark: Mark = { from, to, span, order: i, now: span, bare: isSelfLink(span.node) }
    marks.push(mark)
    let first = from
    while (first < to && !part(origin.part[first])) first++
    if (first === to) return
    const { source, before } = part(origin.part[first])!
    const sameLines = lines(origin.part[first])
    const at = origin.unit[first]
    const was = before.spans.find((s) => s.from <= at && at < s.to && sameMark(s, span))
    if (!was) return
    const src = twinOf(was, source)
    if (src) {
      if (!sameLines && /\n/.test(src.open + src.close)) return
      mark.was = source.spans.indexOf(src)
      mark.bare = isSelfLink(src.node) && !isSelfLink(span.node)
      // <…> holds an address and nothing else
      const address = now.units.slice(from, to).map((u) => u.key).join('')
      mark.src = src.open === '<' && !ADDRESS.test(address) ? { open: '', close: '' } : src
      return
    }
    // The source divides the same text differently, like two links to one
    // address side by side. It stays that way if nothing in it changed.
    const unchanged = to - from === was.to - was.from && now.units.slice(from, to).every((_, k) => origin.unit[from + k] === was.from + k)
    const inside = source.spans.filter((s) => s.node.type === was.node.type && s.from >= was.from && s.to <= was.to)
    if (unchanged && inside.length > 0 && (sameLines || !inside.some((s) => /\n/.test(s.open + s.close)))) {
      marks.pop()
      const by = from - was.from
      for (const s of inside) {
        marks.push({ from: s.from + by, to: s.to + by, span: s, order: i, was: source.spans.indexOf(s), src: s })
      }
    } else if (isBareAddress(was, source)) {
      mark.src = { open: '', close: '' }
      mark.bare = true
    }
  })
  return marks
}

/** the same kind of mark, or an address whose text was edited */
function sameMark(was: Span, now: Span): boolean {
  if (was.node.type !== now.node.type) return false
  if (was.open === now.open && was.close === now.close) return true
  return isSelfLink(was.node) && was.node.url === now.node.url
}

// ---------------------------------------------------------------- choosing

/** the old blocks in one text; the first `here` leaves stood where the new blocks are */
interface Old {
  source: Reading
  before: Reading
  oddEnds: ReadonlyMap<number, string>
  here: number
  matched: Matched
}

function readOld(edit: Edit): Old | undefined {
  const texts = { source: '', before: '' }
  const nodes: { source: Tree[]; before: Tree[] } = { source: [], before: [] }
  const oddEnds = new Map<number, string>()
  let blocksHere = 0
  for (const old of edit.here ? [edit.here, ...edit.gone] : edit.gone) {
    const s = parseBlocks(old.source, edit.labelsBefore)
    const b = parseBlocks(old.before, edit.labelsBefore)
    // both show the same blocks, or this cannot be used
    if (s.nodes.length !== b.nodes.length) continue
    if (old === edit.here) blocksHere = s.nodes.length
    const put = (part: 'source' | 'before', from: number, more: Tree[], text: string) => {
      if (texts[part]) texts[part] += '\n\n'
      const by = texts[part].length - from
      more.forEach((node) => moveBy(node, by))
      nodes[part].push(...more)
      texts[part] += text
    }
    put('source', s.from, s.nodes, old.source)
    put('before', b.from, b.nodes, old.before)
    for (const [at, end] of old.oddEnds) oddEnds.set(texts.source.length - old.source.length + at, end)
  }
  if (nodes.source.length === 0) return undefined
  const source = readBlocks(texts.source, nodes.source, 0)
  const before = readBlocks(texts.before, nodes.before, 0)
  const here = before.leaves.filter((leaf) => leaf.block < blocksHere).length
  return { source, before, oddEnds, here, matched: compareLeaves(before, edit.after, here) }
}

/**
 * Addresses of links that need no markup even if their text was edited, now or
 * before: `https://…` in the file goes on being what stands there.
 */
function editedAddresses({ source, before }: Old): Set<string> {
  const found = new Set<string>()
  const look = (was: Inline | undefined, src: Inline | undefined) => {
    for (const span of was?.spans ?? []) {
      if (span.node.type !== 'link') continue
      if (!src || !sameUnits(was, src) ? isSelfLink(span.node) : isBareAddress(span, src)) found.add(span.node.url!)
    }
  }
  twins(source, before).forEach((src, j) => {
    const leaf = before.leaves[j]
    look(leaf.inline, src?.inline)
    leaf.table?.rows.forEach((row, r) => row.cells.forEach((cell, c) => look(cell.inline, src?.table?.rows[r]?.cells[c]?.inline)))
  })
  return found
}

const NONE: ReadonlySet<number> = new Set()

/**
 * Takes away the escapes that `ok` can do without. `safe` as it is must be ok.
 * Looks at whole groups first, as most of the time none is needed.
 */
function fewer(safe: ReadonlySet<number>, ok: (safe: ReadonlySet<number>) => boolean, checks: number): ReadonlySet<number> {
  const relax = (group: number[]) => {
    if (group.length === 0 || checks-- <= 0) return
    const rest = new Set(safe)
    for (const choice of group) rest.delete(choice)
    if (ok(rest)) {
      safe = rest
    } else if (group.length > 1) {
      const middle = group.length >> 1
      relax(group.slice(0, middle))
      relax(group.slice(middle))
    }
  }
  relax([...safe])
  // one that was needed beside another may not be needed alone
  if (safe.size < 30) for (const choice of safe) relax([choice])
  return safe
}

/** Writes the new blocks with the source's spelling wherever they were not edited. */
export function replay(edit: Edit): Replayed | null {
  const { after } = edit
  const old = readOld(edit)
  const edited = old ? editedAddresses(old) : new Set<string>()

  const levels = new Map<string, number>()
  for (let round = 0; round < 10; round++) {
    const run = new Replay(edit, old, levels)
    const out = run.run()
    const { text, wrong, shifted } = settle(out, edit, edited, run.copied)
    if (wrong.length === 0) {
      return { text, starts: run.starts, ends: run.ends, bullet: run.lastBullet, oddEnds: out.oddEnds }
    }
    // what does not come out right keeps less of the source, in the end nothing does
    const patient = round < 7 && edit.budget.left > 0
    if (shifted !== undefined && old && patient) {
      const near = [shifted, shifted + 1].filter((k) => k < after.leaves.length)
      const boxes = near.some((k) => !levels.has(`box:${k}`)) ? near : [...after.leaves.keys()]
      const before = levels.size
      boxes.forEach((k) => levels.set(`box:${k}`, 1))
      if (levels.size > before) continue
    }
    const more = patient ? wrong.filter((name) => (levels.get(name) ?? 0) < NOTHING_KEPT) : []
    const all = after.leaves.map((leaf) => `${leaf.index}`)
    if (more.length === 0 && all.every((name) => levels.get(name) === NOTHING_KEPT)) return null
    for (const name of more) {
      const inText = name.includes(':') || after.leaves[Number(name)].inline !== undefined
      levels.set(name, inText ? (levels.get(name) ?? 0) + 1 : NOTHING_KEPT)
    }
    if (more.length === 0) all.forEach((name) => levels.set(name, NOTHING_KEPT))
  }
  return null
}

interface Settled {
  text: string
  /** the names of the texts that do not read as wanted either way */
  wrong: string[]
  /** the first leaf that ended up in another place, or in pieces */
  shifted?: number
}

/** Decides on the escapes. */
function settle(
  out: Output,
  { after, nodes, labelsAfter, budget }: Edit,
  edited: ReadonlySet<string>,
  copied: ReadonlyMap<Tree, Tree>,
): Settled {
  const asCopied = (node: Tree): Tree =>
    copied.get(node) ?? (node.children ? { ...node, children: node.children.map(asCopied) } : node)
  const shows = copied.size > 0 ? asCopied : (node: Tree) => node
  const wanted = nodes.map(shows)
  const parse = (text: string) => {
    budget.left -= text.length
    return parseBlocks(text, labelsAfter)
  }
  const read = (safe: ReadonlySet<number>) => {
    const text = out.build(safe)
    const parsed = parse(text)
    return { text, parsed, ok: sameBlocks(parsed.nodes, wanted, edited) }
  }
  // a long text takes long to parse and gets few checks
  const checksFor = (length: number) => (budget.left > 0 ? Math.min(300, Math.ceil(300_000 / (length + 1))) : 0)
  const plain = read(NONE)
  if (plain.ok) return { text: plain.text, wrong: [] }

  // each block by itself first, that is cheap
  const choicesOf = (body: Body) => Array.from({ length: body.choices[1] - body.choices[0] }, (_, i) => body.choices[0] + i)
  let safe = new Set<number>()
  for (const body of out.bodies) {
    const own = choicesOf(body)
    if (own.length === 0) continue
    const prefix = new RegExp(`\\n${linePrefix(quotesAround(body.leaf.path))}`, 'g')
    const alone = (set: ReadonlySet<number>) => {
      const text = out.build(set, ...body.pieces).replace(prefix, '\n')
      return sameBlocks(parse(text).nodes, [body.leaf.node], edited)
    }
    if (alone(NONE)) continue
    const all = new Set(own)
    for (const choice of alone(all) ? fewer(all, alone, checksFor(out.build(all, ...body.pieces).length)) : all) safe.add(choice)
  }
  const whole = (set: ReadonlySet<number>) => read(set).ok
  let result = safe.size > 0 ? read(safe) : plain
  if (result.ok) {
    // in its place a block may need fewer still
    const checks = result.text.length * safe.size < 250_000 && budget.left > 0 ? 2 * safe.size : 0
    return { text: checks > 0 ? out.build(fewer(safe, whole, checks)) : result.text, wrong: [] }
  }

  // then those that read differently where they stand
  const differing = () => {
    const { text, nodes: written, from } = result.parsed
    return differingLeaves(readBlocks(text, written, from), after, edited, shows)
  }
  for (const some of [new Set(differing().wrong.map((name) => parseInt(name))), new Set(after.leaves.keys())]) {
    const more = out.bodies.filter((body) => some.has(body.leaf.index)).flatMap(choicesOf).filter((c) => !safe.has(c))
    if (more.length === 0) continue
    const now = read(new Set([...safe, ...more]))
    if (now.ok) {
      const found = fewer(new Set([...safe, ...more]), whole, checksFor(now.text.length))
      return { text: out.build(found), wrong: [] }
    }
    result = now
    safe = new Set([...safe, ...more])
  }
  return { text: result.text, ...differing() }
}

/** the leaves and table cells of `wanted` that `written` does not show, `shows` being what each should show */
function differingLeaves(
  written: Reading,
  wanted: Reading,
  edited: ReadonlySet<string>,
  shows: (node: Tree) => Tree,
): Omit<Settled, 'text'> {
  const samePlace = (a: Leaf, b: Leaf) =>
    a.path.length === b.path.length &&
    a.path.every((box, i) => box.node.type === b.path[i].node.type && box.node.checked === b.path[i].node.checked) &&
    a.opens === b.opens &&
    a.path.every((box, i) => box.place === b.path[i].place && box.list?.node.start === b.path[i].list?.node.start)
  const same = (a: Leaf | undefined, b: Leaf | undefined) =>
    a !== undefined &&
    b !== undefined &&
    samePlace(a, b) &&
    (a.node.type === 'empty' ? b.node.type === 'empty' : sameBlocks([a.node], [shows(b.node)], edited))
  const [a, b] = [written.leaves, wanted.leaves]
  let first = 0
  while (first < b.length && same(a[first], b[first])) first++
  let last = 0
  while (last < b.length - first && same(a[a.length - 1 - last], b[b.length - 1 - last])) last++
  const wrong: string[] = []
  let shifted: number | undefined
  for (let k = first; k < b.length - last; k++) {
    if (a.length !== b.length) wrong.push(`${k}`)
    else if (!same(a[k], b[k])) wrong.push(...differingCells(a[k].node, shows(b[k].node), edited).map((cell) => `${k}${cell}`))
    if (a.length !== b.length || !samePlace(a[k], b[k])) shifted ??= k
  }
  if (wrong.length === 0) wrong.push(`${Math.min(first, b.length - 1)}`)
  return { wrong, shifted }
}

/** the cells that differ as `:row:cell`, or nothing at all if it is not only cells */
function differingCells(written: Tree, wanted: Tree, edited: ReadonlySet<string>): string[] {
  const rows = wanted.children ?? []
  if (written.type !== 'table' || wanted.type !== 'table' || written.children?.length !== rows.length) return ['']
  const text = (cell: Tree | undefined): Tree[] => [{ type: 'paragraph', children: cell?.children ?? [] }]
  const out = rows.flatMap((row, r) =>
    (row.children ?? []).flatMap((cell, c) =>
      sameBlocks(text(written.children![r].children?.[c]), text(cell), edited) ? [] : [`:${r}:${c}`],
    ),
  )
  return out.length > 0 ? out : ['']
}
