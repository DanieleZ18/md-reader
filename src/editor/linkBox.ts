// The box in which the address of a link is typed. Milkdown's own handling loses
// the title, writes an empty address in place of one it does not allow, and
// leaves the text of the link selected, so that the next letter replaces it.

import { linkTooltipState } from '@milkdown/kit/component/link-tooltip'
import { getMarkRange } from '@milkdown/kit/prose'
import { linkSchema, sanitizeLinkHref } from '@milkdown/kit/preset/commonmark'
import { $prose } from '@milkdown/kit/utils'
import { Plugin, type Selection, TextSelection, type Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'

export const linkBox = (notice: (text: string) => void) =>
  $prose((ctx) => {
    /** the link, or what is to become one, while the box is open; it stays selected */
    let edited: Selection | null = null
    let opening = false

    /** the caret goes behind the link, and what is typed there is not part of it */
    const leave = (tr: Transaction, at: number) => {
      const marks = tr.doc.resolve(at).marks().filter((mark) => mark.type !== linkSchema.type(ctx))
      return tr.setSelection(TextSelection.create(tr.doc, at)).setStoredMarks(marks)
    }

    const confirm = (view: EditorView, address: string) => {
      const href = sanitizeLinkHref(address)
      if (!href) {
        notice('这个地址不能用作链接，没有改动。请填写网址，或相对路径，例如 docs/说明.md')
        return
      }
      const { tr, selection } = view.state
      const type = linkSchema.type(ctx)
      let { from, to } = selection
      if (selection.empty) {
        tr.insertText(href)
        to += href.length
      }
      // a link can consist of several pieces, a bold one for example
      const old = type.isInSet(selection.$from.nodeAfter?.marks ?? []) && getMarkRange(selection.$from, type)
      if (old) ({ from, to } = old)
      tr.removeMark(from, to, type).addMark(from, to, type.create({ ...(old && old.mark.attrs), href }))
      // a new selection closes the box
      view.dispatch(leave(tr, to))
    }

    return new Plugin({
      view(view) {
        const input = (target: EventTarget | null) =>
          (target as Element).closest('.milkdown-link-edit')?.querySelector('input')
        const onKey = (e: KeyboardEvent) => {
          const field = e.key === 'Enter' && !e.isComposing && input(e.target)
          if (!field) return
          e.preventDefault()
          e.stopPropagation()
          confirm(view, field.value)
        }
        // Milkdown's button acts as soon as it is pressed, with any button of the mouse
        const onPress = (e: PointerEvent) => {
          const field = (e.target as Element).closest('.confirm') && input(e.target)
          if (!field) return
          e.preventDefault()
          e.stopPropagation()
          if (e.button === 0) confirm(view, field.value)
        }
        const box = view.dom.parentElement!
        box.addEventListener('keydown', onKey, true)
        box.addEventListener('pointerdown', onPress, true)
        const stop = ctx.use(linkTooltipState.key).on(({ mode }) => {
          opening = mode === 'edit'
          if (opening || !edited) return
          const { state } = view
          const left = edited.eq(state.selection)
          edited = null
          if (left) view.dispatch(leave(state.tr, state.selection.to))
        })
        return {
          update() {
            if (opening) edited = view.state.selection
            opening = false
          },
          destroy() {
            stop()
            box.removeEventListener('keydown', onKey, true)
            box.removeEventListener('pointerdown', onPress, true)
          },
        }
      },
    })
  })
