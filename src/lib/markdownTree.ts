import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

/** a node of the syntax tree, with the fields used here */
export interface Tree {
  type: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: Tree[]
  value?: string
  url?: string
  title?: string | null
  alt?: string | null
  depth?: number
  lang?: string | null
  ordered?: boolean | null
  start?: number | null
  checked?: boolean | null
  align?: (string | null)[] | null
  identifier?: string
}

// `1~2 天` is a range, not the start of struck-through text. The editor reads
// the file the same way, see src/editor/markdown.ts; the two must agree.
const processor = unified().use(remarkParse).use(remarkGfm, { singleTilde: false })

export function parseTree(md: string): Tree & { children: Tree[] } {
  return processor.parse(md) as unknown as Tree & { children: Tree[] }
}

/**
 * Parses blocks that were taken out of a document whose footnotes are `labels`:
 * `[^1]` is a reference only where `[^1]:` exists. The nodes begin at `from` in
 * the returned text.
 */
export function parseBlocks(md: string, labels: readonly string[]): { text: string; nodes: Tree[]; from: number } {
  const lower = labels.length > 0 ? md.toLowerCase() : ''
  const used = labels.filter((label) => lower.includes(`[^${label.toLowerCase()}]`))
  // the heading ends the last footnote, whatever `md` begins with
  const notes = used.length > 0 ? `${used.map((label) => `[^${label}]: x`).join('\n\n')}\n\n#\n\n` : ''
  const text = notes + md
  // a tag alone on the last line is read right only if that line ends
  const all = /\n[ \t>]*<[^\n]*>[ \t]*$/.test(md) ? `${text}\n` : text
  let nodes = parseTree(all).children
  // a fence that is never closed takes the added line end in
  if (endOf(nodes[nodes.length - 1]) > text.length) nodes = parseTree(text).children
  return { text, nodes: nodes.slice(notes ? used.length + 1 : 0), from: notes.length }
}

/** shifts the places of a tree whose text became part of a longer one */
export function moveBy(node: Tree, by: number) {
  if (node.position) node.position = { start: { offset: startOf(node) + by }, end: { offset: endOf(node) + by } }
  node.children?.forEach((child) => moveBy(child, by))
}

/** the labels of all footnotes in a tree, as `text` spells them */
export function footnoteLabels(node: Tree, text: string, found: string[] = []): string[] {
  if (node.type === 'footnoteDefinition') {
    const start = startOf(node) + 2
    found.push(text.slice(start, text.indexOf(']:', start)))
  }
  node.children?.forEach((child) => footnoteLabels(child, text, found))
  return found
}

export const startOf = (node: Tree) => node.position?.start.offset ?? -1
export const endOf = (node: Tree) => node.position?.end.offset ?? -1

const PHRASING = new Set(['emphasis', 'strong', 'delete', 'link', 'linkReference'])

