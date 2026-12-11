import type { DirEntry, FileApi, TreeFile } from '../platform/files'
import type { DocsSnapshot } from './documents'
import { baseName, dirName, pathKey } from '../lib/paths'

export interface WorkspaceRoot {
  path: string
  /** single = only the root level is shown, set when a lone file was opened */
  single: boolean
}

export type DirState = DirEntry[] | 'loading' | 'error'

interface DirSlot {
  path: string
  state: DirState
  pending?: Promise<DirEntry[]>
}

export interface WorkspaceSnapshot {
  root: WorkspaceRoot | null
  /** pathKey → original path, kept for listing and session restore */
  expanded: ReadonlyMap<string, string>
  /** pathKey → slot */
  dirs: ReadonlyMap<string, DirSlot>
  recents: readonly string[]
  scanned: readonly TreeFile[]
}

export interface Candidate {
  key: string
  name: string
  path: string | null
  docId: string | null
  dir: string
}

export interface Session {
  v: 1
  root: WorkspaceRoot | null
  current: string | null
  recents: string[]
  expanded: string[]
}

export interface SessionStore {
  load(): Session | null
  save(s: Session): void
}

interface KeyValueStore {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}

export function localStorageSession(
  key: string,
  store?: KeyValueStore,
): SessionStore {
  const kv =
    store ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
  if (!kv) return nullSession
  return {
    load() {
      try {
        const raw = kv.getItem(key)
        if (!raw) return null
        const s = JSON.parse(raw) as Session
        if (s?.v !== 1 || !Array.isArray(s.recents) || !Array.isArray(s.expanded)) return null
        return s
      } catch {
        return null
      }
    },
    save(s) {
      try {
        kv.setItem(key, JSON.stringify(s))
      } catch {
        // quota or private mode — a lost session is not fatal
      }
    },
  }
}

/** reads and writes nothing — for harnesses that must not touch user state */
export const nullSession: SessionStore = {
  load: () => null,
  save: () => {},
}

const TREE_MAX_FILES = 5000
const TREE_MAX_DEPTH = 8
/** directories read per scan; bounds the walk of a root with few Markdown files */
const TREE_MAX_DIRS = 20000

export interface Workspace {
  subscribe(cb: () => void): () => void
  snapshot(): WorkspaceSnapshot
  openFolder(path: string, opts?: { single?: boolean; expanded?: string[] }): Promise<void>
  noteFileViewed(path: string): void
  toggle(dir: string): void
  children(dir: string): Promise<DirEntry[]>
  refresh(): Promise<void>
  candidates(docs: DocsSnapshot): Candidate[]
  loadSession(): Session | null
  saveSessionNow(): void
  validateRecents(): Promise<void>
}

const entriesEqual = (a: DirEntry[], b: DirEntry[]) =>
  a.length === b.length && a.every((e, i) => e.name === b[i].name && e.isDir === b[i].isDir)

