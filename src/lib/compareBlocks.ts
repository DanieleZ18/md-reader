// Finds out what of the serializer's old text is still there in its new text:
// blocks first, then the characters of those that changed.

import { matchBlocks } from './blockMatch'
import { typeOf, type Cell, type Inline, type Leaf, type Reading, type Row } from './readBlocks'

// Above this the comparison of characters gives up: only what is equal at both
// ends still counts as old text.
const UNIT_LIMITS = { tableMaxCells: 1_000_000, maxEdits: 3_000 }
// so many characters are looked through to find where an edited block came from
const SEARCH_LIMIT = 2_000_000

/** where the units of a text come from: which of the old texts, and which unit of it */
export interface Origin {
  part: Int32Array
  unit: Int32Array
}

export const unknown = (inline: Inline): Origin => ({
  part: new Int32Array(inline.units.length).fill(-1),
  unit: new Int32Array(inline.units.length).fill(-1),
})

/** Compares the characters of `now` with those of `old`; both may be split or joined differently. */
export function compareUnits(old: Inline[], now: Inline[]): Origin[] {
  const flat = (parts: Inline[]) => {
    const keys: string[] = []
    const part: number[] = []
    const unit: number[] = []
    parts.forEach((inline, p) => {
      if (p > 0) {
        keys.push('end of block')
        part.push(-1)
        unit.push(-1)
      }
      inline.units.forEach((u, i) => {
        keys.push(u.key)
        part.push(p)
        unit.push(i)
      })
    })
    return { keys, part, unit }
  }
  const a = flat(old)
  const b = flat(now)
  const match = matchUnits(b.keys, a.keys)
  dropAccidents(match, a.keys.length)
  const origins = now.map(unknown)
  match.forEach((j, i) => {
    if (j === null || b.part[i] === -1) return
    origins[b.part[i]].part[b.unit[i]] = a.part[j]
    origins[b.part[i]].unit[b.unit[i]] = a.unit[j]
  })
  return origins
}

const PART_END = /^(?:[。，；：、！？.,;:!?\s]|break|end of block)$/

/** Pairs up equal characters. In long texts whole sentences come first, then the characters between them. */
function matchUnits(now: string[], old: string[]): (number | null)[] {
  if (now.length * old.length <= UNIT_LIMITS.tableMaxCells) return matchBlocks(now, old, UNIT_LIMITS)
  const cut = (keys: string[]) => {
    const starts = [0]
    keys.forEach((key, i) => {
      if (PART_END.test(key) || i === keys.length - 1) starts.push(i + 1)
    })
    return { starts, parts: starts.slice(1).map((end, i) => keys.slice(starts[i], end).join('\u0000')) }
  }
  const [x, y] = [cut(now), cut(old)]
  const match = new Array<number | null>(now.length).fill(null)
  let done = { now: 0, old: 0 }
  const fill = (toNow: number, toOld: number) => {
    if (toNow === done.now || toOld === done.old) return
    matchBlocks(now.slice(done.now, toNow), old.slice(done.old, toOld), UNIT_LIMITS).forEach((j, i) => {
      if (j !== null) match[done.now + i] = done.old + j
    })
  }
  matchBlocks(x.parts, y.parts).forEach((j, i) => {
    if (j === null) return
    const [from, was] = [x.starts[i], y.starts[j]]
    fill(from, was)
    for (let k = from; k < x.starts[i + 1]; k++) match[k] = was + k - from
    done = { now: x.starts[i + 1], old: y.starts[j + 1] }
  })
  fill(now.length, old.length)
  return match
}

/**
 * Where text was replaced on both sides, one or two equal characters in between
 * are chance, and an escape in the source has nothing to do with them. The same
 * goes for single characters scattered over a long new text.
 */
function dropAccidents(match: (number | null)[], oldLength: number) {
  const far = (now: number, old: number) => (old > 0 && now > 0 ? now + old > 3 : now > 30)
  let end = { now: 0, old: 0 }
  for (let i = 0; i < match.length; ) {
    if (match[i] === null) {
      i++
      continue
    }
    const from = i
    while (i < match.length && match[i] !== null && match[i] === match[from]! + i - from) i++
    if (i - from <= 2 && far(from - end.now, match[from]! - end.old)) {
      let next = i
      while (next < match.length && match[next] === null) next++
      const nextOld = next < match.length ? match[next]! : oldLength
      if (far(next - i, nextOld - match[i - 1]! - 1)) {
        match.fill(null, from, i)
        continue
      }
    }
    end = { now: i, old: match[i - 1]! + 1 }
  }
}

const inlineKey = ({ units, spans }: Inline) =>
  JSON.stringify([units.map((u) => u.key).join('\u0000'), spans.map((s) => [s.from, s.to, s.open, s.close])])

