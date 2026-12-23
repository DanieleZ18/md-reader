import { isHistoryTransaction } from 'prosemirror-history'
import { Fragment, type Node as PMNode } from 'prosemirror-model'
import { Plugin } from 'prosemirror-state'

/**
 * Gives a freshly parsed document the shape the editor's plugins would give it
 * with the first change, so that opening or clicking is never an edit, and undo
 * leads back to an unmodified document.
 */
export function prepareLoaded(doc: PMNode): PMNode {
  let content = padTables(doc.content)
  // @milkdown/plugin-trailing: a place to type behind the last block
  const last = content.lastChild?.type.name
  if (last && last !== 'paragraph' && last !== 'heading') {
    content = content.addToEnd(doc.type.schema.nodes.paragraph.create())
  }
  return content === doc.content ? doc : doc.copy(content)
}

/**
 * Fills up short table rows at their end. prosemirror-tables would insert the
 * missing cells at the start of some rows, which moves their text to the wrong
 * column.
 */
function padTables(content: Fragment): Fragment {
  let changed = false
  const nodes: PMNode[] = []
  content.forEach((node) => {
    let next = node
    if (node.type.name === 'table') {
      next = padRows(node)
    } else if (!node.isTextblock && node.childCount > 0) {
      const inner = padTables(node.content)
      if (inner !== node.content) next = node.copy(inner)
    }
    if (next !== node) changed = true
    nodes.push(next)
  })
  return changed ? Fragment.from(nodes) : content
}

function padRows(table: PMNode): PMNode {
  let width = 0
  let even = true
  table.forEach((row, _offset, i) => {
    if (i > 0 && row.childCount !== width) even = false
    width = Math.max(width, row.childCount)
  })
  if (even) return table

  const { table_header: header, table_cell: cell } = table.type.schema.nodes
  // a column is aligned the way its header is; the two must agree
  const head = table.firstChild!
  const align = (column: number) => {
    if (column < head.childCount) return head.child(column).attrs.alignment as string | null
    for (let i = 1; i < table.childCount; i++) {
      if (column < table.child(i).childCount) return table.child(i).child(column).attrs.alignment as string | null
    }
    return null
  }
  const rows: PMNode[] = []
  table.forEach((row, _offset, i) => {
    let cells = row.content
    for (let column = row.childCount; column < width; column++) {
      cells = cells.addToEnd((i === 0 ? header : cell).createAndFill({ alignment: align(column) })!)
    }
    rows.push(cells === row.content ? row : row.copy(cells))
  })
  return table.copy(Fragment.from(rows))
}

/**
 * Gives list items the number or bullet of their list again after undo and
 * redo. Milkdown does so for every other change. Without it the numbers on
 * screen stay wrong, a list may even change its kind with the next key, and
 * the document never counts as unmodified again.
 */
export const itemsAfterUndo = new Plugin({
  appendTransaction(transactions, _before, state) {
    if (!transactions.some((tr) => tr.docChanged && isHistoryTransaction(tr))) return null
    const tr = state.tr
    state.doc.descendants((node, pos, parent, index) => {
      if (node.type.name !== 'list_item' || !parent) return !node.isTextblock
      const ordered = parent.type.name === 'ordered_list'
      const label = ordered ? `${(parent.attrs.order as number) + index}.` : '•'
      const listType = ordered ? 'ordered' : 'bullet'
      if (node.attrs.label !== label || node.attrs.listType !== listType) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, label, listType })
      }
      return true
    })
    return tr.docChanged ? tr.setMeta('addToHistory', false) : null
  },
})
