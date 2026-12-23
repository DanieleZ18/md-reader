// Random documents, random edits, several saves in a row. The same seeds give the
// same run; `SEED=5000 COUNT=3000` in front of the command tries others.
import { joinBackward, splitBlock, toggleMark } from 'prosemirror-commands'
import { undo } from 'prosemirror-history'
import type { Node as PMNode } from 'prosemirror-model'
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list'
import { TextSelection, type Command, type EditorState } from 'prosemirror-state'
import { expect, test } from 'vitest'
import { buildBaseline, prepareSave } from '../src/lib/sourceMap'
import { markdownKit } from './markdownKit'

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const first = Number(env.SEED ?? 1)
const count = Number(env.COUNT ?? 300)
const kit = await markdownKit()

function random(seed: number) {
  let s = seed >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[int(list.length)] }
}
type Random = ReturnType<typeof random>

// ---------------------------------------------------------------- documents

const PIECES = [
  '配置', '说明：', '（可选）', '“引号”', 'the quick fox', 'snake_case', '2 * 3', '#tag', '- dash', '1. one', '1~2天', 'a | b', '[x]', '😀',
  'C:\\Users\\me\\.claude\\CLAUDE.md', 'D:\\logs\\_old\\*.log', '\\*not\\*', '1986\\. A', 'a \\\\ b', 'AT&amp;T', '&lt;tag&gt;', '&nbsp;x', '\\[a\\]',
  '**重点**', '__b__', '_it_', '***both***', '~~删除~~', '`a_b*c`', '`` x`y ``', '[链接](https://example.com/a_b)', "[t](u 't')",
  '<https://example.com/a_b>', 'https://example.com/a_b?x=1&y=2', 'www.example.com', 'me@x.com', '![图](a.png "t")', '<kbd>Ctrl</kbd>',
]
/** what the lines around it can change the meaning of */
const TRICKY = ['<u>', '<!-- c -->', '<br>', 'x&#x20;', '**b&#x20;**', 'me@x.com&#x20;', '&#x20;x']
let pieces = PIECES

function text(r: Random, lines: boolean): string {
  let out = r.pick(pieces)
  for (let n = r.int(5); n > 0; n--) out += (lines && r.chance(0.15) ? r.pick(['\n', '  \n', '\\\n']) : ' ') + r.pick(pieces)
  return out
}

const indent = (block: string, first: string, others: string) =>
  block.split('\n').map((line, i) => (i === 0 ? first + line : line && others + line)).join('\n')

function list(r: Random, depth: number): string {
  const ordered = r.chance(0.4)
  const [mark, start, task] = [ordered ? r.pick(['.', ')']) : r.pick(['-', '*', '+']), r.pick([1, 1, 3, 9]), r.chance(0.2)]
  const items = Array.from({ length: 1 + r.int(4) }, (_, i) => {
    const open = `${ordered ? start + i : ''}${mark}${' '.repeat(r.pick([1, 1, 2, 3]))}`
    if (r.chance(0.05)) return open.trimEnd()
    const inner = depth < 2 && r.chance(0.3) ? `\n${r.chance(0.7) ? list(r, depth + 1) : code(r)}` : ''
    return indent((task ? r.pick(['[ ] ', '[x] ', '[X] ']) : '') + text(r, true) + inner, open, ' '.repeat(open.length))
  })
  return items.join(r.pick(['\n', '\n', '\n\n']))
}

function code(r: Random): string {
  const fence = r.pick(['```', '~~~', '````'])
  const lines = Array.from({ length: r.int(4) }, () => `${r.pick(['x = 1', '  a\\_b', '# no', '', '- a'])}\n`)
  return `${fence}${r.pick(['', 'js', 'ts title="a" {1}'])}\n${lines.join('')}${fence}`
}

function table(r: Random): string {
  const width = 1 + r.int(3)
  const row = (cells: string[]) => `| ${cells.join(r.pick([' | ', '   | ']))} |`
  const cell = () => (r.chance(0.1) ? '' : text(r, false).replace(/\|/g, '\\|'))
  const rows = Array.from({ length: 1 + r.int(4) }, () => row(Array.from({ length: r.chance(0.8) ? width : 1 }, cell)))
  const ruler = `|${Array.from({ length: width }, () => r.pick(['---', ' :-: ', '--:'])).join('|')}|`
  return [row(Array.from({ length: width }, cell)), ruler, ...rows].join('\n')
}

