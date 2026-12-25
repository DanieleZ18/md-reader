import { Crepe } from '@milkdown/crepe'
import {
  editorViewCtx,
  nodeViewCtx,
  parserCtx,
  remarkCtx,
  schemaCtx,
  serializerCtx,
} from '@milkdown/kit/core'
import { ParserState, SerializerState } from '@milkdown/kit/transformer'
import { EditorState, Plugin, Selection } from 'prosemirror-state'
import type { EditorView, NodeView } from 'prosemirror-view'
import type { Node as PMNode } from 'prosemirror-model'
import { redo, undo } from 'prosemirror-history'
import { listener } from '@milkdown/kit/plugin/listener'
import { uploadPlugin } from '@milkdown/kit/plugin/upload'
import { syncHeadingIdPlugin } from '@milkdown/kit/preset/commonmark'
import { headPrefix } from '../lib/headPrefix'
import { iconSvg } from '../lib/icons'
// Not style.css, which brings them all. Those of the picture block have a rule
// with :not(:has(input:focus)), for which the browser works out the styles of the
// whole document again whenever the keyboard goes in or out; those for formulas
// bring a megabyte of fonts.
import '@milkdown/crepe/theme/common/prosemirror.css'
import '@milkdown/crepe/theme/common/reset.css'
import '@milkdown/crepe/theme/common/block-edit.css'
import '@milkdown/crepe/theme/common/code-mirror.css'
import '@milkdown/crepe/theme/common/cursor.css'
import '@milkdown/crepe/theme/common/link-tooltip.css'
import '@milkdown/crepe/theme/common/list-item.css'
import '@milkdown/crepe/theme/common/toolbar.css'
import '@milkdown/crepe/theme/common/table.css'
import { cursorLineDown, cursorLineUp } from '@codemirror/commands'
import { syntaxHighlighting } from '@codemirror/language'
import { EditorState as CodeMirrorState, Prec, Transaction } from '@codemirror/state'
import { EditorView as CodeMirrorView, keymap, ViewPlugin } from '@codemirror/view'
import { classHighlighter } from '@lezer/highlight'
import { codeViews } from './codeViews'
import { FADE } from './fade'
import { closeFloating, focusCaret, keyboardIsFree, keyboardPlugin } from './keyboard'
import { itemsAfterUndo, prepareLoaded } from './loadedDoc'
import { docToMarkdown, setupMarkdown } from './markdown'
import { followCaret, followTop, isAtStart, startOf, topBlock, type Top } from './place'
import { setupTables } from './tableView'
import { setupTyping } from './typing'
import './editor.css'

export const STAGED_THRESHOLD = 16_000
export const STAGED_HEAD = 6_000
export const MAX_SLOTS = 4

// Milkdown exits the block on the first/last logical line. Move within that
// line first if another wrapped row is still visible in the given direction.
function moveWithinWrap(view: CodeMirrorView, down: boolean) {
  const { selection, doc } = view.state
  const cursor = selection.main
  if (!cursor.empty || selection.ranges.length > 1) return false
  const edge = down ? doc.length : 0
  const line = doc.lineAt(cursor.head)
  if ((down ? line.to : line.from) !== edge) return false
  if (view.moveToLineBoundary(cursor, down, true).head === edge) return false
  return down ? cursorLineDown(view) : cursorLineUp(view)
}

const wrappedArrows = Prec.high(keymap.of([
  { key: 'ArrowUp', run: (view) => moveWithinWrap(view, false) },
  { key: 'ArrowDown', run: (view) => moveWithinWrap(view, true) },
]))

// Crepe loads CodeMirror's complete set-up. Its panels (search, go to line,
// problems) are in English and the app has a find bar of its own.
const noPanels = Prec.highest(keymap.of(
  ['Mod-f', 'F3', 'Mod-g', 'Mod-Alt-g', 'Mod-Shift-m'].map((key) => ({
    key,
    run: () => true,
    shift: () => true,
  })),
))

/**
 * CodeMirror has a rule for fields within code, ".cm-content :focus ::selection".
 * Because of its end the browser works out the styles of everything inside
 * whatever gets the keyboard or gives it up: of the whole document, each time
 * something opens above it. No code here has fields. The rules are written into
 * the page only after the plugins of the first block are there.
 */
function dropFocusRule(view: CodeMirrorView) {
  const modules = view.state.facet(CodeMirrorView.styleModule) as unknown as { rules?: string[] }[]
  for (const { rules } of modules) {
    const at = rules?.findIndex((rule) => rule.includes(':focus ::selection')) ?? -1
    if (at >= 0) rules!.splice(at, 1)
  }
}