export const cellKey = (cell: Cell | undefined) => (cell?.inline.units.length ? inlineKey(cell.inline) : '')
const rowKey = (row: Row) => row.cells.map(cellKey).join('\u0001')

/** equal for blocks the serializer writes the same way, wherever they stand */
export function leafKey(leaf: Leaf): string {
  const type = typeOf(leaf)
  if (leaf.inline) return `${type} ${leaf.node.depth ?? ''} ${inlineKey(leaf.inline)}`
  if (leaf.table) return `table ${leaf.table.ruler.cells.join('|')} ${leaf.table.rows.map(rowKey).join('\u0002')}`
  return `${type} ${leaf.node.lang ?? ''} ${leaf.node.value ?? ''}`
}

/** where each key stands, without the places already taken */
function queues(keys: string[], taken: ReadonlySet<number>): Map<string, number[]> {
  const places = new Map<string, number[]>()
  keys.forEach((key, j) => {
    if (taken.has(j)) return
    if (!places.has(key)) places.set(key, [])
    places.get(key)!.push(j)
  })
  return places
}

/** pairs up what is left on both sides, in order: by count, else by likeness */
function pairUp<T>(old: T[], now: T[], likeness: (a: T, b: T) => number): (T | undefined)[] {
  if (old.length === now.length) return [...old]
  let from = 0
  return now.map((b, i) => {
    let best = -1
    let score = 0.3
    // leave enough for those that follow
    for (let j = from; j < old.length && j <= from + Math.abs(old.length - now.length) + i; j++) {
      const s = likeness(old[j], b)
      if (s > score) [best, score] = [j, s]
    }
    if (best === -1) return undefined
    from = best + 1
    return old[best]
  })
}

/** how often each item occurs */
type Tally = Map<string, number> & { total?: number }

function tally(items: string[]): Tally {
  const count: Tally = new Map<string, number>()
  for (const item of items) count.set(item, (count.get(item) ?? 0) + 1)
  count.total = items.length
  return count
}

/** how many items two lists have in common */
function inBoth(a: Tally, b: Tally): number {
  const [few, many] = a.size < b.size ? [a, b] : [b, a]
  let same = 0
  for (const [item, n] of few) same += Math.min(n, many.get(item) ?? 0)
  return same
}

const alike = (a: Tally, b: Tally) => (2 * inBoth(a, b)) / Math.max(1, a.total! + b.total!)

/** the pairs of neighbouring characters */
const pairs = (keys: string[]) => tally(keys.slice(1).map((key, i) => keys[i] + key))
const pairsIn = (inline: Inline) => pairs(inline.units.map((u) => u.key))

/** likeness of two texts, 0 to 1 */
const likeText = (a: Inline, b: Inline) => alike(pairsIn(a), pairsIn(b))

/** likeness of two code blocks; the language alone is a weak sign */
function likeCode(a: Leaf, b: Leaf): number {
  const [x, y] = [a, b].map((leaf) => leaf.node.value ?? '')
  const lines = alike(tally(x.split('\n')), tally(y.split('\n')))
  const characters = x.length + y.length < 20_000 ? alike(pairs(x.split('')), pairs(y.split(''))) : 0
  return (a.node.lang === b.node.lang ? 0.31 : 0) + 0.69 * Math.max(lines, characters)
}

/** likeness of two rows or columns, wherever in them a cell stands; empty cells say nothing */
function likeCells(a: (Cell | undefined)[], b: (Cell | undefined)[]): number {
  const [x, y] = [a, b].map((cells) => cells.filter((c) => c !== undefined && c.inline.units.length > 0) as Cell[])
  if (x.length === 0 || y.length === 0) return x.length === y.length ? 0.5 : 0
  const best = (cell: Cell) =>
    Math.max(...x.map((c) => (cellKey(c) === cellKey(cell) ? 1 : likeText(c.inline, cell.inline))))
  return y.reduce((sum, cell) => sum + best(cell), 0) / Math.max(x.length, y.length)
}

function likeLeaf(a: Leaf, b: Leaf): number {
  if (!a.table || !b.table) return likeCode(a, b)
  const [x, y] = [a, b].map((leaf) => leaf.table!.rows.flatMap((r) => r.cells))
  return x.length * y.length < 2_500 ? likeCells(x, y) : alike(tally(x.map(cellKey)), tally(y.map(cellKey)))
}

export interface Matched {
  /** for each new leaf the old one it came from, or -1 */
  origin: number[]
  /** for text: where each character came from, as [leaf, unit] */
  units: Map<number, Origin>
}