function file(r: Random): string {
  const block = () =>
    r.pick([
      () => text(r, true), () => text(r, true), () => list(r, 0), () => list(r, 0), () => code(r), () => table(r),
      () => `${r.pick(['#', '##', '####'])} ${text(r, false)}`, () => `${r.pick(['标题', 'T'])}\n===`, () => r.pick(['---', '***']),
      () => indent(text(r, true), '> ', '> '), () => '    code\n      a\\_b\n\n段落',
    ])()
  let out = block()
  for (let n = r.int(4); n > 0; n--) out += r.pick(['\n\n', '\n\n', '\n\n\n', '  \n\n']) + block()
  out += r.pick(['\n', '\n', '', '\n\n'])
  return r.chance(0.3) ? out.replace(/\n/g, '\r\n') : out
}

// ---------------------------------------------------------------- edits

function placesIn(doc: PMNode): number[] {
  const places: number[] = []
  doc.descendants((node, pos) => {
    if (node.isTextblock) for (let i = 0; i <= node.content.size; i++) places.push(pos + 1 + i)
  })
  return places
}

function edit(state: EditorState, r: Random): { state: EditorState; typed?: string } {
  const at = r.pick(placesIn(state.doc))
  const $at = state.doc.resolve(at)
  const to = Math.min($at.end(), at + 1 + r.int(6))
  let next = state
  const run = (command: Command, from = at, end = from) => {
    next = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, end)))
    command(next, (tr) => (next = next.apply(tr)))
  }
  const { nodes, marks } = state.schema
  const inItem = $at.node(-1)?.type === nodes.list_item
  const typed = r.pick(['X', '新的'])
  const kind = r.int(9)
  // the first text of a paragraph takes a line of its own, and bold text its markers
  const plain = $at.parent.content.size > 0 && !state.storedMarks
  if (kind < 3) return { state: state.apply(state.tr.insertText(typed, at)), typed: plain ? typed : undefined }
  if (kind === 3) next = state.apply(state.tr.delete(at, to))
  if (kind === 4) run(inItem ? splitListItem(nodes.list_item) : splitBlock)
  if (kind === 5) run(joinBackward, $at.start())
  if (kind === 6 && $at.parent.type !== nodes.code_block) run(toggleMark(r.pick([marks.strong, marks.emphasis])), at, to)
  if (kind === 7) run(r.pick([sinkListItem, liftListItem])(nodes.list_item))
  if (kind === 8) next = state.apply(state.tr.insertText(r.pick(['# ', '*', 'D:\\_a', '<b>', '[^1]', 'https://a.b/c_d']), at))
  return { state: next }
}

/** blocks and their text; what the marks of a text may lose is checked in fidelity.test.ts */
function outline(node: PMNode): unknown {
  if (node.isTextblock) {
    let content = ''
    node.forEach((child) => (content += child.text ?? child.attrs.value ?? child.attrs.src ?? ''))
    content = content.replace(/\s+/g, '')
    return node.type.name === 'paragraph' ? content : [node.type.name, node.attrs.level ?? node.attrs.language, content]
  }
  const children: unknown[] = []
  node.forEach((child) => children.push(outline(child)))
  const filled = children.filter((child) => child !== '')
  // an empty task cannot be told from the text [ ]
  if (node.attrs.checked != null && children[0] === '') return [node.type.name, null, '[ ]', ...filled]
  if (node.attrs.checked != null) return [node.type.name, node.attrs.checked, ...filled]
  if (/^table/.test(node.type.name)) {
    while (children.length > 0 && String(children[children.length - 1]).replace(/table_\w+|,/g, '') === '') children.pop()
    return [node.type.name, ...children]
  }
  return [node.type.name, node.attrs.order, ...filled]
}

const shown = (doc: PMNode) => JSON.stringify(outline(doc)).replace(/"\[[ x]?\]"/g, '"[ ]"')
const lf = (md: string) => md.replace(/\r\n/g, '\n')

/** whether `after` is `before` with `typed` put in at one place */
function isInserted(before: string, after: string, typed: string): boolean {
  let same = 0
  while (same < before.length && before[same] === after[same]) same++
  for (let at = same; at >= 0 && at >= same - typed.length; at--) {
    if (before.slice(0, at) + typed + before.slice(at) === after) return true
  }
  return false
}

