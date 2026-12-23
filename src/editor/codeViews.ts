import type { EditorView } from '@codemirror/view'

/**
 * The CodeMirror instance behind each code block on the page, by its
 * `.cm-editor` element. In a file of its own so that the find bar can use it
 * without loading CodeMirror at startup.
 */
export const codeViews = new WeakMap<Element, EditorView>()