export function createWorkspace(
  files: FileApi,
  session: SessionStore,
  getCurrent: () => string | null,
): Workspace {
  let snap: WorkspaceSnapshot = {
    root: null,
    expanded: new Map(),
    dirs: new Map(),
    recents: [],
    scanned: [],
  }
  const listeners = new Set<() => void>()
  let saveTimer: ReturnType<typeof setTimeout> | undefined

  const persist = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveSessionNow(), 300)
  }

  const emit = () => {
    listeners.forEach((l) => l())
    persist()
  }

  const patch = (p: Partial<WorkspaceSnapshot>) => {
    snap = { ...snap, ...p }
    emit()
  }

  const sessionData = (): Session => ({
    v: 1,
    root: snap.root,
    current: getCurrent(),
    recents: [...snap.recents],
    expanded: [...snap.expanded.values()],
  })

  const saveSessionNow = () => {
    clearTimeout(saveTimer)
    session.save(sessionData())
  }

  // One scan per root at a time: a big folder takes seconds to walk, and the
  // window regaining focus asks again every few seconds. A request that
  // arrives during a scan runs once after it.
  let scan: { key: string; again: boolean } | null = null

  const rescan = async (rootPath: string) => {
    const key = pathKey(rootPath)
    if (scan?.key === key) {
      scan.again = true
      return
    }
    const mine = (scan = { key, again: false })
    const files2 = await files
      .listMarkdownTree(rootPath, TREE_MAX_FILES, TREE_MAX_DEPTH, TREE_MAX_DIRS)
      .catch(() => [])
    if (scan !== mine) return
    scan = null
    // drop the result if the root changed while scanning
    if (snap.root && pathKey(snap.root.path) === key) {
      patch({ scanned: files2 })
      if (mine.again) void rescan(rootPath)
    }
  }

  const listDir = async (dir: string): Promise<DirEntry[]> => {
    const root = snap.root
    const key = pathKey(dir)
    if (root?.single && key !== pathKey(root.path)) return []
    const entries = await files.listMarkdownDir(dir)
    if (root?.single && key === pathKey(root.path)) {
      return entries.filter((e) => !e.isDir)
    }
    return entries
  }

  const children = (dir: string): Promise<DirEntry[]> => {
    const root = snap.root
    const key = pathKey(dir)
    const slot = snap.dirs.get(key)
    if (slot?.pending) return slot.pending
    if (slot) return Promise.resolve(slot.state === 'error' || slot.state === 'loading' ? [] : slot.state)
    const next = new Map(snap.dirs)
    const pending = (async () => {
      try {
        const entries = await listDir(dir)
        if (snap.root !== root) return []
        const m = new Map(snap.dirs)
        m.set(key, { path: dir, state: entries })
        patch({ dirs: m })
        return entries
      } catch {
        if (snap.root !== root) return []
        const m = new Map(snap.dirs)
        m.set(key, { path: dir, state: 'error' })
        patch({ dirs: m })
        return []
      }
    })()
    const slot2: DirSlot = { path: dir, state: 'loading', pending }
    next.set(key, slot2)
    patch({ dirs: next })
    return pending
  }

  const kickDirTree = (dir: string) => {
    void children(dir)
    for (const [, p] of snap.expanded) {
      const pk = pathKey(p)
      if (pk.startsWith(pathKey(dir) + '\\')) void children(p)
    }
  }

  const openFolder = async (path: string, opts?: { single?: boolean; expanded?: string[] }) => {
    const root: WorkspaceRoot = { path, single: opts?.single ?? false }
    const rootKey = pathKey(path) + '\\'
    const expanded = new Map<string, string>()
    for (const p of opts?.expanded ?? []) {
      const k = pathKey(p)
      // only directories under the new root are restorable
      if (k === pathKey(path) || k.startsWith(rootKey)) expanded.set(k, p)
    }
    patch({ root, expanded: new Map(expanded), dirs: new Map(), scanned: [] })
    kickDirTree(path)
    void rescan(path)
  }

  const noteFileViewed = (path: string) => {
    const key = pathKey(path)
    const recents = [path, ...snap.recents.filter((p) => pathKey(p) !== key)].slice(0, 50)
    if (!snap.root) {
      const root: WorkspaceRoot = { path: dirName(path), single: true }
      patch({ recents, root, expanded: new Map(), dirs: new Map(), scanned: [] })
      void children(root.path)
      void rescan(root.path)
    } else {
      patch({ recents })
    }
  }

  const toggle = (dir: string) => {
    const key = pathKey(dir)
    const expanded = new Map(snap.expanded)
    if (expanded.delete(key)) {
      patch({ expanded })
    } else {
      expanded.set(key, dir)
      patch({ expanded })
      void children(dir)
    }
  }

  const refresh = async () => {
    const root = snap.root
    if (!root) return
    const keys = [pathKey(root.path), ...snap.expanded.keys()]
    const paths = new Map(snap.expanded)
    paths.set(pathKey(root.path), root.path)
    const next = new Map(snap.dirs)
    let changed = false
    await Promise.all(
      [...keys].map(async (key) => {
        const dir = paths.get(key)
        if (!dir) return
        try {
          const entries = await listDir(dir)
          const cur = next.get(key)
          if (!cur || !Array.isArray(cur.state) || !entriesEqual(cur.state, entries)) {
            next.set(key, { path: dir, state: entries })
            changed = true
          }
        } catch {
          const cur = next.get(key)
          if (cur?.state !== 'error') {
            next.set(key, { path: dir, state: 'error' })
            changed = true
          }
        }
      }),
    )
    if (snap.root !== root) return
    if (changed) patch({ dirs: next })
    void rescan(root.path)
  }

  const candidates = (docs: DocsSnapshot): Candidate[] => {
    const out: Candidate[] = []
    const seen = new Set<string>()
    for (const d of docs.docs) {
      const key = d.path ? `p:${pathKey(d.path)}` : `d:${d.id}`
      seen.add(key)
      out.push({
        key,
        name: d.name,
        path: d.path,
        docId: d.id,
        dir: d.path ? dirName(d.path) : '',
      })
    }
    const pushFile = (p: string) => {
      const key = `p:${pathKey(p)}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ key, name: baseName(p), path: p, docId: null, dir: dirName(p) })
    }
    for (const p of snap.recents) pushFile(p)
    for (const f of snap.scanned) pushFile(f.path)
    for (const slot of snap.dirs.values()) {
      if (!Array.isArray(slot.state)) continue
      for (const e of slot.state) {
        if (!e.isDir) pushFile(e.path)
      }
    }
    return out
  }

  const loadSession = () => {
    const s = session.load()
    if (!s) return null
    patch({ recents: s.recents.slice(0, 50) })
    return s
  }

  const validateRecents = async () => {
    const missing = await Promise.all(
      snap.recents.map(async (p) => ({ p, ok: (await files.statFile(p).catch(() => null)) !== null })),
    )
    const keep = missing.filter((m) => m.ok).map((m) => m.p)
    if (keep.length !== snap.recents.length) patch({ recents: keep })
  }

  return {
    subscribe(cb) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    snapshot: () => snap,
    openFolder,
    noteFileViewed,
    toggle,
    children,
    refresh,
    candidates,
    loadSession,
    saveSessionNow,
    validateRecents,
  }
}
