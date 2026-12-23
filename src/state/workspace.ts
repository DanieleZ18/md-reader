import type { DirEntry, FileApi, TreeFile } from '../platform/files'
import type { DocsSnapshot } from './documents'
import { baseName, dirName, dirPrefix, driveOf, fixDrive, pathKey } from '../lib/paths'

export interface WorkspaceRoot {
  path: string
  /** single = only the root level is shown, set when a lone file was opened */
  single: boolean
}

export type DirState = DirEntry[] | 'loading' | 'error'

interface DirSlot {
  path: string
  state: DirState
  /** number of the listing this state came from, see `listings` */
  asked: number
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
        const s = JSON.parse(raw)
        if (s?.v !== 1) return null
        const isText = (x: unknown): x is string => typeof x === 'string'
        const texts = (x: unknown) => (Array.isArray(x) ? x.filter(isText) : [])
        // whatever is damaged is left out: an error here would come back at every start
        return {
          v: 1,
          root: isText(s.root?.path) ? { path: s.root.path, single: s.root.single === true } : null,
          current: isText(s.current) ? s.current : null,
          recents: texts(s.recents),
          expanded: texts(s.expanded),
        }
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
  /**
   * Startup is done with the session that loadSession returned: its folder
   * and document are open, or could not be opened. Until then a save keeps
   * the loaded values for whatever is not known yet, and afterwards for what
   * is on a drive that is not there.
   */
  restored(): void
  saveSessionNow(): void
  validateRecents(): Promise<void>
}

const entriesEqual = (a: DirEntry[], b: DirEntry[]) =>
  a.length === b.length && a.every((e, i) => e.name === b[i].name && e.isDir === b[i].isDir)

