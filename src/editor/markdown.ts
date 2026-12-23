// How a document is written as Markdown where Milkdown's own way loses something
// or adds markup nobody typed. src/lib/sourceMap.ts then carries only the edited
// spots over to the file.

import { remarkStringifyOptionsCtx, type Editor } from '@milkdown/kit/core'
import {
  headingSchema,
  paragraphSchema,
  remarkPreserveEmptyLinePlugin,
} from '@milkdown/kit/preset/commonmark'
import { remarkGFMPlugin, tableCellSchema, tableHeaderSchema } from '@milkdown/kit/preset/gfm'
import type { SerializerState } from '@milkdown/kit/transformer'
import { $remark } from '@milkdown/kit/utils'
import type { Fragment, Node as PMNode } from 'prosemirror-model'
import { ADDRESS, isSelfLink, parseTree } from '../lib/markdownTree'

/** a node of the syntax tree Milkdown hands to the Markdown writer */
interface Tree {
  type: string
  children?: Tree[]
  value?: string
  marker?: string
  checked?: boolean | null
  depth?: number
  align?: (string | null)[]
  data?: { br?: string | null }
  [key: string]: unknown
}

interface Info {
  before: string
  after: string
}

/** the part of mdast-util-to-markdown's state that is used here */
interface State {
  indexStack: number[]
  enter(construct: string): () => void
  createTracker(info: Info): { move(text: string): string; current(): object }
  containerFlow(node: Tree, info: Info): string
  containerPhrasing(node: Tree, info: Info): string
  safe(text: string, info: Info & { beforeNode?: Tree; afterNode?: Tree }): string
}

type Handler = ((node: Tree, parent: Tree | undefined, state: State, info: Info) => string) & {
  peek?: (node: Tree) => string
}

const isMark = (node: Tree | undefined): node is Tree & { children: Tree[] } =>
  node?.type === 'strong' || node?.type === 'emphasis' || node?.type === 'delete'

// ---------------------------------------------------------------- blocks

/**
 * Leaves out what Markdown has no words for: empty paragraphs, and spaces at
 * the edges of a line. Written down, they would become <br /> and &#x20;.
 */
function tidyBlocks(parent: Tree) {
  const kept: Tree[] = []
  for (const node of (parent.children ??= [])) {
    if (node.type === 'heading' || node.type === 'tableCell') {
      node.children = tagsOnly(node.children ?? [])
      tidyLines(node)
    } else if (node.type === 'paragraph') {
      tidyParagraph(node, parent, kept)
      continue
    } else if (node.type !== 'html' && node.type !== 'code' && node.type !== 'thematicBreak') {
      tidyBlocks(node)
    }
    // a cell counts as left-aligned unless something else is asked for
    if (node.type === 'table') node.align = node.align?.map((a) => (a === 'left' ? null : a))
    kept.push(node)
  }
  parent.children = kept
}

function tidyParagraph(node: Tree, parent: Tree, kept: Tree[]) {
  const children = (node.children ??= [])
  if (children.length === 0 && node.data?.br) children.push({ type: 'html', value: node.data.br })
  const inTask = typeof parent.checked === 'boolean' && kept.length === 0
  const start = kept.length
  // the spaces before a tag could move it into the list above
  if (children[0]?.type === 'html') children[0].value = children[0].value!.trimStart()

  let line: Tree[] = []
  const endLine = () => {
    const paragraph = { ...node, children: line }
    tidyLines(paragraph, inTask && kept.length === start)
    if (paragraph.children.length > 0) kept.push(paragraph)
    line = []
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    const begun = line.some(isVisible)
    // behind its box a task needs a text, so HTML stays in the line there
    if (child.type !== 'html' || (inTask && !begun) || !(begun ? !fits(child.value!) : isBlock(children, i))) {
      line.push(...tagsOnly([child]))
      continue
    }
    if (begun) endLine()
    const block = htmlFrom(children.slice(i))
    kept.push({ type: 'html', value: block.value })
    line = []
    i += block.count - 1
  }
  endLine()

  if (kept.length > start) return
  if (node.data?.br) {
    kept.push({ type: 'html', value: node.data.br })
  } else if (inTask) {
    // an emptied task is just the box
    kept.push({ ...node, children: [{ type: 'html', value: parent.checked ? '[x]' : '[ ]' }] })
    parent.checked = null
  }
}

