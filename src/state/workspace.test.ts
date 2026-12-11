import { describe, expect, test } from 'vitest'
import type { DirEntry, FileApi, PathKind, TreeFile } from '../platform/files'
import type { DocsSnapshot } from './documents'
import {
  createWorkspace,
  localStorageSession,
  nullSession,
  type Session,
  type SessionStore,
} from './workspace'

const SKIP_DIRS = ['.git', 'node_modules', 'target', 'dist']
const isMd = (n: string) => /\.(md|markdown)$/i.test(n)

/** MemoryFiles variant with real directory listing from the file map. */
class FakeFiles implements FileApi {
  files = new Map<string, { mtimeMs: number; size: number }>()
  listCalls: string[] = []
  treeCalls = 0

  put(path: string) {
    this.files.set(path, { mtimeMs: 1, size: 1 })
  }
  remove(path: string) {
    this.files.delete(path)
  }

  private rel(path: string, dir: string): string | null {
    const d = dir.replace(/[/\\]+$/, '')
    for (const sep of ['\\', '/']) {
      if (path.startsWith(d + sep)) return path.slice(d.length + 1)
    }
    return null
  }

  async readFile(): Promise<{ bytes: Uint8Array; mtimeMs: number; size: number }> {
    throw new Error('not needed')
  }
  async statFile(path: string) {
    return this.files.get(path) ?? null
  }
  async writeFileAtomic() {
    return { mtimeMs: 1, size: 1 }
  }
  async writeFileIfUnchanged() {
    return { mtimeMs: 1, size: 1 }
  }
  async listMarkdownDir(path: string): Promise<DirEntry[]> {
    this.listCalls.push(path)
    const entries = new Map<string, DirEntry>()
    for (const p of this.files.keys()) {
      const rel = this.rel(p, path)
      if (rel === null) continue
      const segs = rel.split(/[\\/]/)
      if (segs.length === 1) {
        if (isMd(segs[0])) entries.set(p, { name: segs[0], path: p, isDir: false })
      } else {
        const d = path.replace(/[/\\]+$/, '')
        const dirPath = p.slice(0, d.length + 1) + segs[0]
        entries.set(dirPath, { name: segs[0], path: dirPath, isDir: true })
      }
    }
    return [...entries.values()].sort(
      (a, b) =>
        Number(b.isDir) - Number(a.isDir) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    )
  }
  async pathKind(path: string): Promise<PathKind> {
    if (this.files.has(path)) return 'file'
    for (const p of this.files.keys()) {
      if (this.rel(p, path) !== null) return 'dir'
    }
    return null
  }
  async listMarkdownTree(path: string, maxFiles: number, maxDepth: number): Promise<TreeFile[]> {
    this.treeCalls++
    const out: TreeFile[] = []
    for (const p of [...this.files.keys()].sort()) {
      const rel = this.rel(p, path)
      if (rel === null) continue
      const segs = rel.split(/[\\/]/)
      if (segs.length > maxDepth) continue
      if (segs.slice(0, -1).some((s) => SKIP_DIRS.includes(s.toLowerCase()))) continue
      if (!isMd(segs[segs.length - 1])) continue
      out.push({ name: segs[segs.length - 1], path: p })
      if (out.length >= maxFiles) break
    }
    return out
  }
  async watchFile() {}
  async unwatchFile() {}
  onFileChanged() {
    return () => {}
  }
  async takeStartupPaths() {
    return []
  }
  onOpenPaths() {
    return () => {}
  }
}

class FakeSession implements SessionStore {
  data: Session | null = null
  saves: Session[] = []
  loads = 0
  load() {
    this.loads++
    return this.data
  }
  save(s: Session) {
    this.saves.push(s)
    this.data = s
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))
const tickN = async (n: number) => {
  for (let i = 0; i < n; i++) await tick()
}

function seeded() {
  const files = new FakeFiles()
  files.put('D:\\ws\\a.md')
  files.put('D:\\ws\\b.md')
  files.put('D:\\ws\\note.txt')
  files.put('D:\\ws\\sub\\c.md')
  files.put('D:\\ws\\sub\\deep\\d.md')
  files.put('D:\\other\\x.md')
  return files
}