// The text of a code block belongs to the document, so the document alone
// keeps the history and decides whether the block may be edited.
const codeBlockExtensions = (docView: () => EditorView | undefined, pressed: () => boolean) => [
  CodeMirrorView.lineWrapping,
  // for the caret, see fade.ts; not for the mouse, which would scroll as soon as
  // it selects in one of the lines there
  CodeMirrorView.scrollMargins.of(() => (pressed() ? null : { top: FADE, bottom: FADE })),
  wrappedArrows,
  noPanels,
  // CodeMirror's own history stays empty. It would also record the text of a
  // reload or of the next document in this slot, and undo would bring the old
  // text back as soon as the document has nothing left to undo.
  CodeMirrorState.transactionExtender.of(() => ({
    annotations: Transaction.addToHistory.of(false),
  })),
  // undo from the context menu
  Prec.highest(CodeMirrorView.domEventHandlers({
    beforeinput(e) {
      const command = e.inputType === 'historyUndo' ? undo : e.inputType === 'historyRedo' ? redo : null
      if (!command) return false
      const view = docView()
      if (view?.editable) command(view.state, view.dispatch)
      return true
    },
  })),
  // these go straight to the document, whether it is locked or not
  Prec.highest(keymap.of(
    ['Mod-z', 'Shift-Mod-z', 'Mod-y', 'Mod-Enter', 'Backspace'].map((key) => ({
      key,
      run: () => !docView()?.editable,
    })),
  )),
  // Milkdown sets readOnly once, when it builds the block, so a block built
  // while the document was loading would stay locked. Its change filter asks
  // the document every time and is what blocks edits.
  Prec.highest(CodeMirrorState.readOnly.of(false)),
  ViewPlugin.define((view) => {
    codeViews.set(view.dom, view)
    dropFocusRule(view)
    return {}
  }),
]

// The insert menu filters by label: the Latin hint is what /h1 or /table finds.
const insertMenu = {
  textGroup: {
    label: '文本',
    text: { label: '正文 (text)', icon: iconSvg('text') },
    h1: { label: '标题 1 (h1)', icon: iconSvg('h1') },
    h2: { label: '标题 2 (h2)', icon: iconSvg('h2') },
    h3: { label: '标题 3 (h3)', icon: iconSvg('h3') },
    h4: { label: '标题 4 (h4)', icon: iconSvg('h4') },
    h5: { label: '标题 5 (h5)', icon: iconSvg('h5') },
    h6: { label: '标题 6 (h6)', icon: iconSvg('h6') },
    quote: { label: '引用 (quote)', icon: iconSvg('quote') },
    divider: { label: '分隔线 (hr)', icon: iconSvg('divider') },
  },
  listGroup: {
    label: '列表',
    bulletList: { label: '无序列表 (ul)', icon: iconSvg('bullets') },
    orderedList: { label: '有序列表 (ol)', icon: iconSvg('numbers') },
    taskList: { label: '任务列表 (todo)', icon: iconSvg('tasks') },
  },
  advancedGroup: {
    label: '插入',
    codeBlock: { label: '代码块 (code)', icon: iconSvg('codeBlock') },
    table: { label: '表格 (table)', icon: iconSvg('table') },
  },
}

export interface EditorHandle {
  open(id: string, markdown: string, opts?: { staged?: boolean }): void
  holdFullLoads(): () => void
  ready(id: string): Promise<void>
  switchTo(id: string): void
  close(id: string): void
  getMarkdown(): string
  getLoadedMarkdown(id: string): string
  isModified(id: string): boolean
  capture(id: string): { markdown: string; token: object }
  markSaved(id: string, token: object): void
  view(): EditorView
  onChange(cb: (id: string) => void): () => void
  setReadonly(readonly: boolean): void
  headings(): { level: number; text: string; pos: number }[]
  scrollToPos(pos: number): void
  /** the text has just been laid out anew: puts what was at the top back there */
  keepPlace(): void
  /** display-URL resolver for images: (docId, src) → src actually rendered */
  setResolver(fn: (docId: string | null, url: string) => string): void
  /** Ctrl+click on a link: (docId, href) — the caller decides what to open */
  setLinkHandler(fn: (docId: string | null, href: string) => void): void
  /** receives short messages for the user, e.g. why a paste was refused */
  setNoticeHandler(fn: (text: string) => void): void
  destroy(): void
}

interface PendingLoad {
  fullMarkdown: string
  promise: Promise<void>
  resolve: () => void
  reject: (reason: unknown) => void
}

interface Slot {
  crepe: Crepe
  view: EditorView
  root: HTMLElement
  parser: (markdown: string) => PMNode | undefined
  serializer: (doc: PMNode) => string
  notifyPlugin: Plugin
  readonlyPlugin: Plugin
  /** one function per image on the page: resolves its address again */
  images: Set<() => void>
  mountedId: string | null
  lastShown: number
}

