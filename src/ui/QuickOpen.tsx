import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ui, useDocuments, useWorkspace } from '../state/ui'
import { fuzzyMatch } from '../lib/fuzzy'
import { dirPrefix, pathKey } from '../lib/paths'
import { openFiles } from './actions'
import { focusBack, focusOnceReady, inputsSoFar } from './focusDocument'
import { Icon } from './Icon'
import { useFadeOut } from './motion'
import type { Candidate } from '../state/workspace'
import type { DocumentStore } from '../state/documents'

const LIMIT = 50

interface Row {
  cand: Candidate
  /** the folder as it is shown, and searched */
  dir: string
  positions: number[]
  dirPositions: number[]
}

/** the folder of a file, relative to the root if it lies below it */
function shownDir(cand: Candidate, rootPrefix: string | null): string {
  if (!cand.path) return '未保存'
  const prefix = dirPrefix(cand.dir)
  if (prefix === rootPrefix) return ''
  return rootPrefix !== null && prefix.startsWith(rootPrefix) ? cand.dir.slice(rootPrefix.length) : cand.dir
}

const marked = (text: string, positions: number[]) =>
  positions.length === 0
    ? text
    : text.split('').map((ch, i) => (positions.includes(i) ? <b key={i}>{ch}</b> : ch))

function close() {
  ui.set({ quickOpen: false })
}

export function QuickOpen({ store }: { store: DocumentStore }) {
  const snap = useWorkspace()
  const docs = useDocuments()
  const ws = ui.get().workspace
  // read while rendering: the search field takes the keyboard afterwards
  const [before] = useState(() => document.activeElement)
  const [query, setQuery] = useState('')
  const [sel, setSel] = useState(0)
  const overlayRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  useFadeOut(overlayRef)

  useLayoutEffect(() => {
    setQuery('')
    setSel(0)
    inputRef.current?.focus()
    // However it was closed, the keyboard goes back to where it was. By the
    // time the microtask runs, the find bar has it if that came instead.
    return () => queueMicrotask(() => focusBack(before))
  }, [before])

  // up to 5000 files, so not again for every letter
  const all = useMemo<Row[]>(() => {
    const rootPrefix = snap.root && dirPrefix(snap.root.path)
    return (ws?.candidates(docs) ?? []).map((cand) => ({
      cand,
      dir: shownDir(cand, rootPrefix),
      positions: [],
      dirPositions: [],
    }))
  }, [ws, snap, docs])

  const rows = useMemo<Row[]>(() => {
    if (!query.trim()) {
      const byKey = new Map(all.map((r) => [r.cand.key, r]))
      const out: Row[] = []
      for (const p of snap.recents) {
        const r = byKey.get(`p:${pathKey(p)}`)
        if (r) out.push(r)
      }
      for (const r of all) {
        if (r.cand.docId && !snap.recents.some((p) => `p:${pathKey(p)}` === r.cand.key)) out.push(r)
      }
      return out.slice(0, LIMIT)
    }
    const recency = new Map<string, number>(
      snap.recents.map((p, i) => [`p:${pathKey(p)}`, i] as const),
    )
    const scored: { r: Row; score: number; rec: number }[] = []
    for (const { cand, dir } of all) {
      const m = fuzzyMatch(query, cand.name, dir)
      if (!m) continue
      scored.push({
        r: { cand, dir, positions: m.positions, dirPositions: m.dirPositions },
        score: m.score,
        rec: recency.get(cand.key) ?? Number.MAX_SAFE_INTEGER,
      })
    }
    scored.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.rec - b.rec,
    )
    return scored.slice(0, LIMIT).map((x) => x.r)
  }, [all, snap.recents, query])

  useEffect(() => {
    setSel(0)
  }, [query])

  useEffect(() => {
    // Scroll inside the list only — the DOM scrollIntoView would walk every
    // scrollable ancestor (including overflow:hidden ones) and could move
    // parts of the page we never intend to scroll.
    const list = listRef.current
    const row = list?.children[sel] as HTMLElement | undefined
    if (!list || !row) return
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
    const bottom = top + row.offsetHeight
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight
  }, [sel])

  const openRow = async (row: Row) => {
    close()
    const since = inputsSoFar()
    let id = row.cand.docId
    if (id) store.activate(id)
    else if (row.cand.path) id = (await openFiles([row.cand.path]))[0]?.id ?? null
    if (id) void focusOnceReady(id, since)
  }

  // A list that scrolls or changes under a resting pointer makes the browser
  // report the pointer over another row. Only a pointer that moved selects.
  const onPointer = (e: React.MouseEvent) => {
    const last = pointer.current
    pointer.current = { x: e.clientX, y: e.clientY }
    if (!last || (last.x === e.clientX && last.y === e.clientY)) return
    const row = (e.target as Element).closest('.mdr-quickrow')
    if (row) setSel([...row.parentElement!.children].indexOf(row))
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (rows.length === 0) return
      setSel((s) => (e.key === 'ArrowDown' ? s + 1 : s - 1 + rows.length) % rows.length)
    } else if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing) return
      e.preventDefault()
      const row = rows[sel]
      if (row) void openRow(row)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  return (
    <div
      ref={overlayRef}
      className="mdr-overlay"
      onMouseDown={(e) => {
        // or the click takes the keyboard away from the search field
        if (e.target !== inputRef.current) e.preventDefault()
        if (e.target === e.currentTarget) close()
      }}
      onMouseMove={onPointer}
    >
      <div className="mdr-quickopen" role="dialog" aria-label="快速打开">
        <div className="mdr-quickopen-field">
          <Icon name="search" />
          <input
            ref={inputRef}
            className="mdr-quickopen-input"
            placeholder="按文件名查找"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
        </div>
        <div className="mdr-quickopen-list" ref={listRef}>
          {rows.length === 0 ? (
            <div className="mdr-tree-note mdr-quickopen-empty">
              {query.trim() ? '没有匹配的文件' : '没有最近打开的文件'}
            </div>
          ) : (
            rows.map((r, i) => (
              <div
                key={r.cand.key + '|' + (r.cand.docId ?? '')}
                className={i === sel ? 'mdr-quickrow sel' : 'mdr-quickrow'}
                onClick={() => void openRow(r)}
              >
                <Icon name="file" />
                <div className="mdr-quickrow-name">{marked(r.cand.name, r.positions)}</div>
                <div className="mdr-quickrow-dir">
                  <span>{marked(r.dir, r.dirPositions)}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