describe('workspace', () => {
  test('a late directory listing cannot add old-root files to quick open', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    const list = files.listMarkdownDir.bind(files)
    let release!: () => void
    files.listMarkdownDir = async (path) => {
      if (path === 'D:\\ws') await new Promise<void>((resolve) => { release = resolve })
      return list(path)
    }
    await ws.openFolder('D:\\ws')
    const pending = ws.children('D:\\ws')
    await ws.openFolder('D:\\other')
    await ws.children('D:\\other')
    release()
    await pending
    expect(ws.candidates({ docs: [], currentId: null }).map((c) => c.name)).toEqual(['x.md'])
  })

  test('openFolder sets root, clears caches, lists root', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    await ws.openFolder('D:\\ws')
    await tickN(3)
    expect(ws.snapshot().root).toEqual({ path: 'D:\\ws', single: false })
    const rootEntries = ws.snapshot().dirs.get('d:\\ws')?.state
    expect(Array.isArray(rootEntries)).toBe(true)
    const names = (rootEntries as DirEntry[]).map((e) => e.name)
    expect(names).toEqual(['sub', 'a.md', 'b.md'])

    // change root → caches cleared
    files.put('D:\\other\\y.md')
    await ws.openFolder('D:\\other')
    await tickN(3)
    expect(ws.snapshot().root?.path).toBe('D:\\other')
    expect(ws.snapshot().dirs.has('d:\\ws')).toBe(false)
    const names2 = (ws.snapshot().dirs.get('d:\\other')?.state as DirEntry[]).map((e) => e.name)
    expect(names2).toEqual(['x.md', 'y.md'])
  })

  test('noteFileViewed keeps root when set, creates single root when absent', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    ws.noteFileViewed('D:\\ws\\a.md')
    await tickN(3)
    expect(ws.snapshot().root).toEqual({ path: 'D:\\ws', single: true })

    // with a root in place, a viewed file outside the root does not change it
    await ws.openFolder('D:\\other')
    ws.noteFileViewed('D:\\ws\\a.md')
    expect(ws.snapshot().root?.path).toBe('D:\\other')
    expect(ws.snapshot().recents[0]).toBe('D:\\ws\\a.md')
  })

  test('children lists a directory only once', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    await ws.openFolder('D:\\ws')
    await tickN(3)
    const before = files.listCalls.filter((c) => c === 'D:\\ws').length
    await ws.children('D:\\ws')
    await ws.children('D:\\ws')
    expect(files.listCalls.filter((c) => c === 'D:\\ws').length).toBe(before)
  })

  test('single root gives files only at root and [] elsewhere', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    ws.noteFileViewed('D:\\ws\\a.md')
    await tickN(3)
    const rootEntries = (await ws.children('D:\\ws')).map((e) => e.name)
    expect(rootEntries).toEqual(['a.md', 'b.md'])
    expect(await ws.children('D:\\ws\\sub')).toEqual([])
  })

  test('recents dedupe by path key and cap at 50', () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    ws.noteFileViewed('D:\\ws\\a.md')
    ws.noteFileViewed('d:\\ws\\b.md')
    ws.noteFileViewed('D:/WS/A.MD')
    const recents = ws.snapshot().recents
    expect(recents).toEqual(['D:/WS/A.MD', 'd:\\ws\\b.md'])
    for (let i = 0; i < 60; i++) ws.noteFileViewed(`D:\\ws\\f${i}.md`)
    expect(ws.snapshot().recents.length).toBe(50)
    expect(ws.snapshot().recents[0]).toBe('D:\\ws\\f59.md')
  })

  test('refresh emits only on real changes', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    await ws.openFolder('D:\\ws')
    await tickN(3)
    let emits = 0
    ws.subscribe(() => emits++)
    await ws.refresh()
    expect(emits).toBe(0)
    files.put('D:\\ws\\new.md')
    await ws.refresh()
    expect(emits).toBeGreaterThan(0)
    const names = (ws.snapshot().dirs.get('d:\\ws')?.state as DirEntry[]).map((e) => e.name)
    expect(names).toContain('new.md')
  })

  test('scans of one root never overlap; a request during a scan runs once after it', async () => {
    const files = seeded()
    let calls = 0
    let running = 0
    let maxRunning = 0
    const gates: (() => void)[] = []
    const scan = files.listMarkdownTree.bind(files)
    files.listMarkdownTree = async (...a) => {
      calls++
      running++
      maxRunning = Math.max(maxRunning, running)
      await new Promise<void>((r) => gates.push(r))
      running--
      return scan(...a)
    }
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    await tickN(3)
    expect(calls).toBe(1)
    // the window regains focus twice while the first scan is still running
    await ws.refresh()
    await ws.refresh()
    await tickN(3)
    expect(calls).toBe(1)
    gates.shift()!()
    await tickN(3)
    expect(calls).toBe(2)
    gates.shift()!()
    await tickN(3)
    expect(calls).toBe(2)
    expect(maxRunning).toBe(1)
    expect(ws.snapshot().scanned.length).toBe(4)
  })

  test('session round-trips root, current, recents, expanded', async () => {
    const files = seeded()
    const session = new FakeSession()
    const ws = createWorkspace(files, session, () => 'D:\\ws\\a.md')
    await ws.openFolder('D:\\ws', { expanded: ['D:\\ws\\sub', 'D:\\other\\notunder'] })
    ws.noteFileViewed('D:\\ws\\a.md')
    ws.noteFileViewed('D:\\ws\\b.md')
    ws.saveSessionNow()
    const s = session.data!
    expect(s.root).toEqual({ path: 'D:\\ws', single: false })
    expect(s.current).toBe('D:\\ws\\a.md')
    expect(s.recents).toEqual(['D:\\ws\\b.md', 'D:\\ws\\a.md'])
    // expanded outside the root was dropped on restore
    expect(s.expanded).toEqual(['D:\\ws\\sub'])

    const ws2 = createWorkspace(files, session, () => null)
    const restored = ws2.loadSession()
    expect(restored?.root?.path).toBe('D:\\ws')
    expect(ws2.snapshot().recents).toEqual(['D:\\ws\\b.md', 'D:\\ws\\a.md'])
  })

  test('persist is debounced', async () => {
    const files = seeded()
    const session = new FakeSession()
    const ws = createWorkspace(files, session, () => 'D:\\ws\\a.md')
    ws.noteFileViewed('D:\\ws\\a.md')
    ws.noteFileViewed('D:\\ws\\b.md')
    ws.noteFileViewed('D:\\ws\\a.md')
    await new Promise((r) => setTimeout(r, 400))
    expect(session.saves.length).toBe(1)
    expect(session.data?.recents[0]).toBe('D:\\ws\\a.md')
  })

  test('restore drops missing recents and a missing root is harmless', async () => {
    const files = seeded()
    const session = new FakeSession()
    session.data = {
      v: 1,
      root: { path: 'D:\\gone', single: false },
      current: 'D:\\gone\\old.md',
      recents: ['D:\\gone\\old.md', 'D:\\ws\\a.md'],
      expanded: [],
    }
    const ws = createWorkspace(files, session, () => null)
    const s = ws.loadSession()
    expect(s?.root?.path).toBe('D:\\gone')
    // caller checks the root kind and drops it when gone
    expect(await files.pathKind('D:\\gone')).toBeNull()
    await ws.validateRecents()
    expect(ws.snapshot().recents).toEqual(['D:\\ws\\a.md'])
  })

  test('candidates union: docs, recents, scanned, listed', async () => {
    const files = seeded()
    const ws = createWorkspace(files, new FakeSession(), () => null)
    await ws.openFolder('D:\\ws')
    ws.noteFileViewed('D:\\other\\x.md')
    await tickN(4)
    const docs: DocsSnapshot = {
      docs: [
        {
          id: 'doc1',
          path: 'D:\\ws\\a.md',
          name: 'a.md',
          mode: 'rich',
          dirty: false,
          readOnly: null,
          hasFrontMatter: false,
          loadVersion: 1,
          external: 'none',
          error: null,
          saving: false,
        },
        {
          id: 'doc2',
          path: null,
          name: '未命名',
          mode: 'rich',
          dirty: true,
          readOnly: null,
          hasFrontMatter: false,
          loadVersion: 1,
          external: 'none',
          error: null,
          saving: false,
        },
      ],
      currentId: 'doc1',
    }
    const cands = ws.candidates(docs)
    const names = cands.map((c) => c.name)
    expect(names).toContain('a.md') // open doc
    expect(names).toContain('未命名') // untitled doc
    expect(names).toContain('x.md') // recents
    expect(names).toContain('c.md') // scanned
    expect(names).toContain('d.md') // scanned (deep)
    expect(names).not.toContain('note.txt')
    // open doc wins over the recents entry for the same path
    const aCount = cands.filter((c) => c.name === 'a.md').length
    expect(aCount).toBe(1)
    expect(cands.find((c) => c.name === 'a.md')?.docId).toBe('doc1')
  })

  test('localStorageSession: bad JSON and shape checks', () => {
    const map = new Map<string, string>()
    const kv = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) }
    const key = 'mdr.session.test-bad'
    map.set(key, '{oops')
    expect(localStorageSession(key, kv).load()).toBeNull()
    map.set(key, JSON.stringify({ v: 2 }))
    expect(localStorageSession(key, kv).load()).toBeNull()
    map.set(
      key,
      JSON.stringify({ v: 1, root: null, current: null, recents: ['a'], expanded: [] }),
    )
    expect(localStorageSession(key, kv).load()?.recents).toEqual(['a'])
  })

  test('nullSession reads and writes nothing', () => {
    expect(nullSession.load()).toBeNull()
    nullSession.save({ v: 1, root: null, current: null, recents: [], expanded: [] })
    expect(nullSession.load()).toBeNull()
  })
})
