import { Crepe } from '@milkdown/crepe'
import {
  editorViewCtx,
  nodeViewCtx,
  parserCtx,
  remarkStringifyOptionsCtx,
  serializerCtx,
} from '@milkdown/kit/core'
import { EditorState, Plugin, Selection } from 'prosemirror-state'
import type { EditorView, NodeView } from 'prosemirror-view'
import type { Node as PMNode } from 'prosemirror-model'
import { headPrefix } from '../lib/headPrefix'
import '@milkdown/crepe/theme/common/style.css'
import { cursorLineDown, cursorLineUp } from '@codemirror/commands'
import { syntaxHighlighting } from '@codemirror/language'
import { Prec } from '@codemirror/state'
import { EditorView as CodeMirrorView, keymap } from '@codemirror/view'
import { classHighlighter } from '@lezer/highlight'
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
  /** display-URL resolver for images: (docId, src) → src actually rendered */
  setResolver(fn: (docId: string | null, url: string) => string): void
  /** Ctrl+click on a link: (docId, href) — the caller decides what to open */
  setLinkHandler(fn: (docId: string | null, href: string) => void): void
  destroy(): void
}

interface PendingLoad {
  fullMarkdown: string
  promise: Promise<void>
  resolve: () => void
}

interface Slot {
  crepe: Crepe
  view: EditorView
  root: HTMLElement
  parser: (markdown: string) => PMNode | undefined
  serializer: (doc: PMNode) => string
  notifyPlugin: Plugin
  readonlyPlugin: Plugin
  mountedId: string | null
  lastShown: number
}

