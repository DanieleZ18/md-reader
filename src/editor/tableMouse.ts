// The mouse in a table. In the text of a cell it is the browser that follows it: it puts the
// caret between the letters, selects along the text and takes the page along when a drag goes
// past the edge of the window. This file is about what neither the browser nor ProseMirror nor
// Milkdown gets right by itself.

import { cellAround, CellSelection, inSameTable } from '@milkdown/kit/prose/tables'
import type { ResolvedPos } from 'prosemirror-model'
import { Plugin, Selection, TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'

interface Place {
  left: number
  top: number
}
const placeOf = (e: MouseEvent): Place => ({ left: e.clientX, top: e.clientY })

/** whether it is in the text of a cell; a picture there cannot be edited and is none */
export const inCellText = ({ target }: Event): boolean =>
  (target as HTMLElement).isContentEditable && (target as HTMLElement).closest('td, th') !== null

/** the place itself, or what is nearest to it in the element */
function nearest(el: Element, { left, top }: Place): Place {
  const box = el.getBoundingClientRect()
  return {
    left: Math.min(Math.max(left, box.left + 1), box.right - 1),
    top: Math.min(Math.max(top, box.top + 1), box.bottom - 1),
  }
}

/** the table at this height; if the place is not in it, there is empty space beside it */
function tableAt(view: EditorView, { top }: Place): HTMLTableElement | null {
  const { left, width } = view.dom.getBoundingClientRect()
  const block = document
    .elementsFromPoint(left + width / 2, top)
    .find((e) => e.matches('.milkdown-table-block') && view.dom.contains(e))
  return block?.querySelector<HTMLTableElement>('.table-wrapper > table') ?? null
}

/**
 * The cell of the table at a place, or beside the table the nearest one of the row. It goes by
 * the boxes of the cells: a theme may have borders and gaps between them, and what is below the
 * edge of the window is not found by its place.
 */
function cellNear(table: HTMLTableElement, { left, top }: Place): Element | undefined {
  const box = (e: Element) => e.getBoundingClientRect()
  if (top < box(table).top) return undefined
  const cells = [...([...table.rows].find((row) => top < box(row).bottom)?.cells ?? [])]
  return cells.find((cell) => left < box(cell).right) ?? cells.at(-1)
}

/**
 * The word under the pointer. The browser takes the space behind it as well, and none at all on the
 * second half of the last letter. ProseMirror, in a paragraph, takes the first of two words that
 * follow each other without a space. Where there is no word the choice is left to the browser.
 */
function wordAt(view: EditorView, $at: ResolvedPos, { left, top }: Place): Selection | undefined {
  const { parent, parentOffset } = $at
  // the place is between two letters, which can be two words in Chinese; the pointer is on one
  const edge = view.coordsAtPos($at.pos, -1)
  const letter = left < edge.left && top < edge.bottom ? parentOffset - 1 : parentOffset
  const text = parent.textBetween(0, parent.content.size, null, '\ufffc')
  let word: Selection | undefined
  for (const { segment, index, isWordLike } of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
    const end = index + segment.length
    if (!isWordLike || parentOffset < index || parentOffset > end) continue
    word = TextSelection.create($at.doc, $at.start() + index, $at.start() + end)
    if (index <= letter && letter < end) break
  }
  return word
}

export const tableMouse = new Plugin({
  view(view) {
    const { posAtCoords } = view
    /** the nearest place in the text of the nearest cell, where there is a table */
    const near = (at: Place) => {
      const table = tableAt(view, at)
      const text = table && cellNear(table, at)?.firstElementChild
      return posAtCoords.call(view, text ? nearest(text, at) : at)
    }

    // A press that is not in the text of a cell is ProseMirror's. Beside a table it would find the
    // place in front of the whole table or behind it, and whoever clicks there would be taken to
    // its first or last row. Only for a press: Milkdown asks for the place under the pointer all
    // the time, and would show the address of a link wherever a link is the nearest text.
    let followed = false
    view.posAtCoords = (at) => (followed ? near(at) : posAtCoords.call(view, at))

    // A drag from one cell to another selects whole cells: those where the button goes down and
    // comes up. The text that is selected does not tell: beside the letters of the last cell it
    // ends in front of them, which prosemirror-tables takes for the end of the first.
    let press: {
      at: Place
      table: HTMLTableElement
      cell: ResolvedPos
      /** what a click selects there, and what the second and the third one do */
      caret?: Selection
      text?: Selection
    } | null = null
    let later: ReturnType<typeof setTimeout> | undefined

    const select = (selection: Selection) =>
      view.dispatch(view.state.tr.setSelection(selection).setMeta('pointer', true))

    const cellAt = (table: HTMLTableElement, at: Place): ResolvedPos | null => {
      const cell = cellNear(table, at)
      return cell ? cellAround(view.state.doc.resolve(view.posAtDOM(cell, 0))) : null
    }

    const onDown = (e: MouseEvent) => {
      clearTimeout(later)
      press = null
      const [on, at, inText] = [e.target as Element, placeOf(e), inCellText(e)]
      followed = e.button === 0 && !inText && !on.closest('.handle')
      if (e.button !== 0 || !view.editable) return
      const table = tableAt(view, at)
      // in the text of a cell or in the space beside its row, not on a handle
      if (!table || !(inText || on.contains(table))) return
      const { selection } = view.state
      const cell = cellAt(table, at)
      const found = near(at)
      if (!cell || !found) return
      if (e.shiftKey) {
        // from where the selection begins
        const first = selection instanceof CellSelection ? selection.$anchorCell : cellAround(selection.$anchor)
        if (first) press = { at, table, cell: first }
        return
      }
      const caret = Selection.near(view.state.doc.resolve(found.pos))
      press = { at, table, cell, caret }
      const { $from } = caret
      if (inText && e.detail === 2) press.text = wordAt(view, $from, at)
      if (inText && e.detail > 2) press.text = TextSelection.create($from.doc, $from.start(), $from.end())
      // ProseMirror hears of a press in the text by what it changes on the page. That may be
      // nothing: one of the selected cells, that of $headCell, has the selection of the page
      // already. And after the keyboard was elsewhere, a caret at the very start is taken for a
      // slip of the browser.
      if (inText && (selection instanceof CellSelection || !view.hasFocus())) select(caret)
    }

    const onUp = (e: MouseEvent) => {
      const from = press
      press = null
      followed = false
      const { doc } = view.state
      if (from?.cell.doc !== doc) return
      const at = placeOf(e)
      const cell = cellAt(from.table, at)
      if (!cell || !inSameTable(from.cell, cell)) return
      // a hand is not quite steady, and a click may end just across the line
      const steady = Math.hypot(at.left - from.at.left, at.top - from.at.top) < 8
      const selection = (steady && (from.text ?? from.caret)) || new CellSelection(from.cell, cell)
      // within a cell all else is as the browser has done it
      if (cell.pos === from.cell.pos && selection !== from.text) return
      // Not at once: what the last move has selected on the page is told to ProseMirror only after
      // this event, and would take the place of this.
      later = setTimeout(() => {
        if (view.state.doc === doc) select(selection)
      })
    }

    // the hand may be steady, but what is under it goes by
    const onWheel = () => {
      if (press) press.caret = press.text = undefined
    }

    // the release is not reported when selected text was dragged
    const onMove = (e: PointerEvent) => {
      if (e.buttons !== 0) return
      press = null
      followed = false
    }

    view.dom.addEventListener('mousedown', onDown, true)
    document.addEventListener('pointermove', onMove, true)
    // behind ProseMirror, which listens on the document
    window.addEventListener('mouseup', onUp)
    window.addEventListener('wheel', onWheel, { passive: true })
    return {
      // the view stays and gets another plugin view with every document
      destroy() {
        clearTimeout(later)
        view.posAtCoords = posAtCoords
        view.dom.removeEventListener('mousedown', onDown, true)
        document.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('mouseup', onUp)
        window.removeEventListener('wheel', onWheel)
      },
    }
  },
})
