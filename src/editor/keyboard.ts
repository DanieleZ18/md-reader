import type { Ctx } from '@milkdown/kit/ctx'
import { Plugin, TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { codeViews } from './codeViews'

/** whether no field, button or document on the page has the keyboard */
export function keyboardIsFree(): boolean {
  const active = document.activeElement
  // a document that has just been hidden can still count as active
  return active === null || active === document.body || !active.checkVisibility()
}

/** Gives the keyboard to the text at the caret, in a code block as well. */
export function focusCaret(view: EditorView): void {
  const { $anchor, $head } = view.state.selection
  const block =
    $head.parent.type.spec.code && $anchor.sameParent($head) ? view.nodeDOM($head.before()) : null
  const el = block instanceof Element ? block.querySelector('.cm-editor') : null
  const code = el && codeViews.get(el)
  if (!code) {
    view.focus()
    return
  }
  // CodeMirror tells the document its own caret as soon as it has the keyboard,
  // and in a block that was built anew that one is at the start
  code.dispatch({ selection: { anchor: $anchor.parentOffset, head: $head.parentOffset } })
  code.focus()
}

/** Must come after the plugins for lists and tables, which know Shift+Tab. */
export const keyboardPlugin = new Plugin({
  props: {
    // Where nothing can be outdented it stays in the text, as Tab does. The
    // browser would go to the button in front, which closes the window.
    handleKeyDown: (_view, e) => e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey,
    handleDOMEvents: {
      // ProseMirror 1.43: a click at the very place of the caret, while something
      // else has the keyboard, would put the caret at the start of the document
      mousedown(view, e) {
        if (e.button === 0 && view.editable && !view.hasFocus()) view.focus()
        return false
      },
    },
  },
})

/**
 * Closes the insert menu and the link box. The menu takes the arrow keys and
 * Enter from the whole window for as long as it is open. (The selection toolbar
 * takes no keys, editor.css hides it.)
 */
export function closeFloating(ctx: Ctx, view: EditorView): void {
  ctx.get<{ hide(): void }, 'menuAPICtx'>('menuAPICtx').hide()
  const box = view.dom.parentElement?.querySelector('.milkdown-link-edit[data-show="true"]')
  if (!box) return
  // it closes when the selection is no longer the text of the link
  const { state } = view
  view.dispatch(state.tr.setSelection(TextSelection.near(state.selection.$to, -1)))
}
