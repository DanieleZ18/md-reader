import { useCallback, useEffect, useRef, useState } from 'react'
import { TextSelection } from 'prosemirror-state'
import { ui, useDocuments } from '../state/ui'

interface Match {
  range?: Range
  start: number
  end: number
  node?: Text
}

const HL_ALL = 'mdr-find'
const HL_CUR = 'mdr-find-current'

function setHighlights(ranges: Range[], cur: Range | undefined) {
  const reg = (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights
  if (!reg) return
  reg.set(HL_ALL, new Highlight(...ranges))
  reg.set(HL_CUR, new Highlight(...(cur ? [cur] : [])))
}

function clearHighlights() {
  const reg = (CSS as unknown as { highlights?: Map<string, Highlight> }).highlights
  if (!reg) return
  reg.delete(HL_ALL)
  reg.delete(HL_CUR)
}

function collectMatches(root: ParentNode, q: string): Match[] {
  const matches: Match[] = []
  const lq = q.toLowerCase()
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
      return (node as Element).classList.contains('tools')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP
    },
  })
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.data.toLowerCase()
    let i = 0
    while ((i = text.indexOf(lq, i)) !== -1) {
      const range = document.createRange()
      range.setStart(node, i)
      range.setEnd(node, i + lq.length)
      matches.push({ range, start: i, end: i + lq.length, node })
      i += lq.length
    }
  }
  return matches
}

function visiblePm(): Element | null {
  // the current document of THIS app — the editor handle is app-global,
  // and view().dom is the visible slot's ProseMirror root
  try {
    return ui.editor()?.view().dom ?? null
  } catch {
    return null
  }
}

function findTextarea(): HTMLTextAreaElement | null {
  const tas = document.querySelectorAll<HTMLTextAreaElement>('textarea.mdr-source')
  return tas.length ? tas[tas.length - 1] : null
}

export function FindBar() {
  const { currentId } = useDocuments()
  const store = ui.get().store
  const doc = currentId !== null ? (store?.get(currentId) ?? null) : null
  const sourceMode = doc?.mode === 'source'
  const [query, setQuery] = useState('')
  const [count, setCount] = useState(0)
  const [cur, setCur] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const matchesRef = useRef<Match[]>([])
  const curRef = useRef(0)
  const timerRef = useRef(0)
  const stateRef = useRef({ query: '', sourceMode: false })
  stateRef.current = { query, sourceMode }

  const recompute = useCallback(
    (keepCur = true) => {
      const q = stateRef.current.query
      const ed = ui.editor()
      const d = doc
      if (!q || !d) {
        matchesRef.current = []
        setCount(0)
        setHighlights([], undefined)
        return
      }
      let matches: Match[] = []
      if (stateRef.current.sourceMode) {
        const ta = findTextarea()
        if (ta) {
          const text = ta.value.toLowerCase()
          const lq = q.toLowerCase()
          let i = 0
          while ((i = text.indexOf(lq, i)) !== -1) {
            matches.push({ start: i, end: i + lq.length })
            i += lq.length
          }
        }
      } else {
        const pm = visiblePm()
        if (pm) matches = collectMatches(pm, q)
      }
      matchesRef.current = matches
      setCount(matches.length)
      const next = keepCur ? Math.min(curRef.current, Math.max(matches.length - 1, 0)) : 0
      curRef.current = next
      setCur(next)
      if (stateRef.current.sourceMode) return
      const ranges = matches.map((m) => m.range!)
      setHighlights(ranges, ranges[next])
      const m = matches[next]
      if (m) m.node?.parentElement?.scrollIntoView({ block: 'center' })
      void ed
    },
    [doc],
  )

  const recomputeRef = useRef(recompute)
  recomputeRef.current = recompute
  const currentIdRef = useRef(currentId)
  currentIdRef.current = currentId

  const schedule = useCallback(() => {
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => recomputeRef.current(true), 150)
  }, [])

  // prefill from selection on mount
  useEffect(() => {
    const ed = ui.editor()
    let sel = ''
    if (stateRef.current.sourceMode) {
      const ta = findTextarea()
      if (ta) sel = ta.value.slice(ta.selectionStart, ta.selectionEnd)
    } else if (ed) {
      try {
        const s = ed.view().state.selection
        if (!s.empty) sel = ed.view().state.doc.textBetween(s.from, s.to, ' ', ' ')
      } catch {
        sel = ''
      }
    }
    if (sel && sel.length <= 50 && !sel.includes('\n')) setQuery(sel)
    inputRef.current?.focus()
    inputRef.current?.select()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    recompute(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, sourceMode])

  useEffect(() => {
    recompute(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId])

  // recompute on doc edits (debounced) — subscribe once; resubscribing on
  // every doc patch would cancel the pending debounce timer
  useEffect(() => {
    const ed = ui.editor()
    if (!ed) return
    return ed.onChange((id) => {
      if (id === currentIdRef.current) schedule()
    })
  }, [schedule])

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current)
      clearHighlights()
    },
    [],
  )

  const jump = useCallback(
    (dir: 1 | -1) => {
      const n = matchesRef.current.length
      if (!n) return
      const next = (curRef.current + dir + n) % n
      curRef.current = next
      setCur(next)
      const m = matchesRef.current[next]
      if (stateRef.current.sourceMode) {
        const ta = findTextarea()
        if (ta) {
          ta.focus()
          ta.setSelectionRange(m.start, m.end)
        }
      } else if (m?.range) {
        setHighlights(matchesRef.current.map((x) => x.range!), m.range)
        m.node?.parentElement?.scrollIntoView({ block: 'center' })
      }
    },
    [],
  )

  const close = useCallback(() => {
    clearHighlights()
    const ed = ui.editor()
    const m = matchesRef.current[curRef.current]
    if (!stateRef.current.sourceMode && ed && m?.range) {
      try {
        const view = ed.view()
        const pos = view.posAtDOM(m.range.startContainer, m.range.startOffset)
        view.dispatch(
          view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))),
        )
        view.focus()
      } catch {
        /* match lives inside a nodeview without a pos mapping */
      }
    } else if (stateRef.current.sourceMode) {
      findTextarea()?.focus()
    }
    ui.set({ findOpen: false })
  }, [])

  // F3 / Shift+F3 cycle while the bar is open
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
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
    return () => window.removeEventListener('keydown', onKey, true)
  }, [jump, close])

  return (
    <div className="mdr-findbar" role="search">
      <input
        ref={inputRef}
        className="mdr-find-input"
        placeholder="查找"
        value={query}
        spellCheck={false}
        onChange={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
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
        className="mdr-find-btn"
        aria-label="上一个"
        title="上一个（Shift+回车）"
        onClick={() => jump(-1)}
      >
        <span className="mdr-icon" aria-hidden="true">
          {'\uE70E'}
        </span>
      </button>
      <button
        type="button"
        className="mdr-find-btn"
        aria-label="下一个"
        title="下一个（回车）"
        onClick={() => jump(1)}
      >
        <span className="mdr-icon" aria-hidden="true">
          {'\uE70D'}
        </span>
      </button>
      <button
        type="button"
        className="mdr-find-btn"
        aria-label="关闭"
        title="关闭（Esc）"
        onClick={close}
      >
        <span className="mdr-icon" aria-hidden="true">
          {'\uE711'}
        </span>
      </button>
    </div>
  )
}
