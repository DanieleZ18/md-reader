// Milkdown's rules turn `**a**` or `# ` into formatting while it is typed, but
// they accept more than Markdown does: `*.md and *.ts` lost its asterisks. Every
// rule applies only where Markdown would read the typed text the same way.

import { SchemaReady, inputRulesCtx } from '@milkdown/kit/core'
import type { MilkdownPlugin } from '@milkdown/kit/ctx'
import { InputRule, undoInputRule } from '@milkdown/kit/prose/inputrules'
import { cellAround } from '@milkdown/kit/prose/tables'
import type { EditorState, Plugin, Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { endOf, parseTree, startOf, type Tree } from '../lib/markdownTree'

type Handler = (state: EditorState, match: RegExpExecArray, start: number, end: number) => Transaction | null

/** the parts of a rule its type does not show; Milkdown runs the rules itself */
interface Rule {
  match: RegExp
  handler: Handler
}

/** `- `, `# ` and the like, typed at the start of a block */
function makesBlock(state: EditorState, match: RegExpExecArray, start: number, end: number): boolean {
  const $start = state.doc.resolve(start)
  if (cellAround($start)) return false
  const behind = $start.parent.textBetween(end - $start.start(), $start.parent.content.size, undefined, '\ufffc')
  const task = /^\[/.test(match[0])
  // a box belongs to the first paragraph of an item
  if (task && ($start.node(-1).type.name !== 'list_item' || $start.index(-1) > 0)) return false
  const [block] = parseTree((task ? '- ' : '') + match[0] + (task ? 'x' : behind)).children
  if (task) return typeof block.children?.[0].checked === 'boolean'
  return block.type !== 'paragraph' && (block.type !== 'code' || match[0].startsWith('```'))
}

/** `**a**` and the like, closed by the character just typed */
function makesInline(state: EditorState, match: RegExpExecArray, start: number): boolean {
  const { input } = match
  const $start = state.doc.resolve(start)
  // `input` is the text before the caret, or its last part, and what was typed
  const from = start - $start.start() - match.index
  let text = input
  $start.parent.forEach((node, offset) => {
    // markers in code are code
    if (!node.marks.some((mark) => mark.type.spec.code)) return
    const [a, b] = [offset - from, offset - from + node.nodeSize].map((i) => Math.min(Math.max(i, 0), input.length))
    text = text.slice(0, a) + '.'.repeat(b - a) + text.slice(b)
  })
  // the space keeps `- *a*` a paragraph and counts like the start of a line
  const before = '\ufffc '
  const tree = parseTree(before + text.replace(/\ufffc/g, '.'))
  const marker = match[0].endsWith(')') ? '!' : match[0].at(-1)!
  const opened = before.length + match.index + match[0].indexOf(marker)
  let found = false
  const visit = (node: Tree) => {
    if (node.type !== 'text' && startOf(node) === opened && endOf(node) === before.length + text.length) found = true
    node.children?.forEach(visit)
  }
  tree.children[0].children?.forEach(visit)
  return found
}

const strict = (rule: InputRule): InputRule => {
  const { match: pattern, handler } = rule as unknown as Rule
  const makes = pattern.source.startsWith('^') ? makesBlock : makesInline
  return new InputRule(pattern, (state, match, start, end) => {
    const typed = match as RegExpExecArray
    // the rule for pictures also finds one further back and would replace the wrong text
    if (typed.index + typed[0].length !== typed.input.length) return null
    return makes(state, typed, start, end) ? handler(state, typed, start, end) : null
  })
}

/** to be used after all other plugins, when their rules are there */
export const strictRules: MilkdownPlugin = (ctx) => async () => {
  await ctx.wait(SchemaReady)
  ctx.update(inputRulesCtx, (rules) => rules.map(strict))
}

/**
 * `_private_` is emphasis until a letter follows: `_private_name` is a name. So
 * the letter takes the rule back.
 */
export function continueName(view: EditorView, text: string): boolean {
  if (!/^[\p{L}\p{N}_]/u.test(text)) return false
  const { state } = view
  const rules = state.plugins.find((plugin) => (plugin.spec as { isInputRules?: boolean }).isInputRules) as Plugin
  const last = rules?.getState(state) as { from: number; text: string } | null
  if (last?.text !== '_') return false
  return undoInputRule(state, (tr) => view.dispatch(tr.insertText(text, last.from + 1)))
}