interface DocEntry {
  state: EditorState
  loadedDoc: PMNode | null
  loading: boolean
  pending?: PendingLoad
  home: Slot
  readonly: boolean
  /** the text at the top of the view, as last seen */
  top: Top
  /**
   * The same in an earlier version, while the text lacks that block: a program
   * may empty the file first and fill it a moment later.
   */
  lostTop?: Top
  /** the caret from before a reload, until the document can be edited again */
  caret?: Selection
  /** the document had the keyboard then, and gets it back with the caret */
  keyboard: boolean
}

export async function createEditor(
  root: HTMLElement,
  options: { codeMirror?: boolean } = {},
): Promise<EditorHandle> {
  const docs = new Map<string, DocEntry>()
  const changeCbs = new Set<(id: string) => void>()
  const slots: Slot[] = []
  let currentId: string | null = null
  let cur: Slot
  let suppressNotify = false
  let shownSeq = 0
  let destroyed = false
  let spareBuilding = false
  let everOpened = false
  let urlResolver: (docId: string | null, url: string) => string = (_id, url) => url
  let linkHandler: ((docId: string | null, href: string) => void) | null = null
  let noticeHandler: ((text: string) => void) | null = null
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  let copied: Element | null = null
  /** a button of the mouse is down */
  let pressed = false

  const showCopied = () => {
    const button = document.activeElement
    if (!button?.matches('.copy-button') || !root.contains(button)) return
    clearTimeout(copiedTimer)
    copied?.removeAttribute('data-copied')
    copied = button
    button.setAttribute('data-copied', '已复制')
    copiedTimer = setTimeout(() => {
      button.removeAttribute('data-copied')
      copied = null
    }, 1500)
  }

  const makeSlot = async (): Promise<Slot> => {
    const slotRoot = document.createElement('div')
    slotRoot.className = 'mdr-editor-slot'
    root.appendChild(slotRoot)
    // proxyDomURL runs lazily at render time, so the ref is filled in below
    const slotRef: { cur: Slot | null } = { cur: null }
    const images = new Set<() => void>()
    const crepe = new Crepe({
      root: slotRoot,
      features: {
        [Crepe.Feature.Toolbar]: true,
        [Crepe.Feature.BlockEdit]: true,
        [Crepe.Feature.Table]: true,
        [Crepe.Feature.ListItem]: true,
        [Crepe.Feature.CodeMirror]: options.codeMirror ?? true,
        [Crepe.Feature.LinkTooltip]: true,
        [Crepe.Feature.ImageBlock]: false,
        [Crepe.Feature.Latex]: false,
        [Crepe.Feature.Placeholder]: false,
      },
      featureConfigs: {
        [Crepe.Feature.BlockEdit]: {
          // free for the handle of a table's row, see base.css
          blockHandle: { getOffset: () => 8 },
          handleAddIcon: iconSvg('plus'),
          handleDragIcon: iconSvg('grip'),
          ...insertMenu,
        },
        [Crepe.Feature.Toolbar]: {
          boldLabel: '加粗',
          boldIcon: iconSvg('bold'),
          italicLabel: '斜体',
          italicIcon: iconSvg('italic'),
          strikethroughLabel: '删除线',
          strikethroughIcon: iconSvg('strike'),
          codeLabel: '行内代码',
          codeIcon: iconSvg('code'),
          linkLabel: '链接',
          linkIcon: iconSvg('link'),
        },
        [Crepe.Feature.LinkTooltip]: {
          inputPlaceholder: '粘贴或输入链接地址',
          linkIcon: iconSvg('link'),
          editButton: iconSvg('edit'),
          removeButton: iconSvg('trash'),
          confirmButton: iconSvg('check'),
        },
        [Crepe.Feature.Table]: {
          addRowIcon: iconSvg('plus'),
          addColIcon: iconSvg('plus'),
          deleteRowIcon: iconSvg('trash'),
          deleteColIcon: iconSvg('trash'),
          alignLeftIcon: iconSvg('alignLeft'),
          alignCenterIcon: iconSvg('alignCenter'),
          alignRightIcon: iconSvg('alignRight'),
        },
        [Crepe.Feature.CodeMirror]: {
          theme: [syntaxHighlighting(classHighlighter)],
          extensions: codeBlockExtensions(
            () => slotRef.cur?.view,
            () => pressed,
          ),
          copyText: '复制',
          copyIcon: iconSvg('copy'),
          expandIcon: iconSvg('down'),
          searchIcon: iconSvg('search'),
          clearSearchIcon: iconSvg('close'),
          onCopy: showCopied,
          searchPlaceholder: '搜索语言',
          noResultText: '没有匹配的语言',
        },
      },
    })
    crepe.editor.config((ctx) => {
      // commonmark `image` node (Crepe's ImageBlock feature is off): render as
      // a plain img whose src goes through the injected resolver (asset://
      // for local files, an inline placeholder for remote URLs). Node attrs
      // stay untouched, so alt/title round-trip byte-for-byte. nodeViewCtx is
      // additive — editorViewOptionsCtx.nodeViews would replace every other
      // nodeView Crepe registered.
      const imageView = (node: PMNode): NodeView => {
        const img = document.createElement('img')
        let shown = node
        const resolve = () => {
          const src = urlResolver(slotRef.cur?.mountedId ?? null, String(shown.attrs.src ?? ''))
          if (img.getAttribute('src') !== src) img.src = src
        }
        const apply = (n: PMNode) => {
          shown = n
          resolve()
          img.alt = String(n.attrs.alt ?? '')
          const t = n.attrs.title
          if (typeof t === 'string' && t) img.title = t
          else img.removeAttribute('title')
        }
        apply(node)
        images.add(resolve)
        return {
          dom: img,
          update(n: PMNode) {
            if (n.type !== node.type) return false
            apply(n)
            return true
          },
          ignoreMutation: () => true,
          destroy: () => void images.delete(resolve),
        }
      }
      ctx.update(nodeViewCtx, (views) => [
        ...views,
        ['image', imageView] as [string, typeof imageView],
      ])
    })
    // It would write a pasted picture into the text as a blob: address, which is
    // gone with the page. refuseFiles below answers such a paste instead.
    await crepe.editor.remove(uploadPlugin)
    // Nobody listens. It writes out the whole text whenever one is opened, which
    // takes half a second for a long one.
    await crepe.editor.remove(listener)
    // Nothing uses the ids it gives to headings. It goes through the whole
    // document with every key, and on opening it changes one heading at a time,
    // which takes seconds for a large file.
    await crepe.editor.remove(syncHeadingIdPlugin)
    await setupMarkdown(crepe.editor)
    await setupTables(crepe.editor)
    await setupTyping(crepe.editor, (text) => noticeHandler?.(text))
    await crepe.create()
    const ctx = crepe.editor.ctx
    // Milkdown goes through all texts with one and the same state. What is left in
    // it when a text cannot be taken would get into every one that comes after.
    const [schema, remark] = [ctx.get(schemaCtx), ctx.get(remarkCtx)]
    ctx.set(parserCtx, (text) => ParserState.create(schema, remark)(text))
    ctx.set(serializerCtx, (doc) => SerializerState.create(schema, remark)(doc))
    const serializer = ctx.get(serializerCtx)
    const slot: Slot = {
      crepe,
      view: ctx.get(editorViewCtx),
      parser: ctx.get(parserCtx),
      serializer: (doc) => docToMarkdown(doc, serializer),
      root: slotRoot,
      images,
      mountedId: null,
      lastShown: 0,
      notifyPlugin: undefined as unknown as Plugin,
      readonlyPlugin: undefined as unknown as Plugin,
    }
    slot.notifyPlugin = new Plugin({
      view: () => ({
        update(v: EditorView, prev: EditorState) {
          if (suppressNotify || slot.mountedId === null) return
          if (!prev.doc.eq(v.state.doc)) {
            changeCbs.forEach((cb) => cb(slot.mountedId!))
          }
        },
      }),
    })
    slot.readonlyPlugin = new Plugin({
      props: {
        editable: () => false,
      },
    })
    slotRef.cur = slot
    return slot
  }

  cur = await makeSlot()
  slots.push(cur)

  // A link click must never navigate the webview: while a document is not
  // editable (staged head, baseline pending) the browser would follow the
  // href and replace the whole app. Every click is cancelled; the caret is
  // placed on mousedown, so editing is unaffected. Ctrl+click opens links via
  // the injected handler; holding Ctrl turns link hover into a pointer.
  // Capture phase wins over ProseMirror's own click handling.
  const onLinkClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement | null)?.closest?.('a[href]')
    const href = a?.getAttribute('href')
    if (!a || !href) return
    e.preventDefault()
    if (!e.ctrlKey && !e.metaKey) return
    e.stopPropagation()
    linkHandler?.(cur.mountedId, href)
  }
  const syncCtrl = (e: KeyboardEvent) => {
    root.classList.toggle('mdr-ctrl', e.ctrlKey || e.metaKey)
  }
  const clearCtrl = () => root.classList.remove('mdr-ctrl')
  root.addEventListener('click', onLinkClick, true)
  window.addEventListener('keydown', syncCtrl)
  window.addEventListener('keyup', syncCtrl)
  window.addEventListener('blur', clearCtrl)

  // A bare file on the clipboard, a screenshot for example, has no place in the
  // document. Beside text, as office programs copy it, the text is pasted.
  const refuseFiles = (e: ClipboardEvent) => {
    const data = e.clipboardData
    if (!data?.files.length || data.getData('text/plain') || data.getData('text/html')) return
    e.preventDefault()
    e.stopPropagation()
    noticeHandler?.('暂不支持粘贴图片和文件')
  }
  root.addEventListener('paste', refuseFiles, true)

  const parse = (slot: Slot, markdown: string): PMNode => {
    const doc = slot.parser(markdown)
    if (!doc) throw new Error('failed to parse markdown')
    return prepareLoaded(doc)
  }

  const makeState = (
    slot: Slot,
    doc: PMNode,
    o: { selection?: Selection | null; extra?: Plugin[] } = {},
  ): EditorState => {
    const { extra = [] } = o
    const base = slot.view.state.plugins.filter((p) => p !== slot.readonlyPlugin)
    const plugins = base.includes(slot.notifyPlugin)
      ? base.concat(extra)
      : [...base, slot.notifyPlugin, itemsAfterUndo, keyboardPlugin, ...extra]
    return EditorState.create({ doc, selection: o.selection ?? undefined, plugins })
  }

  const commit = (slot: Slot, state: EditorState) => {
    suppressNotify = true
    try {
      slot.view.updateState(state)
    } finally {
      suppressNotify = false
    }
  }

  const scrollAncestor = (): HTMLElement => {
    let el = cur.view.dom.parentElement
    while (el) {
      const oy = getComputedStyle(el).overflowY
      if (oy === 'auto' || oy === 'scroll') return el
      el = el.parentElement
    }
    return (document.scrollingElement as HTMLElement) ?? document.documentElement
  }

  const current = () => (currentId === null ? undefined : docs.get(currentId))

  // The text at the top is noted with every scroll: once a source-mode document
  // is on screen the host is hidden, which the editor is not told, and nothing
  // can be measured any more.
  let settling = 0
  let hostVisible = root.checkVisibility()
  const noteTop = () => {
    const d = current()
    if (!d || settling !== 0 || !hostVisible || !root.checkVisibility()) return
    const scroller = scrollAncestor()
    d.top =
      scroller.scrollTop < 1
        ? startOf(cur.view.state.doc)
        : topBlock(cur.view, scroller.getBoundingClientRect().top)
  }
  const onScroll = (e: Event) => {
    if ((e.target as Node).contains(root)) noteTop()
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  // blocks that are drawn for the first time move the text without a scroll
  const heightObserver = new ResizeObserver(noteTop)
  for (const s of slots) heightObserver.observe(s.view.dom)

  /** puts the noted text back where it stood; false if it had moved */
  const putBack = (top: Top): boolean => {
    const scroller = scrollAncestor()
    const was = scroller.scrollTop
    if (top.pos < 0) {
      scroller.scrollTop = 0
    } else {
      const el = cur.view.nodeDOM(top.pos)
      if (!(el instanceof Element)) return true
      const box = el.getBoundingClientRect()
      // a block that was rewritten may be too short now to reach into the view
      const y = Math.max(top.y, 1 - box.height)
      scroller.scrollTop += box.top - scroller.getBoundingClientRect().top - y
    }
    return scroller.scrollTop === was
  }

  // Blocks get their real height only when they come near the window, and the
  // front matter box above them appears or goes after the switch. So the text is
  // put back in every frame until it has stayed in its place for a few.
  const settle = () => {
    cancelAnimationFrame(settling)
    settling = 0
    const d = current()
    if (!d || !root.checkVisibility()) return
    d.top = followTop(d.top, cur.view.state.doc).top
    let frames = 0
    let steady = 0
    const step = () => {
      settling = 0
      if (current() !== d || d.top.doc !== cur.view.state.doc || !root.checkVisibility()) return
      steady = putBack(d.top) ? steady + 1 : 0
      // not against someone who is dragging the scroll bar
      if (d.top.pos >= 0 && !pressed && steady < 4 && ++frames < 60) {
        settling = requestAnimationFrame(step)
      }
    }
    step()
  }

  // whatever the user does wins over the place that is being kept
  const onInput = (e: Event) => {
    if (e.type === 'pointerdown') pressed = true
    cancelAnimationFrame(settling)
    settling = 0
    const d = current()
    if (!d) return
    d.lostTop = undefined
    const { editable } = cur.view
    const inText = e.type === 'pointerdown' && root.contains(e.target as Node)
    // letters typed while the text is locked do not count
    if (inText || (e.type === 'keydown' && editable)) d.caret = undefined
    if (editable && !d.caret) d.keyboard = false
  }
  const onRelease = () => {
    pressed = false
  }
  const inputEvents = ['wheel', 'pointerdown', 'keydown']
  const releaseEvents = ['pointerup', 'pointercancel']
  for (const type of inputEvents) window.addEventListener(type, onInput, { capture: true, passive: true })
  for (const type of releaseEvents) window.addEventListener(type, onRelease, true)

  const slotHasKeyboard = () => cur.root.contains(document.activeElement)
  const closeMenus = () => closeFloating(cur.crepe.editor.ctx, cur.view)

  const onFocusOut = (e: FocusEvent) => {
    const from = e.target as Element
    const to = e.relatedTarget as HTMLElement | null
    if (to && root.contains(to)) return
    // Nobody took the keyboard, what had it is about to go: a code block that
    // is undone, the list of languages.
    const vanished = !to && !pressed && cur.root.contains(from)
    const fromLinkBox = from.closest('.milkdown-link-edit') !== null
    // later, because this may be in the middle of a change to the page
    queueMicrotask(() => {
      // a window in the background keeps everything as it is
      if (destroyed || !document.hasFocus() || slotHasKeyboard()) return
      if (vanished && cur.view.editable && root.checkVisibility() && keyboardIsFree()) {
        focusCaret(cur.view)
        // not if the settings or a question lie above it
        if (slotHasKeyboard()) return
      }
      closeMenus()
      // The link box gives the keyboard to the text one frame after it closes,
      // even if the user has gone to another field.
      if (to && fromLinkBox) {
        requestAnimationFrame(() => {
          if (slotHasKeyboard()) to.focus({ preventScroll: true })
        })
      }
    })
  }
  root.addEventListener('focusout', onFocusOut)

  const hostObserver = new ResizeObserver(() => {
    const was = hostVisible
    hostVisible = root.checkVisibility()
    // this is still before the frame that shows the host is painted
    if (hostVisible && !was) settle()
    else if (was && !hostVisible) closeMenus()
  })
  hostObserver.observe(root)

  const storeCurrent = () => {
    const d = current()
    if (!d) return
    d.state = cur.view.state
    noteTop()
  }

  // another document comes to the front
  const leaveCurrent = () => {
    closeMenus()
    storeCurrent()
    const d = current()
    if (d) d.keyboard = false
  }

  const show = (slot: Slot) => {
    if (cur !== slot) {
      cur.root.hidden = true
      slot.root.hidden = false
    }
    slot.lastShown = ++shownSeq
    cur = slot
  }

  // Mount doc `id`'s state on `slot`, saving whatever the slot was mounting.
  const mountOn = (slot: Slot, id: string, state: EditorState) => {
    if (slot.mountedId !== null && slot.mountedId !== id) {
      const prev = docs.get(slot.mountedId)
      if (prev) prev.state = slot.view.state
    }
    const moved = slot.mountedId !== id
    slot.mountedId = id
    commit(slot, state)
    const d = docs.get(id)
    if (d) {
      // a plugin may complete a new document right away, which is no edit
      d.state = slot.view.state
      if (!d.loading && d.loadedDoc === null) d.loadedDoc = d.state.doc
    }
    // ProseMirror keeps the DOM of equal nodes, but the same relative address
    // means another file in another folder
    if (moved) slot.images.forEach((resolve) => resolve())
  }

  // crepe.setReadonly goes through view.setProps, which takes precedence over
  // plugin-provided editable — a `false` here would unlock a still-loading
  // staged head, so a loading doc always counts as readonly.
  const applyReadonly = (slot: Slot, d: DocEntry | undefined) => {
    slot.crepe.setReadonly(d ? d.loading || d.readonly : false)
  }

  const idle = (cb: () => void) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => cb(), { timeout: 1000 })
    } else {
      setTimeout(cb, 50)
    }
  }

  // Keep one built spare slot ready so the next open() is a slot swap, not a
  // Crepe construction. The first spare waits until a doc has been opened and
  // no full-load hold is active, so it can't slow cold start.
  const scheduleSpare = () => {
    if (destroyed || spareBuilding || !everOpened) return
    if (slots.length >= MAX_SLOTS || fullLoadHolds > 0) return
    spareBuilding = true
    idle(() => {
      void makeSlot()
        .then((slot) => {
          spareBuilding = false
          if (destroyed) {
            void slot.crepe.destroy()
            return
          }
          slot.root.hidden = true
          slots.push(slot)
          heightObserver.observe(slot.view.dom)
          // a burst of opens may have outpaced this build — keep the chain
          // going until the pool reaches MAX_SLOTS
          scheduleSpare()
        })
        .catch(() => {
          spareBuilding = false
        })
    })
  }

  // Spare slot first, then evict the least recently shown mounted doc.
  const pickSlot = (): Slot => {
    const spare = slots.find((s) => s.mountedId === null)
    if (spare) return spare
    if (slots.length === 1) return slots[0]
    const cands = slots.filter((s) => s.mountedId !== null && s.mountedId !== currentId)
    if (cands.length > 0) {
      return cands.reduce((a, b) => (a.lastShown <= b.lastShown ? a : b))
    }
    return cur
  }

  // The whole text for a document that is open with its head or with an earlier
  // version. The user stays where they are.
  const replaceText = (id: string, d: DocEntry, markdown: string) => {
    const slot = d.home
    const mounted = slot.mountedId === id
    const doc = parse(slot, markdown)
    if (currentId === id) noteTop()
    const caret = d.caret ?? (mounted ? slot.view.state : d.state).selection
    // saves the comparison for a document that has only been opened or read
    const unused = !d.keyboard && isAtStart(caret)
    d.state = makeState(slot, doc, { selection: unused ? null : followCaret(caret, doc) })
    d.loadedDoc = null
    d.pending = undefined
    d.loading = false
    if (mounted) mountOn(slot, id, d.state)
    const from = d.lostTop ?? d.top
    const { top, exact } = followTop(from, d.state.doc)
    d.top = top
    d.lostTop = exact ? undefined : from
  }

  // Gives back the caret and the keyboard that a reload took. If the paragraph
  // is gone they stay noted: the next version may have it again.
  const giveBack = (d: DocEntry) => {
    const { view } = cur
    if (d.caret) {
      const caret = followCaret(d.caret, view.state.doc)
      if (!caret) return
      if (!caret.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(caret))
    }
    if (d.keyboard && keyboardIsFree()) focusCaret(view)
    d.caret = undefined
    d.keyboard = false
  }

  let fullLoadHolds = 0
  const heldLoads: { id: string; pending: PendingLoad }[] = []

  const scheduleFull = (id: string, pending: PendingLoad) => {
    requestAnimationFrame(() => {
      if (fullLoadHolds > 0) {
        heldLoads.push({ id, pending })
        return
      }
      setTimeout(() => {
        const d = docs.get(id)
        if (!d || d.pending !== pending) {
          pending.resolve()
          return
        }
        try {
          replaceText(id, d, pending.fullMarkdown)
        } catch (e) {
          pending.reject(e)
          return
        }
        if (d.home.mountedId === id) applyReadonly(d.home, d)
        if (currentId === id) settle()
        pending.resolve()
      }, 0)
    })
  }

  return {
    open(id, markdown, opts) {
      const prefix = headPrefix(markdown, STAGED_HEAD)
      const staged =
        (opts?.staged ?? markdown.length > STAGED_THRESHOLD) && prefix !== markdown
      everOpened = true
      let d = docs.get(id)
      if (d && currentId === id) {
        // Noted now: the lock that follows takes the keyboard away, and a caret
        // in a code block then jumps to the end of the block.
        d.keyboard ||= slotHasKeyboard()
        closeMenus()
        d.caret ??= cur.view.state.selection
      } else {
        leaveCurrent()
      }
      if (!d) {
        const slot = pickSlot()
        const doc = parse(slot, staged ? prefix : markdown)
        d = {
          state: makeState(slot, doc, { extra: staged ? [slot.readonlyPlugin] : [] }),
          loadedDoc: null,
          loading: staged,
          home: slot,
          readonly: false,
          top: startOf(doc),
          keyboard: false,
        }
        docs.set(id, d)
      } else if (!staged) {
        replaceText(id, d, markdown)
      }
      // Another version that comes in two stages: the text the user knows stays
      // on the page until the whole new one is there. The head alone may not
      // reach down to where they are.
      if (d.home.mountedId !== id) mountOn(d.home, id, d.state)
      if (staged) {
        let resolve!: () => void
        let reject!: (reason: unknown) => void
        const promise = new Promise<void>((yes, no) => {
          resolve = yes
          reject = no
        })
        // no error of its own when nobody waits for it
        promise.catch(() => {})
        d.pending = { fullMarkdown: markdown, promise, resolve, reject }
        d.loadedDoc = null
        d.loading = true
        scheduleFull(id, d.pending)
      }
      applyReadonly(d.home, d)
      currentId = id
      show(d.home)
      settle()
      scheduleSpare()
    },

    ready(id) {
      return docs.get(id)?.pending?.promise ?? Promise.resolve()
    },

    // Pause scheduled full loads (e.g. during startup reveal). Releasing
    // reschedules each held load with the normal rAF → setTimeout path.
    holdFullLoads() {
      fullLoadHolds++
      let released = false
      return () => {
        if (released) return
        released = true
        fullLoadHolds--
        const held = heldLoads.splice(0, heldLoads.length)
        for (const { id, pending } of held) scheduleFull(id, pending)
        scheduleSpare()
      }
    },

    switchTo(id) {
      if (id === currentId) return
      const d = docs.get(id)
      if (!d) throw new Error(`document not open: ${id}`)
      leaveCurrent()
      const slot = d.home
      if (slot.mountedId !== id) {
        mountOn(slot, id, d.state)
      }
      currentId = id
      show(slot)
      applyReadonly(slot, d)
      settle()
    },

    close(id) {
      const d = docs.get(id)
      docs.delete(id)
      if (d) {
        d.pending?.resolve()
        const slot = d.home
        if (slot.mountedId === id) {
          // free the DOM: the slot becomes a spare
          slot.mountedId = null
          commit(slot, makeState(slot, parse(slot, '')))
          slot.crepe.setReadonly(false)
        }
      }
      if (currentId === id) currentId = null
    },

    getMarkdown() {
      return cur.serializer(cur.view.state.doc)
    },

    getLoadedMarkdown(id) {
      const d = docs.get(id)
      if (!d) throw new Error(`document not open: ${id}`)
      if (d.loading) throw new Error(`document still loading: ${id}`)
      return d.home.serializer(d.loadedDoc ?? d.state.doc)
    },

    isModified(id) {
      const d = docs.get(id)
      if (!d || d.loading || d.loadedDoc === null) return false
      const doc = d.home.mountedId === id ? d.home.view.state.doc : d.state.doc
      return !doc.eq(d.loadedDoc)
    },

    capture(id) {
      const d = docs.get(id)
      if (!d) throw new Error(`document not open: ${id}`)
      if (d.loading) throw new Error(`document still loading: ${id}`)
      storeCurrent()
      const doc = d.home.mountedId === id ? d.home.view.state.doc : d.state.doc
      return { markdown: d.home.serializer(doc), token: doc }
    },

    markSaved(id, token) {
      const d = docs.get(id)
      if (!d) throw new Error(`document not open: ${id}`)
      d.loadedDoc = token as PMNode
    },

    view() {
      return (currentId === null ? slots[0] : cur).view
    },

    onChange(cb) {
      changeCbs.add(cb)
      return () => {
        changeCbs.delete(cb)
      }
    },

    setReadonly(readonly) {
      const d = current()
      if (d) d.readonly = readonly
      cur.crepe.setReadonly(d?.loading || readonly)
      if (d && !d.loading && !readonly) giveBack(d)
    },

    headings() {
      const out: { level: number; text: string; pos: number }[] = []
      cur.view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading') {
          out.push({ level: node.attrs.level, text: node.textContent, pos })
          return false
        }
        return true
      })
      return out
    },

    scrollToPos(pos) {
      const d = current()
      // the user has chosen another place than the one before the reload
      if (d?.caret) {
        d.caret = undefined
        d.keyboard &&= !cur.view.editable
      }
      const { doc } = cur.view.state
      const at = Math.max(0, Math.min(pos, doc.content.size))
      const sel = Selection.near(doc.resolve(at), 1)
      cur.view.dispatch(cur.view.state.tr.setSelection(sel))
      // not tr.scrollIntoView(): ProseMirror ignores it while the focus is
      // elsewhere, and after a click in the outline it is
      const node = cur.view.nodeDOM(at) ?? cur.view.domAtPos(at).node
      const el = node instanceof Element ? node : node.parentElement
      if (!el) return
      el.scrollIntoView({ block: 'start' })
      // Blocks above it get their real height only now. The browser would make up
      // for that, but not after a click within the scroller, and the scroller
      // reaches under the outline.
      if (d) {
        const edge = scrollAncestor().getBoundingClientRect().top
        d.top = { doc: cur.view.state.doc, pos: at, y: el.getBoundingClientRect().top - edge }
        settle()
      }
    },

    keepPlace: settle,

    setResolver(fn) {
      urlResolver = fn
      for (const s of slots) s.images.forEach((resolve) => resolve())
    },

    setLinkHandler(fn) {
      linkHandler = fn
    },

    setNoticeHandler(fn) {
      noticeHandler = fn
    },

    destroy() {
      destroyed = true
      clearTimeout(copiedTimer)
      hostObserver.disconnect()
      heightObserver.disconnect()
      cancelAnimationFrame(settling)
      document.removeEventListener('scroll', onScroll, true)
      for (const type of inputEvents) window.removeEventListener(type, onInput, true)
      for (const type of releaseEvents) window.removeEventListener(type, onRelease, true)
      root.removeEventListener('focusout', onFocusOut)
      root.removeEventListener('paste', refuseFiles, true)
      root.removeEventListener('click', onLinkClick, true)
      window.removeEventListener('keydown', syncCtrl)
      window.removeEventListener('keyup', syncCtrl)
      window.removeEventListener('blur', clearCtrl)
      for (const s of slots) void s.crepe.destroy()
    },
  }
}