/** not a line break or plain spaces; no-break and full-width spaces are text */
const isVisible = (node: Tree) => node.type !== 'break' && (node.value === undefined || /[^ \t\n]/.test(node.value))

// ---------------------------------------------------------------- HTML

const isOne = (md: string, type: string) => {
  const { children } = parseTree(md)
  return children.length === 1 && children[0].type === type
}

const blockStarts = new Map<string, boolean>()

/** whether a line that begins like this is a block of HTML, as with a comment or <div> */
function beginsBlock(html: string): boolean {
  const start = html.slice(0, 40)
  let known = blockStarts.get(start)
  if (known === undefined) {
    known = isOne(`${start} x`, 'html')
    blockStarts.set(start, known)
  }
  return known
}

/** whether HTML can stand inside a text: a tag or a comment can, a block with several of them cannot */
function fits(html: string): boolean {
  if (/^<[^<>\n]*>$/.test(html)) return true
  const { children } = parseTree(`x${html}x`)
  return children.length === 1 && children[0].children?.[1]?.value === html
}

/** Puts HTML that was a block into a line: its tags stay, and what stood between them is text now. */
function tagsOnly(nodes: Tree[]): Tree[] {
  return nodes.flatMap((node) => {
    if (node.type !== 'html') return [node.children ? { ...node, children: tagsOnly(node.children) } : node]
    if (fits(node.value!)) return [node]
    const parts = node.value!.replace(/\s*\n\s*/g, ' ').split(/(<!--.*?-->|<\/?[a-z][^<>]*>)/i)
    return parts.map((value, i) => ({ type: i % 2 ? 'html' : 'text', value })).filter((part) => part.value)
  })
}

/** whether HTML at the start of a paragraph is a block, which ends at a blank line only */
function isBlock(nodes: Tree[], at: number): boolean {
  const html = nodes[at].value!
  return nodes.length === 1 || (html.includes('\n') ? isOne(html, 'html') : beginsBlock(html))
}

/**
 * The block of HTML that `nodes` begin with. Plain text right behind it is
 * written literally; anything else goes to a paragraph of its own, where it
 * keeps its marks.
 */
function htmlFrom(nodes: Tree[]): { value: string; count: number } {
  const other = nodes.findIndex((node) => node.type !== 'html' && node.type !== 'text')
  let count = other === -1 ? nodes.length : other
  while (other !== -1 && nodes[count - 1].type !== 'html') count--
  const value = nodes.slice(0, count).map((node) => node.value).join('')
  const { children } = parseTree(value)
  return children.length === 1 && children[0].value === value ? { value, count } : { value: nodes[0].value!, count: 1 }
}

// ---------------------------------------------------------------- lines

