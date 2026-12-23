import { toString as mdastToString } from 'mdast-util-to-string'
import type { Eol } from './markdownFile'
import { matchBlocks } from './blockMatch'
import { endOf, footnoteLabels, parseTree, startOf, type Tree } from './markdownTree'
import { readBlocks } from './readBlocks'
import { bulletOf, replay, type Neighbour, type OldBlocks, type Replayed } from './replay'

export interface SourceBlocks {
  leading: string
  blocks: { text: string; gapAfter: string }[]
}

export interface Baseline {
  source: SourceBlocks
  normalized: string[]
  /** labels of the footnotes the document defines */
  footnotes: string[]
}

interface TypedBlock {
  type: string
  node: Tree
  text: string
  gapAfter: string
}

interface Split {
  leading: string
  blocks: TypedBlock[]
  tree: Tree
}

const LINE_END = /\r\n|\r|\n/g

/** Turns places in the text with LF line ends into places in `md`, asked for in ascending order. */
function placesIn(md: string): (at: number) => number {
  const cuts = md.includes('\r\n') ? [...md.matchAll(/\r\n/g)].map((m, i) => m.index - i) : []
  let n = 0
  return (at) => {
    while (n < cuts.length && cuts[n] < at) n++
    return at + n
  }
}

function split(md: string): Split {
  // The editor gets LF line ends, and Markdown is not read quite the same with
  // CRLF. So LF text is parsed here, too, and `md` is cut in the same places.
  const tree = parseTree(md.replace(LINE_END, '\n'))
  const place = placesIn(md)
  const cuts = tree.children.map((node) => [place(startOf(node)), place(endOf(node))])
  return {
    leading: md.slice(0, cuts[0]?.[0]),
    blocks: tree.children.map((node, i) => ({
      type: node.type,
      node,
      text: md.slice(cuts[i][0], cuts[i][1]),
      gapAfter: md.slice(cuts[i][1], cuts[i + 1]?.[0]),
    })),
    tree,
  }
}

export function splitBlocks(md: string): SourceBlocks {
  const { leading, blocks } = split(md)
  return {
    leading,
    blocks: blocks.map(({ text, gapAfter }) => ({ text, gapAfter })),
  }
}

function plain(node: Tree): string {
  return mdastToString(node).replace(/\s+/g, ' ').trim()
}

export function blockPlainText(blockMd: string): string {
  return plain(parseTree(blockMd))
}

/** a tag typed as text on a line of its own is read as HTML, and shown the same */
const kind = (block: TypedBlock) => (block.type === 'html' ? 'paragraph' : block.type)

/** without spaces, because a line break may be one or none */
const letters = (block: TypedBlock) => plain(block.node).replaceAll(' ', '')

/** the first block whose kind or text differs, or -1 */
function firstDifference(a: Split, b: Split): number {
  const n = Math.max(a.blocks.length, b.blocks.length)
  for (let i = 0; i < n; i++) {
    const [x, y] = [a.blocks[i], b.blocks[i]]
    if (!x || !y || kind(x) !== kind(y) || letters(x) !== letters(y)) return i
  }
  return -1
}

function baselineOf(source: Split, normalized: Split, normalizedMd: string): Baseline {
  return {
    source: {
      leading: source.leading,
      blocks: source.blocks.map(({ text, gapAfter }) => ({ text, gapAfter })),
    },
    normalized: normalized.blocks.map((b) => b.text),
    footnotes: footnoteLabels(normalized.tree, normalizedMd),
  }
}

export function buildBaseline(sourceBody: string, normalizedMd: string): Baseline | null {
  const source = split(sourceBody)
  const normalized = split(normalizedMd)
  return firstDifference(source, normalized) === -1 ? baselineOf(source, normalized, normalizedMd) : null
}

/** How a block is written: `source` where possible, `text` without looking at the source, `raw` as the editor puts it. */
type Way = 'source' | 'text' | 'raw'

interface Plan {
  ways: Way[]
  /** blocks that need a blank line before them */
  apart: Set<number>
  /** blocks that must not be indented, or they would go into the list before them */
  flush: Set<number>
}

const hasBlankLine = (gap: string) => (gap.match(LINE_END)?.length ?? 0) > 1

/** text between two blocks: spaces behind the first, line breaks, indentation of the second */
function dissect(gap: string) {
  const [, tail, breaks, indent] = /^([ \t]*)([^]*?)([ \t]*)$/.exec(gap)!
  return { tail, breaks, indent }
}

/** With LF line ends; those that differ from the file's are returned by offset. */
function toLf(text: string, eol: Eol): { text: string; odd: Map<number, string> } {
  const odd = new Map<number, string>()
  let removed = 0
  const lf = text.replace(LINE_END, (end, at: number) => {
    if (end !== eol) odd.set(at - removed, end)
    removed += end.length - 1
    return '\n'
  })
  return { text: lf, odd }
}