/** earlier versions saved the bare drive as root of a file in a drive root */
const fixSession = (s: Session): Session => {
  const recents = new Map<string, string>()
  for (const p of s.recents.map(fixDrive)) {
    if (!recents.has(pathKey(p))) recents.set(pathKey(p), p)
  }
  return {
    ...s,
    root: s.root && { ...s.root, path: fixDrive(s.root.path) },
    current: s.current && fixDrive(s.current),
    recents: [...recents.values()].slice(0, 50),
    expanded: s.expanded.map(fixDrive),
  }
}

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
  /** the loaded session until restored(), then what is left of it out of reach */
  let restoring: Session | null = null
  /** the root is only the folder of the first file that was viewed */
  let autoRoot = false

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

  const sessionData = (): Session => {
    // A slow drive can hold up the saved folder for a long time, and one that
    // is not there may be back tomorrow, so do not forget it yet.
    const keepRoot = snap.root === null || autoRoot ? restoring?.root : null
    return {
      v: 1,
      root: keepRoot ?? snap.root,
      current: getCurrent() ?? restoring?.current ?? null,
      recents: [...snap.recents],
      expanded: keepRoot ? restoring!.expanded : [...snap.expanded.values()],
    }
  }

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
      const { scanned } = snap
      const same = scanned.length === files2.length && scanned.every((f, i) => f.path === files2[i].path)
      if (!same) patch({ scanned: files2 })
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

  // Listings of one folder can overlap (loading, refreshing, expanding again)
  // and end in any order. The one that was started last counts.
  let listings = 0

  /** enters a finished listing; says nothing when it brings nothing new */
  const applyListing = (dir: string, asked: number, state: DirState) => {
    const key = pathKey(dir)
    const cur = snap.dirs.get(key)
    if (cur && cur.asked > asked) return
    const same =
      cur !== undefined &&
      !cur.pending &&
      (cur.state === state ||
        (Array.isArray(cur.state) && Array.isArray(state) && entriesEqual(cur.state, state)))
    if (same) {
      cur.asked = asked // still the newest: an older one must not follow it
      return
    }
    patch({ dirs: new Map(snap.dirs).set(key, { path: dir, state, asked }) })
  }

  /** each folder as soon as it answers: one that never does holds up no other */
  const relist = (dirs: string[]) => {
    const root = snap.root
    return Promise.all(
      dirs.map(async (dir) => {
        const asked = ++listings
        const state = await listDir(dir).catch((): DirState => 'error')
        if (snap.root === root) applyListing(dir, asked, state)
      }),
    )
  }

  const children = (dir: string): Promise<DirEntry[]> => {
    const root = snap.root
    const key = pathKey(dir)
    const slot = snap.dirs.get(key)
    if (slot?.pending) return slot.pending
    if (slot) return Promise.resolve(slot.state === 'error' || slot.state === 'loading' ? [] : slot.state)
    const next = new Map(snap.dirs)
    const asked = ++listings
    const pending = (async () => {
      const state = await listDir(dir).catch((): DirState => 'error')
      if (snap.root !== root) return []
      applyListing(dir, asked, state)
      return Array.isArray(state) ? state : []
    })()
    const slot2: DirSlot = { path: dir, state: 'loading', asked, pending }
    next.set(key, slot2)
    patch({ dirs: next })
    return pending
  }

  const expandedBelow = (dir: string): string[] => {
    const prefix = dirPrefix(dir)
    return [...snap.expanded].filter(([k]) => k.startsWith(prefix)).map(([, p]) => p)
  }

  const kickDirTree = (dir: string) => {
    void children(dir)
    for (const p of expandedBelow(dir)) void children(p)
  }

  const openFolder = async (path: string, opts?: { single?: boolean; expanded?: string[] }) => {
    const root: WorkspaceRoot = { path, single: opts?.single ?? false }
    const prefix = dirPrefix(path)
    const expanded = new Map<string, string>()
    for (const p of opts?.expanded ?? []) {
      const k = pathKey(p)
      // only directories under the new root are restorable
      if (k === pathKey(path) || k.startsWith(prefix)) expanded.set(k, p)
    }
    autoRoot = false
    patch({ root, expanded: new Map(expanded), dirs: new Map(), scanned: [] })
    kickDirTree(path)
    void rescan(path)
  }

  const noteFileViewed = (path: string) => {
    const key = pathKey(path)
    const recents = [path, ...snap.recents.filter((p) => pathKey(p) !== key)].slice(0, 50)
    if (!snap.root) {
      const root: WorkspaceRoot = { path: dirName(path), single: true }
      autoRoot = true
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
      // Files may have come or gone while it was closed. What was listed
      // before stays on screen until the answer is there.
      const shown = [dir, ...expandedBelow(dir)]
      for (const d of shown) if (!snap.dirs.has(pathKey(d))) void children(d)
      void relist(shown.filter((d) => !snap.dirs.get(pathKey(d))?.pending))
    }
  }

  const refresh = async () => {
    const root = snap.root
    if (!root) return
    const paths = new Map(snap.expanded)
    paths.set(pathKey(root.path), root.path)
    void rescan(root.path)
    await relist([...paths.values()])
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
    const rootKey = snap.root && pathKey(snap.root.path)
    for (const [key, slot] of snap.dirs) {
      // the listing of a collapsed folder is not kept up to date
      if (!Array.isArray(slot.state) || (key !== rootKey && !snap.expanded.has(key))) continue
      for (const e of slot.state) {
        if (!e.isDir) pushFile(e.path)
      }
    }
    return out
  }

  const loadSession = () => {
    const s = session.load()
    if (!s) return null
    restoring = fixSession(s)
    patch({ recents: restoring.recents })
    return restoring
  }

  /** drive → whether it is not there; asked once, at startup */
  const drives = new Map<string, Promise<boolean>>()

  /** The files of a drive that is not there are missing too, but not deleted. */
  const outOfReach = (path: string) => {
    const drive = driveOf(path)
    const key = pathKey(drive)
    if (!drives.has(key)) {
      drives.set(key, files.pathKind(drive).then((kind) => kind === null, () => true))
    }
    return drives.get(key)!
  }

  const restored = () => {
    const s = restoring
    if (!s) return
    // only what did not open; the answer can take as long as the first one
    const root = snap.root === null || autoRoot ? s.root : null
    const current = getCurrent() === null ? s.current : null
    void Promise.all([
      root !== null && outOfReach(root.path),
      current !== null && outOfReach(current),
    ]).then(([keepRoot, keepCurrent]) => {
      restoring =
        keepRoot || keepCurrent
          ? { ...s, root: keepRoot ? root : null, current: keepCurrent ? current : null }
          : null
      persist()
    })
  }

  const validateRecents = async () => {
    const missing = new Set<string>()
    await Promise.all(
      snap.recents.map(async (p) => {
        const stamp = await files.statFile(p).catch(() => undefined)
        if (stamp === null && !(await outOfReach(p))) missing.add(pathKey(p))
      }),
    )
    // files opened while this was waiting are in the list by now
    const recents = snap.recents.filter((p) => !missing.has(pathKey(p)))
    if (recents.length !== snap.recents.length) patch({ recents })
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
    restored,
    saveSessionNow,
    validateRecents,
  }
}
