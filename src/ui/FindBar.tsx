import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { TextSelection } from 'prosemirror-state'
import type { Node as PMNode } from 'prosemirror-model'
import type { EditorView } from 'prosemirror-view'
import { codeViews } from '../editor/codeViews'
import {
  findInDoc,
  findInText,
  followEdit,
  matchFrom,
  type Match,
} from '../lib/findText'
import { ui, useDocuments } from '../state/ui'
import { boxesIn, markMatches, shownLines } from './areaMatches'
import { focusShownDocument } from './focusDocument'
import { Icon } from './Icon'
import { useFadeOut } from './motion'

const HL_ALL = 'mdr-find'
const HL_CUR = 'mdr-find-current'
/** how long a match is kept in the middle while the page around it is still being drawn */
const SETTLE_MS = 600

const highlights = () =>
  (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights

function setHighlights(ranges: AbstractRange[], cur: AbstractRange | undefined) {
  const reg = highlights()
  if (!reg) return
  reg.set(HL_ALL, new Highlight(...ranges))
  reg.set(HL_CUR, new Highlight(...(cur ? [cur] : [])))
}

function clearHighlights() {
  for (const area of [findTextarea(), frontArea()]) if (area) markMatches(area, [], undefined)
  const reg = highlights()
  if (!reg) return
  reg.delete(HL_ALL)
  reg.delete(HL_CUR)
}

const lastArea = (selector: string) =>
  [...document.querySelectorAll<HTMLTextAreaElement>(selector)].at(-1) ?? null
const findTextarea = () => lastArea('textarea.mdr-source')
/** the front matter above the formatted document; null while its box is closed */
const frontArea = () => lastArea('textarea.mdr-fm-text')

const frontText = () => {
  const store = ui.get().store
  const doc = store?.current()
  return (doc && store?.frontMatterText(doc.id)) ?? ''
}

/**
 * Matches in the front matter have positions below zero, up to the document
 * that begins at zero. This is what lies between them and offsets in its text.
 */
const frontShift = (text: string) => text.length + 1
const moved = (m: Match, by: number): Match => ({ from: m.from + by, to: m.to + by })

/** the selected text to look for, and its position */
function selected(): { text: string; pos: number } {
  const none = { text: '', pos: 0 }
  const source = ui.get().store?.current()?.mode === 'source'
  const area = source ? findTextarea() : frontArea()
  let text: string
  let pos: number
  if (area && (source || document.activeElement === area)) {
    text = area.value.slice(area.selectionStart, area.selectionEnd)
    pos = area.selectionStart - (source ? 0 : frontShift(area.value))
  } else {
    try {
      const { doc, selection } = ui.editor()!.view().state
      text = doc.textBetween(selection.from, selection.to, ' ', ' ')
      pos = selection.from
    } catch {
      return none
    }
  }
  // a double click on a word selects the space after it as well
  const word = text.trim()
  if (word.length > 50 || word.includes('\n')) return none
  return { text: word, pos: pos + text.indexOf(word) }
}

/**
 * Visits the text blocks that reach into [top, bottom] of the window. Blocks
 * follow one another down the page, so those above are skipped by halving.
 */
function eachShownBlock(
  view: EditorView,
  parent: PMNode,
  start: number,
  top: number,
  bottom: number,
  visit: (block: PMNode, pos: number, dom: Element) => void,
) {
  const at: number[] = []
  parent.forEach((_node, offset) => at.push(start + offset))
  const domAt = (i: number) => {
    const dom = view.nodeDOM(at[i])
    return dom instanceof Element ? dom : null
  }
  let lo = 0
  let hi = at.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const dom = domAt(mid)
    if (dom && dom.getBoundingClientRect().bottom < top) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < at.length; i++) {
    const dom = domAt(i)
    if (!dom) continue
    if (dom.getBoundingClientRect().top > bottom) break
    const node = parent.child(i)
    if (node.isTextblock) visit(node, at[i], dom)
    else eachShownBlock(view, node, at[i] + 1, top, bottom, visit)
  }
}