function toFileEnds(text: string, eol: Eol, odd: ReadonlyMap<number, string>): string {
  let n = 0
  return text.replace(/\n/g, () => odd.get(n++) ?? eol)
}

/** a fence that is never closed takes in everything that follows */
function isOpenFence(block: TypedBlock, source: string): boolean {
  if (block.type !== 'code') return false
  const fence = /^(`{3,}|~{3,})/.exec(source)?.[0]
  return fence !== undefined && !new RegExp(`[\\r\\n][ \\t>]*${fence[0]}{${fence.length},}[ \\t]*$`).test(source)
}

/** Takes the indentation of the first line, which `text` does not contain, off the others. */
const unindent = (text: string, indent: string) =>
  indent ? text.replace(new RegExp(`(^|[\\r\\n])[ \\t]{1,${indent.length}}`, 'g'), '$1') : text

/** characters of deleted blocks that are searched for moved text, at one place and in all */
const GONE_LIMIT = 20_000
const GONE_IN_ALL = 200_000
/** characters that may be parsed to find out which escapes new text needs */
const ESCAPE_BUDGET = 4_000_000

function merge(
  baseline: Baseline,
  current: Split,
  currentMd: string,
  eol: Eol,
  { ways, apart, flush }: Plan,
): { body: string; kept: boolean[] } {
  const old = baseline.source.blocks
  const blocks = current.blocks
  const match = matchBlocks(blocks.map((b) => b.text), baseline.normalized)
  // a block that was moved keeps the spelling it had in its old place
  const moved = new Map<string, number>()
  const inPlace = new Set(match)
  baseline.normalized.forEach((text, j) => {
    if (!inPlace.has(j)) moved.set(text, j)
  })
  const origin = blocks.map((b, i) => (ways[i] === 'source' ? (match[i] ?? moved.get(b.text) ?? null) : null))

  const gaps = [dissect(`\n${baseline.source.leading}`), ...old.map((b) => dissect(b.gapAfter))]
  gaps[0].breaks = gaps[0].breaks.slice(1)
  const oldBlocks = (from: number, to: number, flat = false): OldBlocks => {
    const { indent } = gaps[from]
    const between = old.slice(from, to - 1).map((b) => b.text + b.gapAfter).join('')
    const all = indent + between + old[to - 1].text + gaps[to].tail
    const { text, odd } = toLf(flat ? unindent(all, indent) : all, eol)
    return { source: text, before: baseline.normalized.slice(from, to).join('\n\n'), oddEnds: odd }
  }
  // blocks that are gone may have been moved and edited; more than a few were just deleted
  let room = GONE_LIMIT
  const used = new Set(origin)
  const gone = old.map((_, j) => j).filter((j) => !used.has(j) && (room -= old[j].text.length) > 0)
  let searches = Math.floor(GONE_IN_ALL / GONE_LIMIT)
  const budget = { left: ESCAPE_BUDGET }
  const footnotes = footnoteLabels(current.tree, currentMd)
  const neighbour = (i: number, bullet: string | undefined): Neighbour | undefined =>
    blocks[i]?.type === 'list' && bullet ? { ordered: Boolean(blocks[i].node.ordered), bullet } : undefined

  /** the blocks taken from the source as they are */
  const keeps = blocks.map(() => false)
  let body = old.length > 0 ? gaps[0].breaks : baseline.source.leading
  /** the block before: its bullet if it is a list, the old block it is, the spaces behind it */
  let last: { bullet: string; end: number | null; tail: string } | undefined
  const put = (i: number, text: string, start: number | null, next: NonNullable<typeof last>) => {
    if (last) {
      // the old gap belongs to the block behind it, if it still separates the two
      const kept = start ? gaps[start].breaks : ''
      const follows = last.end !== null && start === last.end + 1 && !apart.has(i)
      body += last.tail + (follows || hasBlankLine(kept) ? kept : eol + eol)
    }
    body += text
    last = next
  }

  for (let i = 0; i < blocks.length; ) {
    const j = origin[i]
    if (j !== null) {
      const above = neighbour(i - 1, last?.bullet)
      const own = neighbour(i, bulletOf(old[j].text))
      const merges = above !== undefined && own !== undefined && above.ordered === own.ordered && above.bullet === own.bullet
      if (!merges && !(i < blocks.length - 1 && isOpenFence(blocks[i], old[j].text))) {
        const { indent } = gaps[j]
        const text = flush.has(i) ? unindent(old[j].text, indent) : indent + old[j].text
        put(i, text, j, { bullet: bulletOf(old[j].text), end: j, tail: gaps[j + 1].tail })
        keeps[i] = true
        i++
        continue
      }
    }

    // a run of changed blocks, and the old blocks they came from
    const first = i++
    if (j === null) while (i < blocks.length && origin[i] === null && ways[i] === ways[first]) i++
    let from = 0
    for (let k = first - 1; k >= 0; k--) {
      if (match[k] !== null) {
        from = match[k]! + 1
        break
      }
    }
    let to = old.length
    for (let k = i; k < blocks.length; k++) {
      if (match[k] !== null) {
        to = match[k]!
        break
      }
    }
    if (j !== null && match[first] === null) [from, to] = [j, j + 1]
    const useSource = ways[first] === 'source'
    // in a run with as many blocks as before, each was edited where it stands
    const search = useSource && i - first > to - from && searches-- > 0
    let written: Replayed | null = null
    if (ways[first] !== 'raw') {
      const nodes = blocks.slice(first, i).map((b) => b.node)
      written = replay({
        here: useSource && from < to ? oldBlocks(from, to, flush.has(first)) : undefined,
        gone: search ? gone.filter((k) => k < from || k >= to).map((k) => oldBlocks(k, k + 1)) : [],
        after: readBlocks(currentMd, nodes, startOf(nodes[0])),
        nodes,
        labelsBefore: baseline.footnotes,
        labelsAfter: footnotes,
        previous: neighbour(first - 1, last?.bullet),
        next: origin[i] == null ? undefined : neighbour(i, bulletOf(old[origin[i]!].text)),
        atEnd: i === blocks.length,
        budget,
      })
    }
    if (written) {
      const end = written.ends ? to - 1 : null
      put(first, toFileEnds(written.text, eol, written.oddEnds), written.starts ? from : null, { bullet: written.bullet, end, tail: '' })
    } else {
      const raw = currentMd.slice(startOf(blocks[first].node), endOf(blocks[i - 1].node))
      put(first, raw.replace(LINE_END, eol), null, { bullet: bulletOf(blocks[i - 1].text), end: null, tail: '' })
    }
  }

  if (blocks.length > 0) {
    body += last!.tail + (old.length > 0 ? gaps[old.length].breaks + gaps[old.length].indent : eol)
  }
  return { body, kept: keeps }
}

export function mergeForSave(baseline: Baseline, currentMd: string, eol: Eol): string {
  return prepareSave(baseline, currentMd, eol).body
}

/**
 * A file that begins with `---` and has such a line further down is read as one
 * with front matter. `body` may stand behind front matter already; then the old
 * one looked the same, or the rule may be written differently as well.
 */
function guardFrontMatter(body: string, { source }: Baseline): string {
  const looksLike = (text: string) => /^---\r?\n(?:[^]*\n)?(?:---|\.\.\.)(?:\r?\n|$)/.test(text)
  if (!body.startsWith('---') || !looksLike(body)) return body
  const before = source.leading + source.blocks.map((b) => b.text + b.gapAfter).join('')
  return looksLike(before) ? body : `***${body.slice(3)}`
}

/** reading the text again takes about as long as merging it, so there is an end to it */
const MAX_ROUNDS = 12

/**
 * Changes the plan where the text read differently, at block `at`, by the next
 * thing that may help and costs least. Returns false if there is none left.
 */
function giveWay({ ways, apart, flush }: Plan, at: number, kept: readonly boolean[]): boolean {
  const near = [at, at + 1, at - 1].filter((i) => i >= 0 && i < ways.length)
  const add = (set: Set<number>, blocks: number[]) => {
    const before = set.size
    blocks.forEach((i) => set.add(i))
    return set.size > before
  }
  const write = (blocks: number[], way: Way) => {
    const open = blocks.filter((i) => ways[i] !== way && ways[i] !== 'raw')
    open.forEach((i) => (ways[i] = way))
    return open.length > 0
  }
  const changed = near.filter((i) => !kept[i])
  return (
    add(apart, near.slice(0, 2)) ||
    add(flush, near.slice(0, 2)) ||
    write(changed, 'text') ||
    write(changed, 'raw') ||
    near.some((i) => write([i], 'text')) ||
    write(near, 'raw')
  )
}

/**
 * The text to write for the edited document, and the baseline for the next
 * save. The text is read again and compared with the document first. Where two
 * blocks run into each other they get a blank line, then the editor's own
 * spelling; if nothing helps, the whole text is written the way the editor
 * puts it.
 */
export function prepareSave(
  baseline: Baseline,
  currentMd: string,
  eol: Eol,
): { body: string; next: Baseline | null; fallback: 'none' | 'neighbors' | 'full' } {
  const current = split(currentMd)
  const plan: Plan = { ways: current.blocks.map(() => 'source'), apart: new Set(), flush: new Set() }
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { body: merged, kept } = merge(baseline, current, currentMd, eol, plan)
    const body = guardFrontMatter(merged, baseline)
    const written = split(body)
    const at = firstDifference(written, current)
    if (at === -1) {
      return { body, next: baselineOf(written, current, currentMd), fallback: round === 0 ? 'none' : 'neighbors' }
    }
    if (!giveWay(plan, at, kept)) break
  }
  const body = currentMd.replace(LINE_END, eol)
  return { body, next: buildBaseline(body, currentMd), fallback: 'full' }
}