/** how much of a block is known to come from the old text */
const known = (origin: Origin | undefined, leaf: Leaf) =>
  origin ? origin.part.filter((p) => p !== -1).length / Math.max(1, leaf.inline!.units.length) : 0

/**
 * Compares the new blocks with the old ones. The first `own` of the old leaves
 * stood in the same place; the others were deleted elsewhere in the document
 * and may have been moved here.
 */
export function compareLeaves(before: Reading, after: Reading, own: number): Matched {
  const old = before.leaves
  const now = after.leaves
  const oldKeys = old.map(leafKey)
  const nowKeys = now.map(leafKey)
  const match = matchBlocks(nowKeys, oldKeys.slice(0, own))
  const origin = match.map((j) => j ?? -1)
  const units = new Map<number, Origin>()
  const taken = new Set(origin)

  // blocks that were moved as they are
  const free = queues(oldKeys, taken)
  nowKeys.forEach((key, k) => {
    const j = origin[k] === -1 && now[k].node.type !== 'empty' ? free.get(key)?.shift() : undefined
    if (j !== undefined) taken.add((origin[k] = j))
  })

  // the stretches in between, where blocks were edited, split, joined or added
  for (let k = 0, from = 0; k < now.length; ) {
    if (match[k] !== null) {
      from = match[k]! + 1
      k++
      continue
    }
    const first = k
    while (k < now.length && match[k] === null) k++
    const to = k < now.length ? match[k]! : own
    const nowHere: number[] = []
    for (let i = first; i < k; i++) if (origin[i] === -1) nowHere.push(i)
    const oldHere: number[] = []
    for (let j = from; j < to; j++) if (!taken.has(j)) oldHere.push(j)
    compareStretch(old, now, oldHere, nowHere, origin, units)
  }

  // blocks that were moved and edited; a split one may be the origin of several
  const used = new Set(origin)
  now.forEach((leaf, k) => {
    if (origin[k] !== -1 || !(leaf.table || leaf.lines)) return
    let score = 0.5
    old.forEach((other, j) => {
      const likeness = used.has(j) || other.node.type !== leaf.node.type ? 0 : likeLeaf(other, leaf)
      if (likeness > score) [origin[k], score] = [j, likeness]
    })
    used.add(origin[k])
  })
  const left = old.map((_, j) => j).filter((j) => !used.has(j) && old[j].inline)
  const open = now
    .map((_, k) => k)
    .filter((k) => now[k].inline && now[k].inline!.units.length > 5 && nowKeys[k] !== oldKeys[origin[k]] && known(units.get(k), now[k]) < 0.5)
  if (open.length * left.reduce((sum, j) => sum + old[j].inline!.units.length, 0) > SEARCH_LIMIT) return { origin, units }
  const leftPairs = open.length > 0 ? left.map((j) => pairsIn(old[j].inline!)) : []
  for (const k of open) {
    let best = -1
    let score = Math.max(0.6, known(units.get(k), now[k]))
    const own = pairsIn(now[k].inline!)
    leftPairs.forEach((theirs, n) => {
      const part = inBoth(theirs, own) / own.total!
      if (part > score) [best, score] = [left[n], part]
    })
    if (best === -1) continue
    const [found] = compareUnits([old[best].inline!], [now[k].inline!])
    found.part.forEach((p, i) => {
      if (p !== -1) found.part[i] = best
    })
    units.set(k, found)
    origin[k] = best
  }
  return { origin, units }
}

function compareStretch(
  old: Leaf[],
  now: Leaf[],
  oldHere: number[],
  nowHere: number[],
  origin: number[],
  units: Map<number, Origin>,
) {
  const texts = nowHere.filter((i) => now[i].inline)
  const oldTexts = oldHere.filter((j) => old[j].inline)
  if (texts.length > 0 && oldTexts.length > 0) {
    const found = compareUnits(oldTexts.map((j) => old[j].inline!), texts.map((i) => now[i].inline!))
    found.forEach((o, n) => {
      const count = new Map<number, number>()
      o.part.forEach((p, i) => {
        if (p === -1) return
        o.part[i] = oldTexts[p]
        count.set(oldTexts[p], (count.get(oldTexts[p]) ?? 0) + 1)
      })
      units.set(texts[n], o)
      origin[texts[n]] = [...count].reduce((a, b) => (b[1] > a[1] ? b : a), [-1, 0])[0]
    })
    // an emptied or refilled block keeps its place
    if (texts.length === oldTexts.length) {
      texts.forEach((i, n) => {
        if (origin[i] === -1 && !origin.includes(oldTexts[n])) origin[i] = oldTexts[n]
      })
    }
  }
  for (const type of ['code', 'table', 'empty']) {
    const a = oldHere.filter((j) => old[j].node.type === type)
    const b = nowHere.filter((i) => now[i].node.type === type)
    pairUp(a, b, (x, y) => likeLeaf(old[x], now[y])).forEach((j, n) => {
      if (j !== undefined) origin[b[n]] = j
    })
  }
  // so does an item that lost its last text or got its first
  const inItem = (leaf: Leaf) => leaf.path.length > 0 && (leaf.inline !== undefined || leaf.node.type === 'empty')
  const lost = oldHere.filter((j) => inItem(old[j]) && !origin.includes(j))
  const got = nowHere.filter((i) => inItem(now[i]) && origin[i] === -1)
  if (lost.length === got.length) got.forEach((i, n) => (origin[i] = lost[n]))
}