/** no spaces around line breaks, no blank lines, nothing invisible at the end */
function tidyLines(block: Tree, behindBox = false) {
  // these cannot hold a line break; a heading can if it is underlined, which HTML cannot be
  const first = block.children?.find(isVisible)
  const html = first?.type === 'html' && beginsBlock(first.value!)
  const oneLine = block.type === 'tableCell' || (block.type === 'heading' && ((block.depth ?? 1) > 2 || html))

  let lineStart = true
  let firstLeaf: Tree | undefined
  let last: Tree | undefined
  const forward = (parent: Tree) => {
    parent.children = joinMarks(parent.children ?? [])
    for (const node of parent.children) {
      if (oneLine && node.type === 'break') Object.assign(node, { type: 'text', value: ' ' })
      if (node.type === 'text') {
        let value = (node.value ?? '').replace(/[ \t]*\n[ \t\n]*/g, oneLine ? ' ' : '\n')
        if (lineStart) value = value.replace(/^[ \t\n]+/, '')
        // a tag alone on the first line begins a block of HTML, which would take in the lines behind it;
        // not behind the box of a task
        const alone = !behindBox && last?.type === 'html' && last === firstLeaf && value.startsWith('\n') && isOne(last.value!, 'html')
        if (alone) value = ` ${value.slice(1)}`
        if (value) lineStart = value.endsWith('\n')
        node.value = value
      } else if (node.type === 'break') {
        lineStart = true
      } else if (isMark(node) || node.type === 'link') {
        forward(node)
      } else {
        // a comment or block tag after a line break would begin a block of HTML
        if (node.type === 'html' && last?.type === 'break' && beginsBlock(node.value!)) {
          Object.assign(last, { type: 'text', value: last === firstLeaf ? '' : ' ' })
        }
        // a line break inside code is a space
        if (node.type === 'inlineCode') node.value = node.value?.replace(/[ \t]*\n\s*/g, ' ')
        if (node.type === 'html' && block.type !== 'paragraph') node.value = node.value!.replace(/\s*\n\s*/g, ' ')
        lineStart = false
      }
      if (!isMark(node) && node.type !== 'link' && node.value !== '') {
        firstLeaf ??= node
        last = node
      }
    }
  }
  forward(block)

  let lineEnd = true
  let blockEnd = true
  const backward = (parent: Tree) => {
    const kept: Tree[] = []
    for (const node of parent.children!.reverse()) {
      if (node.type === 'text') {
        if (lineEnd) node.value = node.value!.replace(/[ \t\n]+$/, '')
        if (!node.value) continue
        lineEnd = node.value.startsWith('\n')
        blockEnd = false
      } else if (node.type === 'break') {
        if (blockEnd) continue
        lineEnd = true
      } else if (isMark(node) || node.type === 'link') {
        backward(node)
        if (node.children!.length === 0) continue
        // <…> holds an address only, and nothing can be escaped in it
        const text = node.children![0].value ?? ''
        if (isSelfLink(node as never) && (!ADDRESS.test(text) || (block.type === 'tableCell' && text.includes('|')))) {
          node.children = [{ type: 'text', value: text[0] }, { type: 'text', value: text.slice(1) }]
        }
      } else {
        lineEnd = blockEnd = false
      }
      kept.push(node)
    }
    parent.children = kept.reverse()
  }
  backward(block)
  block.children = freeMarkers(block.children!, '', '')
}

/** `**a**__b__` is one bold run to the reader; two markers in a row are not */
function joinMarks(nodes: Tree[]): Tree[] {
  const out: Tree[] = []
  for (const node of nodes) {
    const last = out[out.length - 1]
    if (isMark(node) && last?.type === node.type) {
      last.children = [...last.children!, ...node.children]
    } else {
      out.push(node)
    }
  }
  return out
}

// ---------------------------------------------------------------- bold, italic, strikethrough

/** how Markdown sees a character beside a marker: a letter, a space (or nothing), punctuation */
const kind = (ch: string): 'letter' | 'space' | 'punctuation' =>
  !ch || /\s/.test(ch) ? 'space' : /[\p{P}\p{S}]/u.test(ch) ? 'punctuation' : 'letter'

const markerOf = (node: Tree) => (node.type === 'delete' ? '~' : node.marker || '*')

/**
 * The character a run of `marker` meets at one side of a node. Markers of the
 * same character belong to the run, what counts is behind them; a space counts
 * behind any marker.
 */
function edge(node: Tree | undefined, end: boolean, marker: string): string {
  if (!node) return ''
  if (node.type === 'text' || node.type === 'html') return (end ? node.value?.at(-1) : node.value?.[0]) ?? ''
  if (isMark(node)) {
    const behind = edge(node.children.at(end ? -1 : 0), end, marker)
    return markerOf(node) === marker || kind(behind) === 'space' ? behind : markerOf(node)
  }
  return node.type === 'break' ? ' ' : '`'
}

const NOTHING: Tree = { type: 'text', value: '' }