test('random edits change nothing else and open again', () => {
  for (let seed = first; seed < first + count; seed++) {
    const r = random(seed)
    let source = file(r)
    let state = kit.open(source)
    let loaded = state.doc
    let baseline = buildBaseline(source, kit.toMarkdown(state))
    const about = (what: string) => `seed ${seed}: ${what}\n${JSON.stringify(source)}`
    expect(baseline, about('opens as source')).not.toBeNull()
    const eol = source.includes('\r\n') ? '\r\n' : '\n'
    expect(prepareSave(baseline!, kit.toMarkdown(state), eol).body, about('not the same bytes')).toBe(source)
    state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)))
    expect(state.doc.eq(loaded), about('a click is an edit')).toBe(true)

    for (let save = 0; save < 2; save++) {
      const edits = Array.from({ length: r.pick([1, 1, 2, 4]) }, () => {
        let done: ReturnType<typeof edit> = { state }
        try {
          done = edit(state, r)
        } catch {
          // Milkdown's list plugin throws at a few edits; the document stays as it was
        }
        state = done.state
        return done
      })
      if (save === 0) {
        let back = state
        while (undo(back, (tr) => (back = back.apply(tr))));
        expect(back.doc.eq(loaded), about('undo does not lead back')).toBe(true)
      }
      const { body, next } = prepareSave(baseline!, kit.toMarkdown(state), eol)
      expect(next, about('refused')).not.toBeNull()
      const again = kit.open(body)
      expect(shown(again.doc), about(`differs after ${JSON.stringify(body)}`)).toBe(shown(state.doc))
      expect(buildBaseline(body, kit.toMarkdown(again)), about(`opens as source once saved: ${JSON.stringify(body)}`)).not.toBeNull()
      const markup = (md: string) => md.match(/<br|&#\w+;/g)?.length ?? 0
      expect(markup(body), about(`new markup in ${JSON.stringify(body)}`)).toBeLessThanOrEqual(markup(source))
      const { typed } = edits[0]
      // a letter beside a marker, an address or a list may take more than itself
      if (typed && edits.length === 1 && !isInserted(source, body, typed)) {
        const bare = (md: string) => lf(md).replace(/\[((?:www|http)[^\]]*)\]\([^)]*\)/g, '$1').replace(/[\s\\|*_<>-]|&\w+;/g, '')
        expect(isInserted(bare(source), bare(body), typed), about(`more than typed: ${JSON.stringify(body)}`)).toBe(true)
      }
      source = body
      baseline = next
      loaded = state.doc
    }
  }
}, 60_000 + 40 * count)

test('a typed letter costs the file no escape or entity anywhere', () => {
  // a space spelled `&#x20;` means nothing at the end of a line, and goes when the text goes on there
  const spelled = (md: string) => md.match(/\\(?!\r?\n)|&(?!#x20;)#?\w+;/g)?.length ?? 0
  pieces = [...PIECES, ...TRICKY]
  for (let seed = first; seed < first + count; seed++) {
    const r = random(seed)
    const source = file(r)
    const state = kit.open(source)
    const baseline = buildBaseline(source, kit.toMarkdown(state))
    expect(baseline, `seed ${seed} opens as source\n${JSON.stringify(source)}`).not.toBeNull()
    // in code over several lines a line break looks like the spaces beside it, so not between those
    const code = state.schema.marks.inlineCode
    const places = placesIn(state.doc).filter((at) => {
      const $at = state.doc.resolve(at)
      const [from, to] = [Math.max($at.start(), at - 1), Math.min($at.end(), at + 1)]
      return !(state.doc.rangeHasMark(from, to, code) && /\s/.test(state.doc.textBetween(from, to)))
    })
    for (let n = 0; n < 4; n++) {
      const typed = state.apply(state.tr.insertText('X', r.pick(places)))
      const { body } = prepareSave(baseline!, kit.toMarkdown(typed), source.includes('\r\n') ? '\r\n' : '\n')
      const about = `seed ${seed}\n${JSON.stringify(source)}\n${JSON.stringify(body)}`
      expect(spelled(body), about).toBeGreaterThanOrEqual(spelled(source))
    }
  }
  pieces = PIECES
}, 60_000 + 40 * count)