const codeViewIn = (dom: Element) => {
  const el = dom.querySelector('.cm-editor')
  return el ? codeViews.get(el) : undefined
}

/** where a match begins and ends in the page; null for code that CodeMirror has not drawn */
function endsOf(
  view: EditorView,
  block: PMNode,
  pos: number,
  dom: Element,
  m: Match,
): StaticRangeInit | null {
  const within = (text: Node | null | undefined, from: number, to: number) =>
    text instanceof Text
      ? { startContainer: text, startOffset: from, endContainer: text, endOffset: to }
      : null
  if (m.inner) return within(view.nodeDOM(m.from)?.firstChild, m.inner.from, m.inner.to)
  let a: { node: Node; offset: number }
  let b: { node: Node; offset: number }
  if (!block.type.spec.code) {
    a = view.domAtPos(m.from, 1)
    b = view.domAtPos(m.to, -1)
  } else {
    const from = m.from - pos - 1
    const to = m.to - pos - 1
    const cm = codeViewIn(dom)
    if (!cm) {
      // plain text until the block comes near the window
      const code = dom.querySelector('.milkdown-code-block-placeholder code')
      return within(code?.firstChild, from, to)
    }
    if (!cm.visibleRanges.some((r) => r.from <= from && to <= r.to)) return null
    a = cm.domAtPos(from, 1)
    b = cm.domAtPos(to, -1)
  }
  return { startContainer: a.node, startOffset: a.offset, endContainer: b.node, endOffset: b.offset }
}

function liveRange(ends: StaticRangeInit): Range {
  const range = document.createRange()
  range.setStart(ends.startContainer, ends.startOffset)
  range.setEnd(ends.endContainer, ends.endOffset)
  return range
}

const middle = (r: { top: number; height: number }) => r.top + r.height / 2

/** what the bar knows about the text it searched last */
interface Found {
  query: string
  /** the document and its mode */
  key: string
  text: PMNode | string | null
  front: string
  matches: Match[]
  cur: number
  /** position of the current match, or where the next search begins */
  pos: number
  /** false until the current match has been scrolled to */
  seen: boolean
  /** until then the current match is put back in the middle */
  settle: number
  /** scroll offset the highlights were made for */
  paintedAt: number
}

