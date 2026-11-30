import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { toString as mdastToString } from 'mdast-util-to-string'
import type { Node } from 'mdast'
import type { Eol } from './markdownFile'

export interface SourceBlocks {
  leading: string
  blocks: { text: string; gapAfter: string }[]
}

export interface Baseline {
  source: SourceBlocks
  normalized: string[]
}

const processor = unified().use(remarkParse).use(remarkGfm)

function parseTree(md: string) {
  return processor.parse(md)
}

interface TypedBlock {
  type: string
  node: Node
  text: string
  gapAfter: string
}

function split(md: string): { leading: string; blocks: TypedBlock[] } {
  const tree = parseTree(md)
  const children = tree.children
  const leading = children.length
    ? md.slice(0, children[0].position!.start.offset!)
    : md
  const blocks: TypedBlock[] = []
  children.forEach((node, i) => {
    const start = node.position!.start.offset!
    const end = node.position!.end.offset!
    const nextStart =
      i + 1 < children.length ? children[i + 1].position!.start.offset! : md.length
    blocks.push({
      type: node.type,
      node: node as unknown as Node,
      text: md.slice(start, end),
      gapAfter: md.slice(end, nextStart),
    })
  })
  return { leading, blocks }
}

export function splitBlocks(md: string): SourceBlocks {
  const { leading, blocks } = split(md)
  return {
    leading,
    blocks: blocks.map(({ text, gapAfter }) => ({ text, gapAfter })),
  }
}

function plain(node: Node): string {
  return mdastToString(node).replace(/\s+/g, ' ').trim()
}

export function blockPlainText(blockMd: string): string {
  return plain(parseTree(blockMd) as unknown as Node)
}

export function buildBaseline(sourceBody: string, normalizedMd: string): Baseline | null {
  const source = split(sourceBody)
  const normalized = split(normalizedMd)
  if (source.blocks.length !== normalized.blocks.length) return null
  for (let i = 0; i < source.blocks.length; i++) {
    if (source.blocks[i].type !== normalized.blocks[i].type) return null
    if (plain(source.blocks[i].node) !== plain(normalized.blocks[i].node)) return null
  }
  return {
    source: {
      leading: source.leading,
      blocks: source.blocks.map(({ text, gapAfter }) => ({ text, gapAfter })),
    },
    normalized: normalized.blocks.map((b) => b.text),
  }
}

const ASCII_PUNCT = /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/

function stripPositions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPositions)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'position') continue
      out[k] = stripPositions(v)
    }
    return out
  }
  return value
}

function sameTree(a: string, b: string): boolean {
  return JSON.stringify(stripPositions(parseTree(a))) === JSON.stringify(stripPositions(parseTree(b)))
}

export function relaxEscapes(blockMd: string): string {
  const candidates: number[] = []
  for (let i = 0; i + 1 < blockMd.length; i++) {
    if (blockMd[i] === '\\' && ASCII_PUNCT.test(blockMd[i + 1])) candidates.push(i)
  }
  if (candidates.length === 0) return blockMd

  const removeAt = (s: string, idxs: number[]) => {
    const set = new Set(idxs)
    let out = ''
    for (let i = 0; i < s.length; i++) if (!set.has(i)) out += s[i]
    return out
  }

  const stripped = removeAt(blockMd, candidates)
  if (sameTree(blockMd, stripped)) return stripped

  let current = blockMd
  for (let k = candidates.length - 1; k >= 0; k--) {
    const idx = candidates[k]
    const next = current.slice(0, idx) + current.slice(idx + 1)
    if (sameTree(blockMd, next)) current = next
  }
  return current
}

interface MergedBlock {
  matched: boolean
  text: string
}

function mergeInternal(
  baseline: Baseline,
  currentMd: string,
  eol: Eol,
  forceUnmatched?: ReadonlySet<number>,
): { body: string; blocks: MergedBlock[] } {
  const current = splitBlocks(currentMd).blocks
  const src = baseline.source.blocks
  const norm = baseline.normalized

  const n = current.length
  const m = norm.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        current[i].text === norm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const match: (number | null)[] = new Array<number | null>(n).fill(null)
  {
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (current[i].text === norm[j]) {
        match[i] = j
        i++
        j++
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++
      } else {
        j++
      }
    }
  }

  const toEol = (s: string) => s.replace(/\r\n|\r|\n/g, eol)

  const blocks: MergedBlock[] = []
  let out = baseline.source.leading
  for (let i = 0; i < n; i++) {
    const j = match[i]
    const matched = j !== null && !forceUnmatched?.has(i)
    blocks.push({ matched, text: matched ? src[j].text : toEol(relaxEscapes(current[i].text)) })
    out += blocks[i].text
    if (i < n - 1) {
      const jNext = match[i + 1]
      const nextMatched = jNext !== null && !forceUnmatched?.has(i + 1)
      out += matched && nextMatched && jNext === j! + 1 ? src[j!].gapAfter : eol + eol
    } else {
      out += matched && j === src.length - 1 ? src[j].gapAfter : eol
    }
  }
  return { body: out, blocks }
}

export function mergeForSave(
  baseline: Baseline,
  currentMd: string,
  eol: Eol,
  opts?: { forceUnmatched?: ReadonlySet<number> },
): string {
  return mergeInternal(baseline, currentMd, eol, opts?.forceUnmatched).body
}

export function prepareSave(
  baseline: Baseline,
  currentMd: string,
  eol: Eol,
): { body: string; next: Baseline | null; fallback: 'none' | 'neighbors' | 'full' } {
  const merged = mergeInternal(baseline, currentMd, eol)
  const next = buildBaseline(merged.body, currentMd)
  if (next) return { body: merged.body, next, fallback: 'none' }

  const force = new Set<number>()
  for (let i = 0; i + 1 < merged.blocks.length; i++) {
    const a = merged.blocks[i]
    const b = merged.blocks[i + 1]
    if (a.matched === b.matched) continue
    if (splitBlocks(a.text + eol + eol + b.text).blocks.length < 2) {
      if (a.matched) force.add(i)
      if (b.matched) force.add(i + 1)
    }
  }
  const mergedN = mergeInternal(baseline, currentMd, eol, force)
  const nextN = buildBaseline(mergedN.body, currentMd)
  if (nextN) return { body: mergedN.body, next: nextN, fallback: 'neighbors' }

  const all = new Set<number>()
  for (let i = 0; i < merged.blocks.length; i++) all.add(i)
  const mergedF = mergeInternal(baseline, currentMd, eol, all)
  const nextF = buildBaseline(mergedF.body, currentMd)
  return { body: mergedF.body, next: nextF, fallback: 'full' }
}
