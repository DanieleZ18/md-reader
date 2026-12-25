// What is pasted, and where it goes. And what is copied out of a cell of a table.

import type { Ctx } from '@milkdown/kit/ctx'
import { parserCtx, schemaCtx, serializerCtx } from '@milkdown/kit/core'
import { isTextOnlySlice } from '@milkdown/kit/prose'
import { cellAround } from '@milkdown/kit/prose/tables'
import { closeHistory } from 'prosemirror-history'
import { Fragment, type Node as PMNode, type ResolvedPos, Slice } from 'prosemirror-model'
import type { EditorProps } from 'prosemirror-view'
import { prepareLoaded } from './loadedDoc'
import { isBare, tidyHtml } from './pastedHtml'
import { readPasted } from './pastedText'
import { pasteIntoTable } from './tableCells'

/** what VS Code calls the files that hold Markdown */
const MARKDOWN_FILE = /^(?:markdown|mdx|quarto|prompt|instructions|chatmode|chatagent|skill)$/

/** the language of the file that text was copied from in VS Code */
function vscodeLanguage(data: DataTransfer): string {
  try {
    return (JSON.parse(data.getData('vscode-editor-data')) as { mode?: string }).mode ?? ''
  } catch {
    return ''
  }
}

/**
 * Milkdown leaves these to its own plugin, which reads every text as Markdown.
 * Properties of the view come before those of plugins.
 */
export function pasteProps(ctx: Ctx): EditorProps {
  const codeBlock = ($at: ResolvedPos, text: string, language = '') => {
    const { schema } = $at.doc.type
    return new Slice(Fragment.from(schema.nodes.code_block.create({ language }, text ? schema.text(text) : null)), 0, 0)
  }

  /** `$to`: where the text that is replaced ends */
  const textSlice = (pasted: string, $at: ResolvedPos, $to = $at, markdown = false): Slice => {
    const { schema } = $at.doc.type
    const text = pasted.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
    if (!text.trim()) return text ? new Slice(Fragment.from(schema.text(text)), 0, 0) : Slice.empty
    const ownLine = $at.parentOffset === 0 && $to.parentOffset === $to.parent.content.size && !cellAround($at)
    const read = readPasted(text, { ownLine, markdown })
    if ('code' in read) return codeBlock($at, read.code)
    // the same preparation as for a file, so that no short row loses its columns
    const doc = ctx.get(parserCtx)(read.markdown)
    let { content } = prepareLoaded(doc)
    if (content.childCount > doc.childCount) content = content.cut(0, content.size - content.lastChild!.nodeSize)
    return Slice.maxOpen(spacesAround(content, text))
  }

  return {
    // Out of formatted text in a cell Milkdown makes a table with this one cell.
    clipboardTextSerializer({ content, openStart, openEnd }) {
      const { topNodeType, nodes } = ctx.get(schemaCtx)
      const doc = topNodeType.create(null, content)
      const $from = doc.resolve(openStart)
      const { parent } = $from
      const formatted = parent.childCount > 1 || !parent.firstChild?.isText
      if (!formatted || !cellAround($from) || !$from.sameParent(doc.resolve(doc.content.size - openEnd))) return ''
      return ctx.get(serializerCtx)(topNodeType.create(null, nodes.paragraph.create(null, parent.content))).trimEnd()
    },
    clipboardTextParser(text, $at, _plain, { state }) {
      const { $from, $to } = state.selection
      return textSlice(text, $at, $at.pos === $from.pos ? $to : $at)
    },
    transformPastedHTML: tidyHtml,
    handlePaste(view, event, slice) {
      const { state } = view
      const { $from, $to } = state.selection
      const data = event.clipboardData
      if (!data || $from.parent.type.spec.code) return false
      const text = data.getData('text/plain')
      const html = data.getData('text/html')
      const language = vscodeLanguage(data)
      if (text && language) {
        slice =
          language === 'plaintext' || MARKDOWN_FILE.test(language)
            ? textSlice(text, $from, $to, language !== 'plaintext')
            : codeBlock($from, text.replace(/\r\n?/g, '\n'), language)
      } else if (html && text.includes('\n') && isBare(html)) {
        // part of a code block: the lines are in the plain text only
        slice = textSlice(text, $from, $to)
      }
      if (slice.size === 0) return !!text
      const plain = isTextOnlySlice(slice)
      const tr =
        pasteIntoTable(state, slice) ??
        (plain ? state.tr.replaceSelectionWith(plain, true) : state.tr.replaceSelection(keepBlocks(slice)))
      // undone on its own, also right after typing
      view.dispatch(closeHistory(tr).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'))
      return true
    },
  }
}

/** Markdown has no spaces at the ends, but a pasted word may have some */
function spacesAround(content: Fragment, text: string): Fragment {
  const [before] = /^[ \t]*/.exec(text)!
  const [behind] = /[ \t]*$/.exec(text)!
  const { firstChild: first, lastChild: last } = content
  if (first?.type.name === 'paragraph' && before) {
    content = content.replaceChild(0, first.copy(Fragment.from(first.type.schema.text(before)).append(first.content)))
  }
  if (last?.type.name === 'paragraph' && behind) {
    const now = content.lastChild!
    content = content.replaceChild(content.childCount - 1, now.copy(now.content.append(Fragment.from(now.type.schema.text(behind)))))
  }
  return content
}

/**
 * The ends of a slice join the text around them. A code block must not, and
 * neither a heading that comes with other blocks.
 */
function keepBlocks(slice: Slice): Slice {
  const open = (depth: number, side: 'firstChild' | 'lastChild') => {
    let node: PMNode | null = null
    for (let d = 0; d < depth; d++) node = (node ?? slice.content)[side]
    const whole = node?.type.spec.code || (node?.type.name === 'heading' && slice.content.childCount > 1)
    return whole ? depth - 1 : depth
  }
  return new Slice(slice.content, open(slice.openStart, 'firstChild'), open(slice.openEnd, 'lastChild'))
}