function Bar() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  const sourceMode = doc?.mode === 'source'
  const [picked] = useState(selected)
  const [query, setQuery] = useState(picked.text)
  const [composing, setComposing] = useState(false)
  const [count, setCount] = useState(0)
  const [cur, setCur] = useState(0)
  const barRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useFadeOut(barRef)
  const timerRef = useRef(0)
  const stateRef = useRef({ query: '', sourceMode: false, open: false })
  stateRef.current = { query, sourceMode, open: doc !== null }
  const found = useRef<Found>({
    query: '',
    key: '',
    text: null,
    front: '',
    matches: [],
    cur: 0,
    pos: picked.pos,
    seen: false,
    settle: 0,
    paintedAt: 0,
  }).current

  /** the formatted document on screen */
  const shownView = useCallback((): EditorView | null => {
    const s = stateRef.current
    return s.open && !s.sourceMode ? (ui.editor()?.view() ?? null) : null
  }, [])

  const shownText = useCallback(
    (): PMNode | string | null =>
      stateRef.current.sourceMode
        ? (findTextarea()?.value ?? null)
        : (shownView()?.state.doc ?? null),
    [shownView],
  )

  const stale = useCallback(
    () => shownText() !== found.text || frontText() !== found.front,
    [found, shownText],
  )

  /** the text area that shows a match, and the match as offsets in it */
  const areaOf = useCallback(
    (m: Match) => {
      if (stateRef.current.sourceMode) return { area: findTextarea(), at: m }
      if (m.from >= 0) return null
      return { area: frontArea(), at: moved(m, frontShift(found.front)) }
    },
    [found],
  )

  /**
   * Highlights the matches in and around the window. The rest follows while
   * scrolling, so the cost does not grow with the document.
   */
  const paint = useCallback(() => {
    const now = found.matches[found.cur]
    const source = stateRef.current.sourceMode ? findTextarea() : null
    if (source) markMatches(source, now ? [now] : [], now)
    const front = frontArea()
    if (front) {
      const list = found.matches
        .slice(0, matchFrom(found.matches, 0))
        .map((m) => moved(m, frontShift(found.front)))
      markMatches(front, list, list[found.cur])
    }
    const view = shownView()
    const scroller = view?.dom.closest('.mdr-scroll')
    if (!view || !scroller || found.matches.length === 0) {
      setHighlights([], undefined)
      return
    }
    const { matches } = found
    const box = scroller.getBoundingClientRect()
    const ranges: AbstractRange[] = []
    let current: AbstractRange | undefined
    eachShownBlock(
      view,
      view.state.doc,
      0,
      box.top - box.height,
      box.bottom + box.height,
      (block, pos, dom) => {
        const end = pos + block.nodeSize
        for (let i = matchFrom(matches, pos); i < matches.length && matches[i].from < end; i++) {
          const ends = endsOf(view, block, pos, dom, matches[i])
          if (!ends) continue
          // Ordinary text keeps its highlights in place while someone types.
          // CodeMirror replaces its lines with every scroll, and the browser
          // would go through all live ranges for each node it replaces.
          const range = block.type.spec.code ? new StaticRange(ends) : liveRange(ends)
          ranges.push(range)
          if (i === found.cur) current = range
        }
      },
    )
    setHighlights(ranges, current)
    found.paintedAt = scroller.scrollTop
  }, [found, shownView])

  /** Scrolls the current match to the middle, unless it is there already. */
  const center = useCallback(() => {
    const view = shownView()
    const scroller = view?.dom.closest('.mdr-scroll')
    const m = found.matches[found.cur]
    if (!m) return
    const inArea = areaOf(m)
    if (inArea) {
      const { area, at } = inArea
      const box = area && boxesIn(area, [at])[0][0]
      if (!box) return
      if (scroller) {
        scroller.scrollTop +=
          area.getBoundingClientRect().top + middle(box) - middle(scroller.getBoundingClientRect())
        return
      }
      area.scrollTop = middle(box) - area.clientHeight / 2
      const right = box.left + box.width
      if (box.left < area.scrollLeft || right > area.scrollLeft + area.clientWidth) {
        area.scrollLeft = right < area.clientWidth ? 0 : right - area.clientWidth / 2
      }
      return
    }
    if (!view || !scroller) return
    const $from = view.state.doc.resolve(m.from)
    const dom = view.nodeDOM($from.before())
    if (!(dom instanceof Element)) return
    const ends = endsOf(view, $from.parent, $from.before(), dom, m)
    const cm = codeViewIn(dom)
    // code that is not drawn yet is estimated
    const y = ends
      ? middle(liveRange(ends).getBoundingClientRect())
      : cm && cm.documentTop + middle(cm.lineBlockAt(m.from - $from.before() - 1))
    if (y === undefined) return
    const off = y - middle(scroller.getBoundingClientRect())
    if (Math.abs(off) > 1) scroller.scrollTop += off
  }, [found, shownView, areaOf])

  const reveal = useCallback(() => {
    found.seen = true
    const m = found.matches[found.cur]
    const source = stateRef.current.sourceMode ? findTextarea() : null
    // The keyboard stays where it is. Someone typing in the text keeps the
    // caret: with the match selected, the next letter would replace it.
    if (source && document.activeElement !== source) source.setSelectionRange(m.from, m.to)
    // code blocks and blocks far from the window get their real height only
    // when they come near it
    found.settle = performance.now() + SETTLE_MS
    // shown as soon as the box is open, see the observer of its size
    if (m.from < 0) {
      document.querySelector<HTMLElement>('.mdr-fm-header[aria-expanded="false"]')?.click()
    }
    center()
    paint()
  }, [found, center, paint])

  /** positions of the first and last text on screen */
  const shownRange = useCallback((): { from: number; to: number } => {
    if (stateRef.current.sourceMode) {
      const area = findTextarea()
      return area ? shownLines(area) : { from: 0, to: 0 }
    }
    const view = shownView()
    const box = view?.dom.closest('.mdr-scroll')?.getBoundingClientRect()
    if (!view || !box) return { from: 0, to: 0 }
    let from: number | null = null
    let to = 0
    const front = document.querySelector('.mdr-frontmatter')?.getBoundingClientRect()
    if (front && front.bottom > box.top) from = -frontShift(frontText())
    eachShownBlock(view, view.state.doc, 0, box.top, box.bottom, (block, pos) => {
      from ??= pos
      to = pos + block.nodeSize
    })
    return { from: from ?? 0, to }
  }, [shownView])

  /**
   * Searches again. Only a new query scrolls: while the user edits, reads on or
   * switches documents, the view stays where it is.
   */
  const update = useCallback(
    (reason: 'query' | 'document' | 'edit') => {
      const text = shownText()
      const q = stateRef.current.query
      const front = frontText()
      const matches =
        text === null
          ? []
          : typeof text === 'string'
            ? findInText(text, q)
            : [
                ...findInText(front, q).map((m) => moved(m, -frontShift(front))),
                ...findInDoc(text, q),
              ]
      if (reason !== 'edit') {
        found.seen = false
        found.settle = 0
        const shown = shownRange()
        // more letters of a query, or one taken from the selection, go on from there
        const goesOn = found.text === null || (found.pos >= shown.from && found.pos <= shown.to)
        if (reason === 'document' || !goesOn) found.pos = shown.from
      } else if (found.text !== null && text !== null) {
        found.pos =
          found.pos < 0
            ? followEdit(found.front, front, found.pos + frontShift(found.front)) - frontShift(front)
            : followEdit(found.text, text, found.pos)
      }
      const at = matchFrom(matches, found.pos)
      const next = matches.length ? at % matches.length : 0
      // the current match is gone: the next step shows the one that follows
      if (matches[at]?.from !== found.pos) found.seen = false
      found.text = text
      found.front = front
      found.matches = matches
      found.cur = next
      if (matches[next]) found.pos = matches[next].from
      setCount(matches.length)
      setCur(next)
      if (reason === 'query' && matches.length > 0) reveal()
      else paint()
    },
    [found, shownText, shownRange, reveal, paint],
  )

  const schedule = useCallback(() => {
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => update('edit'), 150)
  }, [update])

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  // a load, a reload or a new query; edits come through the observers below
  const version = doc ? `${doc.mode}:${doc.loadVersion}` : ''
  useEffect(() => {
    if (composing) return
    const key = `${currentId}:${sourceMode}`
    const reason = found.query !== query ? 'query' : found.key !== key ? 'document' : 'edit'
    found.query = query
    found.key = key
    update(reason)
  }, [query, composing, currentId, sourceMode, version, found, update])

  // The text on the page changes with edits, but also when a large file has
  // finished loading, when a reload arrives and when CodeMirror draws other
  // lines of a long block. All of it shows as DOM changes.
  useEffect(() => {
    const onInput = (e: Event) => {
      const area = e.target
      if (area === null || (area !== findTextarea() && area !== frontArea())) return
      // the marks do not move with the text
      markMatches(area as HTMLTextAreaElement, [], undefined)
      schedule()
    }
    document.addEventListener('input', onInput)
    const view = shownView()
    const scroller = view?.dom.closest('.mdr-scroll')
    let raf = 0
    const refresh = () => {
      raf = 0
      if (stale()) {
        schedule()
        return
      }
      if (performance.now() < found.settle) center()
      paint()
    }
    const queue = () => {
      if (!raf && found.query) raf = requestAnimationFrame(refresh)
    }
    const observer = new MutationObserver(queue)
    if (view) observer.observe(view.dom, { childList: true, characterData: true, subtree: true })
    const resized = new ResizeObserver(queue)
    for (const el of [scroller, document.querySelector('.mdr-frontmatter'), findTextarea()]) {
      if (el) resized.observe(el)
    }
    const onScroll = () => {
      if (!found.query || !scroller) return
      if (stale()) update('edit')
      if (performance.now() < found.settle) center()
      if (Math.abs(scroller.scrollTop - found.paintedAt) > scroller.clientHeight / 2) paint()
    }
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      document.removeEventListener('input', onInput)
      observer.disconnect()
      resized.disconnect()
      cancelAnimationFrame(raf)
      scroller?.removeEventListener('scroll', onScroll)
    }
  }, [currentId, version, found, shownView, stale, schedule, update, center, paint])

  useEffect(
    () => () => {
      found.settle = 0
      window.clearTimeout(timerRef.current)
      clearHighlights()
      // quick open takes the keyboard itself
      if (!ui.get().quickOpen) focusShownDocument()
    },
    [found],
  )

  const jump = useCallback(
    (dir: 1 | -1) => {
      if (stale()) update('edit')
      const n = found.matches.length
      if (!n) return
      // after a change of document the current match has not been shown yet
      const next = found.seen || dir === -1 ? (found.cur + dir + n) % n : found.cur
      found.cur = next
      found.pos = found.matches[next].from
      setCur(next)
      reveal()
    },
    [found, stale, update, reveal],
  )

  const close = useCallback(() => {
    try {
      const view = shownView()
      const active = document.activeElement
      if (stale()) update('edit')
      // someone typing in the document keeps the caret where it is
      if (view && found.seen && !view.dom.contains(active) && active !== frontArea()) {
        const m = found.matches[found.cur]
        const inArea = m && areaOf(m)
        if (inArea) {
          inArea.area?.focus({ preventScroll: true })
          inArea.area?.setSelectionRange(inArea.at.from, inArea.at.from)
        } else if (m) {
          view.dispatch(
            view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(m.from))),
          )
          view.focus()
        }
      }
    } finally {
      ui.set({ findOpen: false })
    }
  }, [found, shownView, areaOf, stale, update])

  // F3 / Shift+F3 cycle while the bar is open
  useEffect(() => {
    const letGo = () => {
      found.settle = 0
    }
    const onKey = (e: KeyboardEvent) => {
      letGo()
      // these keys belong to the input method while it is composing, and to
      // the settings while they cover the document
      if (e.isComposing || e.keyCode === 229 || ui.get().settingsOpen) return
      if (e.code === 'F3') {
        e.preventDefault()
        jump(e.shiftKey ? -1 : 1)
      } else if (e.code === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('wheel', letGo, { capture: true, passive: true })
    window.addEventListener('pointerdown', letGo, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('wheel', letGo, true)
      window.removeEventListener('pointerdown', letGo, true)
    }
  }, [found, jump, close])

  return (
    <div className="mdr-findbar" role="search" ref={barRef}>
      <Icon name="search" />
      <input
        ref={inputRef}
        className="mdr-find-input"
        placeholder="查找"
        value={query}
        spellCheck={false}
        onChange={(e) => setQuery(e.currentTarget.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault()
            jump(e.shiftKey ? -1 : 1)
          }
        }}
      />
      <span className="mdr-find-count">
        {query ? (count ? `${cur + 1}/${count}` : '无结果') : ''}
      </span>
      <button
        type="button"
        className="mdr-icon-btn mdr-find-btn"
        aria-label="上一个"
        title="上一个（Shift+回车）"
        onClick={() => jump(-1)}
      >
        <Icon name="up" />
      </button>
      <button
        type="button"
        className="mdr-icon-btn mdr-find-btn"
        aria-label="下一个"
        title="下一个（回车）"
        onClick={() => jump(1)}
      >
        <Icon name="down" />
      </button>
      <button
        type="button"
        className="mdr-icon-btn mdr-find-btn"
        aria-label="关闭"
        title="关闭（Esc）"
        onClick={close}
      >
        <Icon name="close" />
      </button>
    </div>
  )
}

/** The editor lives under the same root: a mistake in here may close the bar, nothing more. */
class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch() {
    clearHighlights()
    ui.set({ findOpen: false, message: '查找出错，查找条已关闭' })
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

export function FindBar() {
  return (
    <Guard>
      <Bar />
    </Guard>
  )
}