interface DocEntry {
  state: EditorState
  loadedDoc: PMNode | null
  loading: boolean
  pending?: PendingLoad
  home: Slot
  scrollTop: number
  readonly: boolean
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
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  let copied: Element | null = null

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
          blockHandle: { getOffset: () => 4 },
        },
        [Crepe.Feature.CodeMirror]: {
          theme: [syntaxHighlighting(classHighlighter)],
          extensions: [CodeMirrorView.lineWrapping, wrappedArrows],
          copyText: '复制',
          onCopy: showCopied,
          searchPlaceholder: '搜索语言',
          noResultText: '没有匹配的语言',
        },
      },
    })
    crepe.editor.config((ctx) => {
      ctx.set(remarkStringifyOptionsCtx, {
        ...ctx.get(remarkStringifyOptionsCtx),
        bullet: '-',
        emphasis: '*',
        fences: true,
        incrementListMarker: false,
      })
      // commonmark `image` node (Crepe's ImageBlock feature is off): render as
      // a plain img whose src goes through the injected resolver (asset://
      // for local files, an inline placeholder for remote URLs). Node attrs
      // stay untouched, so alt/title round-trip byte-for-byte. nodeViewCtx is
      // additive — editorViewOptionsCtx.nodeViews would replace every other
      // nodeView Crepe registered.
      const imageView = (node: PMNode): NodeView => {
        const img = document.createElement('img')
        const apply = (n: PMNode) => {
          img.src = urlResolver(slotRef.cur?.mountedId ?? null, String(n.attrs.src ?? ''))
          img.alt = String(n.attrs.alt ?? '')
          const t = n.attrs.title
          if (typeof t === 'string' && t) img.title = t
          else img.removeAttribute('title')
        }
        apply(node)
        return {
          dom: img,
          update(n: PMNode) {
            if (n.type !== node.type) return false
            apply(n)
            return true
          },
          ignoreMutation: () => true,
        }
      }
      ctx.update(nodeViewCtx, (views) => [
        ...views,
        ['image', imageView] as [string, typeof imageView],
      ])
    })
    await crepe.create()
    const ctx = crepe.editor.ctx
    const slot: Slot = {
      crepe,
      view: ctx.get(editorViewCtx),
      parser: ctx.get(parserCtx),
      serializer: ctx.get(serializerCtx),
      root: slotRoot,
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

  const makeState = (slot: Slot, markdown: string, extra: Plugin[] = []): EditorState => {
    const doc = slot.parser(markdown)
    if (!doc) throw new Error('failed to parse markdown')
    const base = slot.view.state.plugins.filter((p) => p !== slot.readonlyPlugin)
    const plugins = base.includes(slot.notifyPlugin)
      ? base.concat(extra)
      : [...base, slot.notifyPlugin, ...extra]
    return EditorState.create({ schema: slot.view.state.schema, doc, plugins })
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

  const storeCurrent = () => {
    if (currentId === null) return
    const d = docs.get(currentId)
    if (!d) return
    d.state = cur.view.state
    d.scrollTop = scrollAncestor().scrollTop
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
    slot.mountedId = id
    commit(slot, state)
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
        const slot = d.home
        const mounted = slot.mountedId === id
        const visible = mounted && slot === cur
        const s = visible ? scrollAncestor() : null
        const sx = s ? s.scrollLeft : 0
        const sy = s ? s.scrollTop : 0
        const fullState = makeState(slot, pending.fullMarkdown)
        if (mounted) {
          commit(slot, fullState)
          d.state = slot.view.state
          d.loadedDoc = slot.view.state.doc
          if (s && (s.scrollTop !== sy || s.scrollLeft !== sx)) {
            s.scrollTop = sy
            s.scrollLeft = sx
          }
        } else {
          d.state = fullState
          d.loadedDoc = null
        }
        d.pending = undefined
        d.loading = false
        if (mounted) applyReadonly(slot, d)
        pending.resolve()
      }, 0)
    })
  }

  return {
    open(id, markdown, opts) {
      storeCurrent()
      const existing = docs.get(id)
      const slot = existing ? existing.home : pickSlot()
      const prefix = headPrefix(markdown, STAGED_HEAD)
      const staged =
        (opts?.staged ?? markdown.length > STAGED_THRESHOLD) && prefix !== markdown
      everOpened = true
      // Re-opening the doc that's currently shown (external-modify reload):
      // read the live scrollTop now and put it back right after the commit —
      // existing.scrollTop is stale and deferring lets scroll anchoring drift.
      const keepTop =
        existing !== undefined && currentId === id
          ? scrollAncestor().scrollTop
          : null
      const restoreTop = () => {
        scrollAncestor().scrollTop = keepTop ?? existing?.scrollTop ?? 0
      }
      if (!staged) {
        mountOn(slot, id, makeState(slot, markdown))
        docs.set(id, {
          state: slot.view.state,
          loadedDoc: slot.view.state.doc,
          loading: false,
          home: slot,
          scrollTop: keepTop ?? existing?.scrollTop ?? 0,
          readonly: existing?.readonly ?? false,
        })
        applyReadonly(slot, docs.get(id)!)
        currentId = id
        show(slot)
        restoreTop()
        scheduleSpare()
        return
      }
      mountOn(slot, id, makeState(slot, prefix, [slot.readonlyPlugin]))
      let resolve!: () => void
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      const pending: PendingLoad = { fullMarkdown: markdown, promise, resolve }
      docs.set(id, {
        state: slot.view.state,
        loadedDoc: null,
        loading: true,
        pending,
        home: slot,
        scrollTop: keepTop ?? existing?.scrollTop ?? 0,
        readonly: existing?.readonly ?? false,
      })
      applyReadonly(slot, docs.get(id)!)
      currentId = id
      show(slot)
      restoreTop()
      scheduleFull(id, pending)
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
      storeCurrent()
      const slot = d.home
      if (slot.mountedId !== id) {
        mountOn(slot, id, d.state)
      }
      currentId = id
      show(slot)
      applyReadonly(slot, d)
      d.state = slot.view.state
      if (!d.loading && d.loadedDoc === null) d.loadedDoc = slot.view.state.doc
      // scroll restore must be synchronous: deferring a frame lets CodeMirror
      // init shift heights and scroll anchoring drifts the offset (~196px)
      scrollAncestor().scrollTop = d.scrollTop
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
          commit(slot, makeState(slot, ''))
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
      const d = currentId === null ? undefined : docs.get(currentId)
      if (d) d.readonly = readonly
      cur.crepe.setReadonly(d?.loading || readonly)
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
      const { doc } = cur.view.state
      const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)))
      const sel = Selection.near($pos, 1)
      cur.view.dispatch(cur.view.state.tr.setSelection(sel).scrollIntoView())
    },

    setResolver(fn) {
      urlResolver = fn
    },

    setLinkHandler(fn) {
      linkHandler = fn
    },

    destroy() {
      destroyed = true
      clearTimeout(copiedTimer)
      root.removeEventListener('click', onLinkClick, true)
      window.removeEventListener('keydown', syncCtrl)
      window.removeEventListener('keyup', syncCtrl)
      window.removeEventListener('blur', clearCtrl)
      for (const s of slots) void s.crepe.destroy()
    },
  }
}