/** what may stand in <…> as an address */
export const ADDRESS = /^(?:[a-z][a-z\d+.-]{1,31}:[^\s<>]*|[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)$/i

/** a link that shows its own address, as `https://…` and `<https://…>` do */
export function isSelfLink(node: Tree): boolean {
  const only = node.children?.length === 1 ? node.children[0] : undefined
  if (node.type !== 'link' || node.title || only?.type !== 'text') return false
  const text = only.value!
  return node.url === text || node.url === `http://${text}` || node.url === `mailto:${text}`
}

interface Rules {
  /** leaves out this link and keeps its text */
  drop?: (link: Tree) => boolean
  selfLinks?: Tree[]
  /** HTML counts as text, which is how it is shown */
  htmlAsText?: boolean
}

/** text and elements in reading order, each with the set of marks around it */
function runs(nodes: Tree[], marks: string[], rules: Rules, out: [string, string][]) {
  for (const node of nodes) {
    if (PHRASING.has(node.type)) {
      if (isSelfLink(node)) rules.selfLinks?.push(node)
      const own =
        node.type !== 'link' && node.type !== 'linkReference'
          ? node.type
          : rules.drop?.(node)
            ? undefined
            : `${node.type} ${node.url ?? node.identifier} ${node.title ?? ''}`
      runs(node.children ?? [], own && !marks.includes(own) ? [...marks, own].sort() : marks, rules, out)
      continue
    }
    const what =
      node.type === 'image'
        ? `${node.url} ${node.title ?? ''} ${node.alt ?? ''}`
        : node.type === 'inlineCode'
          ? node.value!.replace(/[ \t]*\n\s*/g, ' ')
          : (node.value ?? node.identifier ?? '')
    const type = node.type === 'html' && rules.htmlAsText ? 'text' : node.type
    const mark = `${type} ${marks.join()}`
    const last = out[out.length - 1]
    if (last && last[0] === mark && type === 'text') last[1] += what
    else out.push([mark, what])
  }
  return out
}

/** a text without the spaces at the edges of its lines, which mean nothing even if spelled `&#x20;` */
function line(nodes: Tree[], rules: Rules): [string, string][] {
  const parts = runs(nodes, [], rules, [])
  const isText = (part: [string, string]) => part[0].startsWith('text ')
  // the spaces of one edge can be spread over several texts with different marks
  const trim = (list: [string, string][], spaces: RegExp, reachesEdge: (text: string) => boolean) => {
    let atEdge = true
    for (const part of list) {
      if (!isText(part)) {
        atEdge = part[0].startsWith('break ')
        continue
      }
      if (atEdge) part[1] = part[1].replace(spaces, '')
      if (part[1]) atEdge = reachesEdge(part[1])
    }
  }
  for (const part of parts) if (isText(part)) part[1] = part[1].replace(/[ \t]*\n[ \t]*/g, '\n')
  trim(parts, /^[ \t]+/, (text) => text.endsWith('\n'))
  trim([...parts].reverse(), /[ \t]+$/, (text) => text.startsWith('\n'))
  const out: [string, string][] = []
  for (const part of parts) {
    const last = out[out.length - 1]
    if (isText(part) && last?.[0] === part[0]) last[1] += part[1]
    else if (!isText(part) || part[1]) out.push(part)
  }
  return out
}

const isEmpty = (part: unknown) => Array.isArray(part) && part.length === 0

const trimEnd = <T>(list: T[], drop: (item: T) => boolean) => {
  let n = list.length
  while (n > 0 && drop(list[n - 1])) n--
  return list.slice(0, n)
}

/** what the reader sees of a block; the fence's info after the language and blank lines are left out */
function shape(node: Tree, rules: Rules): unknown {
  const children = node.children ?? []
  switch (node.type) {
    case 'paragraph':
      return ['p', ...line(children, rules)]
    case 'heading':
      return ['h', node.depth, ...line(children, rules)]
    case 'html': {
      const value = node.value!.trimStart()
      return rules.htmlAsText ? ['p', ...runs([{ ...node, value }], [], rules, [])] : ['html', value]
    }
    case 'code':
      return ['code', node.lang || '', node.value]
    case 'list':
      return ['list', node.ordered ? (node.start ?? 1) : '', ...children.map((c) => shape(c, rules))]
    case 'listItem':
      return ['item', node.checked ?? '', ...children.map((c) => shape(c, rules))]
    case 'table': {
      // the editor fills short rows up; left is how a cell is aligned anyway
      const rows = children.map((row) =>
        trimEnd((row.children ?? []).map((c) => line(c.children ?? [], rules)), isEmpty),
      )
      const align = (node.align ?? []).map((a) => (a === 'left' ? null : a))
      return ['table', trimEnd(align, (a) => !a), ...trimEnd(rows, isEmpty)]
    }
    default:
      return [node.type, node.value ?? node.identifier ?? '', ...children.map((c) => shape(c, rules))]
  }
}

const text = (nodes: Tree[], rules: Rules) => JSON.stringify(nodes.map((n) => shape(n, rules)))

/**
 * Whether `written` shows the same document as `wanted`. Two things may be read
 * differently, because the file then holds exactly what was typed: an address
 * typed as text may become a link, and a tag typed as text may become HTML. A
 * link whose address was edited in the text may follow it; `edited` holds the
 * addresses such links had.
 */
export function sameBlocks(written: Tree[], wanted: Tree[], edited: ReadonlySet<string> = new Set()): boolean {
  if (written.length !== wanted.length) return false
  if (text(written, {}) === text(wanted, {})) return true
  const drop = (link: Tree) => isSelfLink(link) || edited.has(link.url ?? '')
  const has: Tree[] = []
  const needs: Tree[] = []
  const a = text(written, { drop, selfLinks: has, htmlAsText: true })
  const b = text(wanted, { drop, selfLinks: needs, htmlAsText: true })
  // what looks like an address in escaped text has no place in it: that is no link of the document
  return a === b && needs.every((link) => !link.position || has.some(({ url }) => url === link.url))
}
