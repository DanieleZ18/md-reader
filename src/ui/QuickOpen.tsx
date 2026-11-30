import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ui, useWorkspace } from '../state/ui'
import { fuzzyMatch } from '../lib/fuzzy'
import { dirName, pathKey } from '../lib/paths'
import { reportOpenResult } from './actions'
import type { Candidate } from '../state/workspace'
import type { DocumentStore } from '../state/documents'

const LIMIT = 50

interface Row {
  cand: Candidate
  positions: number[]
}

function relDir(path: string, root: string | null): string {
  const dir = dirName(path)
  if (root) {
    const flat = (p: string) => p.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')
    if (flat(dir) === flat(root)) return '.'
    const prefix = flat(root) + '/'
    if (flat(dir).startsWith(prefix)) return dir.slice(root.replace(/[\\/]+$/, '').length + 1)
  }
  return dir
}

function close() {
  ui.set({ quickOpen: false })
  ui.editor()?.view().focus()
}

export function QuickOpen({ store }: { store: DocumentStore }) {
  const snap = useWorkspace()
  const ws = ui.get().workspace
  const [query, setQuery] = useState('')
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    setQuery('')
    setSel(0)
    inputRef.current?.focus()
  }, [])

  const rows = useMemo<Row[]>(() => {
    const cands = ws ? ws.candidates(store.snapshot()) : []
    if (!query.trim()) {
      const byKey = new Map(cands.map((c) => [c.key, c]))
      const out: Row[] = []
      for (const p of snap.recents) {
        const c = byKey.get(`p:${pathKey(p)}`)
        if (c) out.push({ cand: c, positions: [] })
      }
      for (const c of cands) {
        if (c.docId && !snap.recents.some((p) => `p:${pathKey(p)}` === c.key))
          out.push({ cand: c, positions: [] })
      }
      return out.slice(0, LIMIT)
    }
    const recency = new Map<string, number>(
      snap.recents.map((p, i) => [`p:${pathKey(p)}`, i] as const),
    )
    const scored: { r: Row; score: number; rec: number }[] = []
    for (const c of cands) {
      const m = fuzzyMatch(query, c.name)
      if (!m) continue
      scored.push({
        r: { cand: c, positions: m.positions },
        score: m.score,
        rec: recency.get(c.key) ?? Number.MAX_SAFE_INTEGER,
      })
    }
    scored.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.rec - b.rec,
    )
    return scored.slice(0, LIMIT).map((x) => x.r)
  }, [ws, snap, query, store])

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

  const openRow = (row: Row) => {
    close()
    if (row.cand.docId) {
      store.activate(row.cand.docId)
    } else if (row.cand.path) {
      void store.open(row.cand.path).then(reportOpenResult)
    }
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
      if (row) openRow(row)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }

  const rootPath = snap.root?.path ?? null

  return (
    <div
      className="mdr-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="mdr-quickopen" role="dialog" aria-label="快速打开">
        <input
          ref={inputRef}
          className="mdr-quickopen-input"
          placeholder="按文件名查找"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKey}
        />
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
                onMouseEnter={() => setSel(i)}
                onClick={() => openRow(r)}
              >
                <div className="mdr-quickrow-name">
                  {r.positions.length === 0
                    ? r.cand.name
                    : r.cand.name.split('').map((ch, j) =>
                        r.positions.includes(j) ? <b key={j}>{ch}</b> : ch,
                      )}
                </div>
                <div className="mdr-quickrow-dir">
                  {r.cand.docId && !r.cand.path
                    ? '未保存'
                    : r.cand.path
                      ? relDir(r.cand.path, rootPath)
                      : r.cand.dir}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