/**
 * Takes the outermost character or element off one side of a mark. A link
 * stays marked, from the inside.
 */
function peel(node: Tree & { children: Tree[] }, end: boolean): Tree {
  const at = end ? node.children.length - 1 : 0
  const child = node.children[at]
  let out = child
  if (isMark(child)) {
    const joined = markerOf(child) === markerOf(node) || kind(edge(child, end, '')) === 'space'
    if (!joined && node.type !== 'delete') {
      // `_` inside `**` can become part of its run, a strikethrough cannot
      if (child.type !== 'delete') {
        child.marker = node.marker
        return NOTHING
      }
      node.children.splice(at, 1)
      return child
    }
    out = peel(child, end)
    if (child.children.length === 0) node.children.splice(at, 1)
    if (!joined) {
      // `这是~~**重点**~~内容` does not work: what is struck out stays so, the bold gives way
      node.children.splice(end ? node.children.length : 0, 0, out)
      return NOTHING
    }
  } else if (child.type === 'text') {
    const value = child.value!
    const cut = (end ? /(?:\s+|.)$/su : /^(?:\s+|.)/su).exec(value)![0]
    out = { type: 'text', value: cut }
    child.value = end ? value.slice(0, value.length - cut.length) : value.slice(cut.length)
    if (!child.value) node.children.splice(at, 1)
  } else {
    node.children.splice(at, 1)
  }
  return out.type === 'link' ? { ...out, children: [{ ...node, children: out.children }] } : out
}

/**
 * Markers next to punctuation work only if the other side is not a letter:
 * `**注意：**内容` shows its stars. What stands in the way moves outside, which
 * is hardly visible for a colon or a bracket: `**注意**：内容`. `before` and
 * `after` are the characters around `nodes`.
 */
function freeMarkers(nodes: Tree[], before: string, after: string): Tree[] {
  const out: Tree[] = []
  const add = (node: Tree) => {
    const last = out[out.length - 1]
    if (node.value === '') return
    // also one that a mark was just moved into, see peel
    if (node.type === 'link' && node.children!.some(isMark)) node.children = freeMarkers(node.children!, '[', ']')
    if (last?.type === node.type && (node.type === 'text' || node.type === 'inlineCode')) last.value! += node.value
    else out.push(node)
  }
  nodes.forEach((node, i) => {
    if (!isMark(node)) return add(node)
    const tail: Tree[] = []
    const outside = (end: boolean) =>
      end
        ? tail[0] || nodes[i + 1] ? edge(tail[0] ?? nodes[i + 1], false, markerOf(node)) : after
        : out.length > 0 ? edge(out.at(-1), true, markerOf(node)) : before
    // an underscore inside a word is just an underscore
    const checkMarker = () => {
      if (node.marker === '_' && [false, true].some((end) => kind(outside(end)) === 'letter')) node.marker = '*'
    }
    const blocked = (end: boolean) => {
      const inside = kind(edge(node.children.at(end ? -1 : 0), end, markerOf(node)))
      return inside === 'space' || (inside === 'punctuation' && kind(outside(end)) === 'letter')
    }
    checkMarker()
    while (node.children.length > 0 && blocked(false)) add(peel(node, false))
    while (node.children.length > 0 && blocked(true)) {
      const part = peel(node, true)
      if (part !== NOTHING) tail.unshift(part)
    }
    if (node.children.length > 0) {
      checkMarker()
      const sides = [outside(false), outside(true)]
      const inner = (first: Tree, side: string) => (isMark(first) && markerOf(first) === markerOf(node) ? side : markerOf(node))
      node.children = freeMarkers(
        node.children,
        inner(node.children[0], sides[0]),
        inner(node.children.at(-1)!, sides[1]),
      )
      add(node)
    }
    tail.forEach(add)
  })
  return out
}

