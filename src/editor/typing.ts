import { editorViewOptionsCtx, type Editor } from '@milkdown/kit/core'
import type { Ctx } from '@milkdown/kit/ctx'
import { imageSchema, listItemSchema } from '@milkdown/kit/preset/commonmark'
import { splitListItem } from '@milkdown/kit/prose/schema-list'
import { cellAround } from '@milkdown/kit/prose/tables'
import { $prose } from '@milkdown/kit/utils'
import type { EditorState, PluginSpec, PluginView } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { linkBox } from './linkBox'
import { pasteProps } from './paste'
import { addRowAtEnd, tableSelection } from './tableCells'
import { continueName, strictRules } from './typingRules'

/** Enter behind a finished task: what comes next is still to be done. */
function nextTask(ctx: Ctx, { state, dispatch }: EditorView): boolean {
  const { $from, empty } = state.selection
  const item = $from.depth > 1 ? $from.node(-1) : null
  if (!empty || item?.type !== listItemSchema.type(ctx) || !item.attrs.checked) return false
  if ($from.parentOffset === 0 || $from.parentOffset < $from.parent.content.size) return false
  return splitListItem(item.type, { ...item.attrs, checked: false })(state, dispatch)
}

/** Milkdown took the description of a copied picture for its title, too */
const image = imageSchema.extendSchema((prev) => (ctx) => ({
  ...prev(ctx),
  parseDOM: [
    {
      tag: 'img[src]',
      getAttrs: (dom) => ({
        src: dom.getAttribute('src') ?? '',
        alt: dom.getAttribute('alt') ?? '',
        title: dom.getAttribute('title') ?? '',
      }),
    },
  ],
}))

/** Everything in the insert menu is a block, and a block in a cell would tear the table in two. */
function noMenuInCells(ctx: Ctx) {
  ctx.update<PluginSpec<unknown>, string>('CREPE_MENU_SLASH_SPEC', (spec) => ({
    ...spec,
    view: (view) => {
      const menu = spec.view!(view) as PluginView & { hide(): void }
      const { update } = menu
      menu.update = (view: EditorView, before: EditorState) => {
        if (cellAround(view.state.selection.$from)) menu.hide()
        else update?.(view, before)
      }
      return menu
    },
  }))
}

/**
 * What typing and pasting do beyond Milkdown's own rules. To be called before
 * the editor is created. `notice`: tells the user something in one sentence.
 */
export async function setupTyping(editor: Editor, notice: (text: string) => void): Promise<void> {
  editor.config((ctx) => {
    noMenuInCells(ctx)
    ctx.update(editorViewOptionsCtx, (options) => ({
      ...options,
      ...pasteProps(ctx),
      handleKeyDown(view, event) {
        if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return false
        if (event.key === 'Enter') return nextTask(ctx, view)
        return event.key === 'Tab' && addRowAtEnd(ctx, view)
      },
      handleTextInput: (view, _from, _to, text) => continueName(view, text),
    }))
  })
  editor.use([image, $prose(() => tableSelection), linkBox(notice), strictRules].flat())
}