/**
 * The source leaf of each leaf of the serializer's old text. Blocks the two
 * texts divide differently have none.
 */
export function twins(source: Reading, before: Reading): (Leaf | undefined)[] {
  const byBlock = (reading: Reading) => {
    const blocks: Leaf[][] = []
    for (const leaf of reading.leaves) (blocks[leaf.block] ??= []).push(leaf)
    return blocks
  }
  const sources = byBlock(source)
  const sameKind = (a: Leaf, b: Leaf) =>
    typeOf(a) === typeOf(b) &&
    a.path.length === b.path.length &&
    a.path.every((box, i) => box.node.type === b.path[i].node.type) &&
    a.opens === b.opens
  return byBlock(before).flatMap((leaves, block) => {
    const same = sources[block]?.length === leaves.length && leaves.every((b, i) => sameKind(sources[block][i], b))
    return leaves.map((_, i) => (same ? sources[block][i] : undefined))
  })
}

export const sameUnits = (a: Inline | undefined, b: Inline | undefined) =>
  a !== undefined && b !== undefined && a.units.length === b.units.length && a.units.every((u, i) => u.key === b.units[i].key)

export function matchRows(old: Row[], now: Row[]): number[] {
  const [oldKeys, nowKeys] = [old.map(rowKey), now.map(rowKey)]
  const match = matchBlocks(nowKeys, oldKeys).map((j) => j ?? -1)
  const taken = new Set(match)
  if (match[0] === -1 && !taken.has(0)) taken.add((match[0] = 0))
  // rows that were moved
  const moved = queues(oldKeys, taken)
  nowKeys.forEach((key, i) => {
    const j = match[i] === -1 ? moved.get(key)?.shift() : undefined
    if (j !== undefined) taken.add((match[i] = j))
  })
  const free = old.map((_, j) => j).filter((j) => !taken.has(j))
  const open = now.map((_, i) => i).filter((i) => match[i] === -1)
  const like = free.length * open.length < 10_000 ? likeCells : () => 0
  pairUp(free, open, (a, b) => like(old[a].cells, now[b].cells)).forEach((j, n) => {
    if (j !== undefined) match[open[n]] = j
  })
  return match
}

/** `rows` is what `matchRows` found: the old row of each new one */
export function matchColumns(old: Row[], now: Row[], rows: number[], width: number): number[] {
  const known = rows.map((j, i) => [i, j]).filter(([, j]) => j !== -1)
  const oldWidth = Math.max(...old.map((r) => r.cells.length))
  const a = Array.from({ length: oldWidth }, (_, c) => known.map(([, j]) => old[j].cells[c]))
  const b = Array.from({ length: width }, (_, c) => known.map(([i]) => now[i].cells[c]))
  const key = (column: (Cell | undefined)[]) => column.map(cellKey).join('\u0001')
  const match = matchBlocks(b.map(key), a.map(key)).map((j) => j ?? -1)
  const free = new Set(a.keys())
  match.forEach((j) => free.delete(j))
  const take = (i: number, j: number | undefined) => {
    if (match[i] !== -1 || j === undefined) return
    match[i] = j
    free.delete(j)
  }
  // columns that were moved, then those that were edited
  b.forEach((column, i) => take(i, [...free].find((j) => key(a[j]) === key(column))))
  b.forEach((column, i) => {
    const like = (j: number) => {
      const filled = column.map((cell, r) => [cell, a[j][r]]).filter((pair) => pair.some((cell) => cellKey(cell) !== ''))
      const sum = filled.reduce((n, [x, y]) => n + (x && y ? likeText(x.inline, y.inline) : 0), 0)
      return filled.length > 0 ? sum / filled.length : 0.5
    }
    if (match[i] === -1) take(i, [...free].filter((j) => like(j) > 0.3).sort((x, y) => like(y) - like(x))[0])
  })
  if (oldWidth === width) b.forEach((_, i) => take(i, [...free][0]))
  return match
}
