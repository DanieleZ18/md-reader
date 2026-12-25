import type { Ctx } from '@milkdown/kit/ctx'
import { cellAround } from '@milkdown/kit/prose/tables'
import type { ResolvedPos } from 'prosemirror-model'
import { Plugin, Selection, TextSelection } from 'prosemirror-state'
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

const inCode = ($at: ResolvedPos) => $at.parent.type.spec.code === true

/**
 * PageUp with less than a page above the caret. The browser would take the caret
 * out of the text, and what is typed after that would be lost.
 */
function toTheTop(view: EditorView): boolean {
  const { doc, selection, tr } = view.state
  const scroller = view.dom.closest('.mdr-scroll')
  const start = Selection.findFrom(doc.resolve(0), 1, true)
  if (!scroller || !start) return false
  const above = view.coordsAtPos(selection.head).top - view.dom.getBoundingClientRect().top
  if (above > scroller.clientHeight) return false
  view.dispatch(tr.setSelection(start))
  scroller.scrollTop = 0
  return true
}

/**
 * Shift with an arrow key at the edge of a code block. The browser selects no part
 * of one from outside and stops there; this goes on to the text on the other side.
 * If there is none, or a table, it is left at that: of a selection that ends within
 * code, whatever replaces it makes code of the text beside it, or text of the code.
 */
function pastCode(view: EditorView, side: 'up' | 'down' | 'left' | 'right'): boolean {
  const { doc, selection, tr } = view.state
  const { $anchor, $head } = selection
  // the mouse can draw one into code
  if (!(selection instanceof TextSelection) || inCode($head) || cellAround($head)) return false
  const down = side === 'down' || side === 'right'
  const next = ($at: ResolvedPos) =>
    Selection.findFrom(doc.resolve(down ? $at.after() : $at.before()), down ? 1 : -1, true)?.$head
  let $next = next($head)
  if (!$next || !inCode($next)) return false
  while ($next && inCode($next)) $next = next($next)
  if (!$next || cellAround($next)) return false
  // for up and down it looks at that end of the selection, which need not be the head
  const caret = view.state.apply(tr.setSelection(TextSelection.create(doc, $head.pos)))
  if (!view.endOfTextblock(side, caret)) return false
  view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, $anchor.pos, $next.pos)).scrollIntoView())
  return true
}

/** Must come after the plugins for lists and tables, which know Shift+Tab. */
export const keyboardPlugin = new Plugin({
  view(view) {
    // PageUp takes the caret out of the text in the middle of it, too, when the keys
    // come faster than the page is drawn: for the browser there is no text above yet.
    const backIntoText = () => {
      if (view.hasFocus() && !view.dom.contains(getSelection()!.anchorNode)) view.focus()
    }
    document.addEventListener('selectionchange', backIntoText)
    return {
      // The keyboard goes where the caret goes. Milkdown sees to that for its own
      // keys in a code block, but not when undo or redo lead out of it.
      update(view, before) {
        const code = inCode(before.selection.$head) && document.activeElement?.closest('.cm-editor')
        if (!code || !view.editable || !view.dom.contains(code)) return
        const { $head } = view.state.selection
        if (!inCode($head) || !view.nodeDOM($head.before())?.contains(code)) focusCaret(view)
      },
      destroy: () => document.removeEventListener('selectionchange', backIntoText),
    }
  },
  props: {
    handleKeyDown(view, e) {
      if (e.ctrlKey || e.altKey || e.metaKey) return false
      const [, side] = /^Arrow(.*)/.exec(e.key) ?? []
      if (side && e.shiftKey) return pastCode(view, side.toLowerCase() as Parameters<typeof pastCode>[1])
      if (e.key === 'PageUp' && !e.shiftKey) return toTheTop(view)
      // Where nothing can be outdented it stays in the text, as Tab does. The
      // browser would go to the button in front, which closes the window.
      return e.key === 'Tab' && e.shiftKey
    },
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