/** the markers as they are; mdast-util-to-markdown would write some neighbours as &#x…; */
function mark(construct: string, size: number): Handler {
  const handler: Handler = (node, _parent, state, info) => {
    const marker = markerOf(node)
    const exit = state.enter(construct)
    const tracker = state.createTracker(info)
    let value = tracker.move(marker.repeat(size))
    value += tracker.move(
      state.containerPhrasing(node, { before: value, after: marker, ...tracker.current() }),
    )
    value += tracker.move(marker.repeat(size))
    exit()
    return value
  }
  handler.peek = markerOf
  return handler
}

/**
 * A list that begins with an empty item or another number than 1 is read as
 * text unless a blank line stands before it, also inside a quote or an item.
 */
function join(left: Tree, right: Tree): number | undefined {
  // the rows would go on the text inside the list or quote
  if (right.type === 'table' && (left.type === 'list' || left.type === 'blockquote')) return 1
  for (let node: Tree | undefined = right; node && /^(?:list|listItem|blockquote)$/.test(node.type); node = node.children?.[0]) {
    if (node.type !== 'list') continue
    if ((node.ordered && node.start !== 1) || !node.children?.[0]?.children?.length) return 1
  }
  return undefined
}

const handlers: Record<string, Handler> = {
  root: (node, _parent, state, info) => {
    tidyBlocks(node)
    return state.containerFlow(node, info)
  },
  text: (node, parent, state, info) => {
    const index = state.indexStack[state.indexStack.length - 1]
    return state.safe(node.value ?? '', {
      ...info,
      beforeNode: parent?.children?.[index - 1],
      afterNode: parent?.children?.[index + 1],
    })
  },
  strong: mark('strong', 2),
  emphasis: mark('emphasis', 1),
  delete: mark('strikethrough', 2),
}

// ---------------------------------------------------------------- a <br> on a line of its own

const isBreakTag = (node: Tree) => node.type === 'html' && /^<br\s*\/?\s*>$/i.test((node.value ?? '').trim())

/**
 * Such a line is shown as an empty paragraph. The paragraph remembers how the
 * tag was written, so it goes back into the file, while an empty line made in
 * the editor leaves nothing behind.
 */
const loneBreaks = $remark('mdrLoneBreaks', () => () => (tree) => {
  const visit = (node: Tree) => {
    const only = node.children?.length === 1 ? node.children[0] : undefined
    if (node.type === 'paragraph' && only && isBreakTag(only)) {
      node.data = { br: only.value }
      node.children = []
    }
    node.children?.forEach(visit)
  }
  visit(tree as Tree)
})

// ---------------------------------------------------------------- text and marks

interface Marked {
  node: Tree
  marks: Tree[]
}

/** one text or element with the marks around it, the way the syntax tree names them */
function marked(node: PMNode): Marked {
  const { attrs } = node
  const marks: Tree[] = []
  let code = false
  for (const { type, attrs: own } of node.marks) {
    if (type.name === 'inlineCode') code = true
    else if (type.name === 'strike_through') marks.push({ type: 'delete' })
    else if (type.name === 'link') marks.push({ type: 'link', url: own.href, title: own.title })
    else marks.push({ type: type.name, marker: own.marker })
  }
  const plain = (): Tree => {
    switch (node.type.name) {
      case 'text':
        return { type: code ? 'inlineCode' : 'text', value: node.text }
      case 'hardbreak':
        return attrs.isInline ? { type: 'text', value: '\n' } : { type: 'break' }
      case 'image':
        return { type: 'image', url: attrs.src, title: attrs.title, alt: attrs.alt }
      case 'footnote_reference':
        return { type: 'footnoteReference', label: attrs.label, identifier: attrs.label }
      default:
        return { type: 'html', value: attrs.value ?? '' }
    }
  }
  return { node: plain(), marks }
}

/**
 * Puts the marks around the text, the one that reaches furthest outermost:
 * `[**a** b](x)` and `**[a](x) b**` stay what they are. Milkdown always nests
 * them in the same order, which splits one of the two.
 */
