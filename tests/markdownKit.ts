// Milkdown's own schema, parser, serializer and plugins without a page, set up
// the way the editor does it. Edits and saves take a moment only, so many of
// them can be tried. What needs a real page is in fidelity.browser.test.tsx.
import { Editor, editorStateCtx, parserCtx, serializerCtx } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { history } from '@milkdown/kit/plugin/history'
import { trailing } from '@milkdown/kit/plugin/trailing'
import type { Node as PMNode } from 'prosemirror-model'
import { EditorState } from 'prosemirror-state'
import { itemsAfterUndo, prepareLoaded } from '../src/editor/loadedDoc'
import { docToMarkdown, setupMarkdown } from '../src/editor/markdown'

export async function markdownKit() {
  // Milkdown keeps its clock on window and gives up only when it wants a view
  const events = new EventTarget()
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    if (!(name in globalThis)) Object.assign(globalThis, { [name]: events[name].bind(events) })
  }
  if (!('document' in globalThis)) Object.assign(globalThis, { document: { body: null } })
  const editor = Editor.make().use(commonmark).use(gfm).use(trailing).use(history)
  await setupMarkdown(editor)
  await editor.create().catch(() => {})
  const { ctx } = editor
  const parse = ctx.get(parserCtx) as (markdown: string) => PMNode
  const serializer = ctx.get(serializerCtx)
  const plugins = [...ctx.get(editorStateCtx).plugins, itemsAfterUndo]
  return {
    open: (markdown: string) =>
      EditorState.create({ doc: prepareLoaded(parse(markdown.replace(/\r\n?/g, '\n'))), plugins }),
    toMarkdown: (state: EditorState) => docToMarkdown(state.doc, serializer),
  }
}
