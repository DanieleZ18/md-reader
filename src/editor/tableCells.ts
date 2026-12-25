// Tables: a cell holds one line of text, and no value may leave its column.

import type { Ctx } from '@milkdown/kit/ctx'
import { addRowWithAlignment } from '@milkdown/kit/preset/gfm'
import {
  cellAround,
  CellSelection,
  goToNextCell,
  inSameTable,
  isInTable,
  selectedRect,
  TableMap,
} from '@milkdown/kit/prose/tables'
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model'
import { type EditorState, Plugin, Selection, TextSelection, type Transaction } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'

/** A text selection that reaches from one cell into another. Deleting it would join the two. */
function wholeCells(selection: Selection): CellSelection | null {
  if (!(selection instanceof TextSelection) || selection.empty) return null
  const from = cellAround(selection.$anchor)
  const to = cellAround(selection.$head)
  if (!from || !to || from.pos === to.pos || !inSameTable(from, to)) return null
  return new CellSelection(from, to)
}

export const tableSelection = new Plugin({
  props: {
    handleDOMEvents: {
      // ProseMirror takes a press on the handle of a row or a column for one at the
      // start of the table and puts the caret there. The table is drawn anew for
      // that, and the click that follows meets nothing any more.
      mousedown(view, e) {
        if (e.button !== 0 || !(e.target as Element).closest('.cell-handle')) return false
        // the rest as ProseMirror does it; the browser must not begin to drag either
        e.preventDefault()
        if (!view.hasFocus()) view.focus()
        return true
      },
    },
  },
  view(view) {
    // Milkdown keeps the first press of the mouse from prosemirror-tables, so
    // the browser selects text. It is replaced only when the button is up: a new
    // selection in between would end the drag.
    const settle = () =>
      setTimeout(() => {
        const cells = !view.isDestroyed && view.editable && wholeCells(view.state.selection)
        if (cells) view.dispatch(view.state.tr.setSelection(cells))
      })
    document.addEventListener('mouseup', settle)
    document.addEventListener('keyup', settle)
    // The menu of a row or column deletes when it is pressed. The click that
    // follows would select what has moved into its place.
    const onClick = (e: MouseEvent) => {
      const inMenu = (e.target as Element).closest('.button-group')
      if (inMenu && !(view.state.selection instanceof CellSelection)) e.stopPropagation()
    }
    view.dom.addEventListener('click', onClick, true)
    return {
      destroy() {
        view.dom.removeEventListener('click', onClick, true)
        document.removeEventListener('mouseup', settle)
        document.removeEventListener('keyup', settle)
      },
    }
  },
  // A row or column that is deleted leaves its neighbour selected, and the next
  // letter would replace all of it.
  appendTransaction(transactions, before, state) {
    const [old, now] = [before.selection, state.selection]
    if (!transactions.some((tr) => tr.docChanged)) return null
    if (!(old instanceof CellSelection && now instanceof CellSelection)) return null
    const size = (cells: CellSelection) => TableMap.get(cells.$anchorCell.node(-1)).map.length
    if (size(now) >= size(old)) return null
    const at = Math.min(now.$anchorCell.pos, now.$headCell.pos)
    return state.tr.setSelection(Selection.near(state.doc.resolve(at + 1)))
  },
})

/** Tab in the last cell */
export function addRowAtEnd(ctx: Ctx, { state, dispatch }: EditorView): boolean {
  if (!isInTable(state) || goToNextCell(1)(state)) return false
  const rect = selectedRect(state)
  const tr = addRowWithAlignment(ctx, state.tr, rect, rect.map.height)
  const row = rect.tableStart + rect.table.content.size
  dispatch(tr.setSelection(Selection.near(tr.doc.resolve(row + 1))).scrollIntoView())
  return true
}

/** everything in `content` as the one line a cell can hold */
function oneLine(content: Fragment): Fragment {
  const line: PMNode[] = []
  const add = (node: PMNode) => {
    const { schema } = node.type
    if (node.isText) {
      line.push(schema.text(node.text!.replace(/\s*\n\s*/g, ' '), node.marks))
    } else if (node.type.name === 'hardbreak') {
      line.push(schema.text(' '))
    } else if (node.isInline) {
      line.push(node)
    } else {
      if (node.isTextblock && node.content.size > 0 && line.length > 0) line.push(schema.text(' '))
      node.forEach(add)
    }
  }
  content.forEach(add)
  return Fragment.from(line)
}

/** the cells of a pasted table; anything else is the value of one cell */
function cellValues(content: Fragment): Fragment[][] {
  const blocks: PMNode[] = []
  content.forEach((node) => {
    if (!node.isTextblock || node.content.size > 0) blocks.push(node)
  })
  if (blocks.length !== 1 || blocks[0].type.name !== 'table') return [[oneLine(content)]]
  const rows: Fragment[][] = []
  blocks[0].forEach((row) => {
    const values: Fragment[] = []
    row.forEach((cell) => values.push(oneLine(cell.content)))
    rows.push(values)
  })
  // Milkdown puts an empty header above a single row
  if (rows.length === 2 && rows[0].every((value) => value.size === 0)) rows.shift()
  const width = Math.max(1, ...rows.map((row) => row.length))
  return rows.map((row) => Array.from({ length: width }, (_, i) => row[i] ?? Fragment.empty))
}

/**
 * Pastes into a table, if the selection is in one. Cells go into cells, from
 * the selected one on, and the table grows where there are not enough.
 */
export function pasteIntoTable(state: EditorState, slice: Slice): Transaction | null {
  const selection = wholeCells(state.selection) ?? state.selection
  const $cell = cellAround(selection.$from)
  if (!$cell) return null
  const values = cellValues(slice.content)
  const cells = selection instanceof CellSelection ? selection : null
  if (!cells && values.length === 1 && values[0].length === 1) {
    return state.tr.replaceSelection(new Slice(values[0][0], 0, 0))
  }

  const table = $cell.node(-1)
  const start = $cell.start(-1)
  const map = TableMap.get(table)
  const target = cells
    ? map.rectBetween(cells.$anchorCell.pos - start, cells.$headCell.pos - start)
    : map.findCell($cell.pos - start)
  const { left, top } = target
  // fewer values than selected cells are repeated
  const right = Math.max(target.right, left + values[0].length)
  const bottom = Math.max(target.bottom, top + values.length)

  const { table_header: header, table_cell: cell, table_row: tableRow, paragraph } = state.schema.nodes
  const rows: PMNode[] = []
  for (let r = 0; r < Math.max(map.height, bottom); r++) {
    const row = table.maybeChild(r)
    const now: PMNode[] = []
    for (let c = 0; c < Math.max(map.width, right); c++) {
      const old = row?.maybeChild(c)
      const inside = r >= top && r < bottom && c >= left && c < right
      if (old && !inside) {
        now.push(old)
        continue
      }
      const value = inside ? values[(r - top) % values.length][(c - left) % values[0].length] : null
      const attrs = old?.attrs ?? table.firstChild!.maybeChild(c)?.attrs
      now.push((r === 0 ? header : cell).create(attrs, paragraph.create(null, value)))
    }
    rows.push(row ? row.copy(Fragment.from(now)) : tableRow.create(null, now))
  }
  const next = table.copy(Fragment.from(rows))
  const tr = state.tr.replaceWith(start - 1, start - 1 + table.nodeSize, next)
  const last = TableMap.get(next).positionAt(bottom - 1, right - 1, next)
  return tr.setSelection(Selection.near(tr.doc.resolve(start + last + next.nodeAt(last)!.nodeSize - 1), -1))
}