function nest(content: Marked[]): Tree[] {
  const same = (a: Tree, b: Tree) =>
    a.type === b.type && a.marker === b.marker && a.url === b.url && a.title === b.title
  const out: Tree[] = []
  for (let i = 0; i < content.length; ) {
    let end = i
    let outer: Tree | undefined
    for (const mark of content[i].marks) {
      let to = i + 1
      while (to < content.length && content[to].marks.some((m) => same(m, mark))) to++
      if (to > end || (to === end && mark.type === 'delete')) [end, outer] = [to, mark]
    }
    if (!outer) {
      out.push(content[i++].node)
      continue
    }
    const inside = content.slice(i, end).map(({ node, marks }) => ({ node, marks: marks.filter((m) => !same(m, outer)) }))
    out.push({ ...outer, children: nest(inside) })
    i = end
  }
  return out
}

/**
 * Milkdown writes everything a mark for code covers as code, and leaves out
 * what is not text: a picture or a line break in such a selection was lost.
 */
function writeInline(state: SerializerState, content: Fragment) {
  const parts: Marked[] = []
  content.forEach((node) => parts.push(marked(node)))
  // a block of HTML shows no bold; a link around it makes it a text like others
  if (parts.length === 1 && parts[0].node.type === 'html') parts[0].marks = parts[0].marks.filter((m) => m.type === 'link')
  for (const { type, children, value, ...props } of nest(parts)) {
    state.addNode(type, children as never, value, props as never)
  }
}

const paragraph = paragraphSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    attrs: { br: { default: null, validate: 'string|null' } },
    parseMarkdown: {
      match: base.parseMarkdown.match,
      runner: (state, node, type) => {
        state.openNode(type, { br: (node as Tree).data?.br ?? null })
        state.next(node.children)
        state.closeNode()
      },
    },
    toMarkdown: {
      match: base.toMarkdown.match,
      runner: (state, node) => {
        state.openNode('paragraph', undefined, { data: { br: node.attrs.br as string | null } })
        writeInline(state, node.content)
        state.closeNode()
      },
    },
  }
})

const heading = headingSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    toMarkdown: {
      match: base.toMarkdown.match,
      runner: (state, node) => {
        state.openNode('heading', undefined, { depth: node.attrs.level as number })
        writeInline(state, node.content)
        state.closeNode()
      },
    },
  }
})

const [tableHeader, tableCell] = [tableHeaderSchema, tableCellSchema].map((schema) =>
  schema.extendSchema((prev) => (ctx) => {
    const base = prev(ctx)
    return {
      ...base,
      toMarkdown: {
        match: base.toMarkdown.match,
        runner: (state, node) => {
          state.openNode('tableCell')
          node.forEach((block) => writeInline(state, block.content))
          state.closeNode()
        },
      },
    }
  }),
)

// ---------------------------------------------------------------- set-up

/** call before the editor is created */
export async function setupMarkdown(editor: Editor): Promise<void> {
  editor.config((ctx) => {
    const options = ctx.get(remarkStringifyOptionsCtx)
    ctx.set(remarkStringifyOptionsCtx, {
      ...options,
      bullet: '-',
      emphasis: '*',
      fences: true,
      handlers: { ...options.handlers, ...handlers } as typeof options.handlers,
      join: [...(options.join ?? []), join] as typeof options.join,
    })
    ctx.set(remarkGFMPlugin.options.key, {
      // 1~2 天 is a range; src/lib/markdownTree.ts reads the file the same way
      singleTilde: false,
      // no padding: it would change every row along with one cell
      stringLength: () => 3,
    })
  })
  await editor.remove(remarkPreserveEmptyLinePlugin)
  editor.use([loneBreaks, paragraph, heading, tableHeader, tableCell].flat())
}

/** the last empty paragraph is only a place to type and is not written */
export function docToMarkdown(doc: PMNode, serializer: (doc: PMNode) => string): string {
  const last = doc.lastChild
  const written = last?.type.name === 'paragraph' && last.content.size === 0 && last.attrs.br
  return serializer(written ? doc.copy(doc.content.addToEnd(last.type.create())) : doc)
}
