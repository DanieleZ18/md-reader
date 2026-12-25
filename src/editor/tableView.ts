// Milkdown's table on the page: it stays there, and a click in it is a click in the text.

import type { Editor } from '@milkdown/kit/core'
import { tableBlockView, TableNodeView } from '@milkdown/kit/component/table-block'
import { tableSchema } from '@milkdown/kit/preset/gfm'
import { $view } from '@milkdown/kit/utils'
import type { Node as PMNode } from 'prosemirror-model'
import { inCellText } from './tableMouse'

/** whether what was last in a table or in a row has been deleted */
const lastGone = (old: PMNode, now: PMNode) => now.childCount < old.childCount && now.lastChild !== old.lastChild

/** takes a handle or a line out of the way, until the pointer comes to a cell again */
function putAway(handle: HTMLElement) {
  handle.dataset.show = 'false'
  // with the pointer still on it, it would be seen even so
  handle.style.setProperty(/^(x|row)/.test(handle.dataset.role!) ? 'top' : 'left', '-999px')
}

/**
 * Closes the menu of a handle. Without it the table is drawn only while it is in sight, see
 * base.css, and the browser finds out whether it is with the next frame. Until then there would be
 * no text in it, and a letter that is typed would get into the text below.
 */
function close(menu: HTMLElement) {
  if (menu.dataset.show !== 'true') return
  menu.dataset.show = 'false'
  menu.dataset.closing = 'true'
  requestAnimationFrame(() => delete menu.dataset.closing)
}

class TableView extends TableNodeView {
  private readonly colHandle: HTMLElement
  private readonly rowHandle: HTMLElement
  /** of these two */
  private readonly menus: HTMLElement[]
  /** with the + for a row and a column */
  private readonly lines: HTMLElement[]

  constructor(...args: ConstructorParameters<typeof TableNodeView>) {
    super(...args)
    const { dom, view } = this
    const all = (selector: string) => [...dom.querySelectorAll<HTMLElement>(selector)]
    ;[this.colHandle, this.rowHandle] = all('.cell-handle')
    this.menus = all('.button-group')
    this.lines = all('.line-handle')
    // When the last letter of a cell is deleted, the browser clears away a div around it that
    // has no attribute at all. This one is where Milkdown listens to the pointer.
    dom.firstElementChild!.toggleAttribute('data-keep', true)
    const onHandle = (e: MouseEvent) => (e.target as Element).closest('.handle') !== null
    // A press on a handle or on a + is none in the text. ProseMirror would put the caret at the
    // start of the table and go there, and the browser would begin to drag the handle or give the
    // keyboard to the button.
    dom.addEventListener('mousedown', (e) => {
      if (onHandle(e)) e.preventDefault()
    })
    // The keyboard goes to the cells that are selected now. Not before: a code block that still
    // has the caret would take it back.
    dom.addEventListener('click', (e) => {
      if (onHandle(e) && !view.hasFocus()) view.focus()
    })
  }

  /**
   * Whether ProseMirror leaves this one alone. A press in the text of a cell is the browser's,
   * see tableMouse.ts. Milkdown would select the whole cell, and the next letter would take its
   * place. A picture is selected by ProseMirror, as it is elsewhere.
   */
  stopEvent(e: Event): boolean {
    const inCell = e.type === 'mousedown' && (e.target as Element).closest('td, th')
    return inCell ? inCellText(e) : super.stopEvent(e)
  }

  update(node: PMNode): boolean {
    const old = this.node
    if (node.type !== old.type) return false
    // It says no if only other cells are selected, and has the whole table built anew. The new
    // one has no height yet when the page is laid out, and whoever was in the middle of a long
    // table is at the top of the page.
    super.update(node)
    // What was shown beside the cells was for the table as it was. The menu of a handle that is
    // being pressed is opened after this.
    this.menus.forEach(close)
    this.lines.forEach(putAway)
    // The handle of a deleted row or column is that of the next one now, if there is one.
    if (lastGone(old, node)) putAway(this.rowHandle)
    if (lastGone(old.firstChild!, node.firstChild!)) putAway(this.colHandle)
    return true
  }
}

const tableView = $view(
  tableSchema.node,
  (ctx) => (node, view, getPos) => new TableView(ctx, node, view, getPos),
)

/** To be called before the editor is created. */
export async function setupTables(editor: Editor): Promise<void> {
  await editor.remove(tableBlockView)
  editor.use(tableView)
}
