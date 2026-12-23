import { describe, expect, test } from 'vitest'
import type { DirEntry, FileApi, PathKind, TreeFile } from '../platform/files'
import type { DocsSnapshot } from './documents'
import {
  createWorkspace,
  localStorageSession,
  nullSession,
  type Session,
  type SessionStore,
  type Workspace,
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

  test('a file in a drive root gives the drive root as folder', async () => {
    const files = seeded()
    files.put('D:\\x.md')
    const ws = createWorkspace(files, nullSession, () => null)
    ws.noteFileViewed('D:\\x.md')
    await tickN(3)
    expect(ws.snapshot().root).toEqual({ path: 'D:\\', single: true })
    expect((await ws.children('D:\\')).map((e) => e.path)).toEqual(['D:\\x.md'])
  })

  test('expanded folders below a drive root are restored', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\', { expanded: ['D:\\ws', 'E:\\ws'] })
    await tickN(3)
    expect([...ws.snapshot().expanded.values()]).toEqual(['D:\\ws'])
    expect(files.listCalls).toEqual(['D:\\', 'D:\\ws'])
  })

  test('a session with a bare drive, saved by an earlier version, is repaired', () => {
    const session = new FakeSession()
    session.data = {
      v: 1,
      root: { path: 'E:', single: true },
      current: 'E:notes.md',
      recents: ['E:notes.md', 'E:\\notes.md', 'D:\\a.md'],
      expanded: ['E:sub'],
    }
    const ws = createWorkspace(seeded(), session, () => null)
    expect(ws.loadSession()).toEqual({
      v: 1,
      root: { path: 'E:\\', single: true },
      current: 'E:\\notes.md',
      recents: ['E:\\notes.md', 'D:\\a.md'],
      expanded: ['E:\\sub'],
    })
    expect(ws.snapshot().recents).toEqual(['E:\\notes.md', 'D:\\a.md'])
  })

  const names = (ws: Workspace, key: string) => {
    const state = ws.snapshot().dirs.get(key)?.state
    return Array.isArray(state) ? state.map((e) => e.name) : state
  }

  test('expanding a folder again lists it again and shows the old rows until then', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    ws.toggle('D:\\ws\\sub')
    ws.toggle('D:\\ws\\sub\\deep')
    await tickN(3)
    ws.toggle('D:\\ws\\sub')
    files.put('D:\\ws\\sub\\new.md')
    files.remove('D:\\ws\\sub\\c.md')
    files.put('D:\\ws\\sub\\deep\\e.md')
    ws.toggle('D:\\ws\\sub')
    expect(names(ws, 'd:\\ws\\sub')).toEqual(['deep', 'c.md'])
    await tickN(3)
    expect(names(ws, 'd:\\ws\\sub')).toEqual(['deep', 'new.md'])
    // still open inside it, so it came back into view too
    expect(names(ws, 'd:\\ws\\sub\\deep')).toEqual(['d.md', 'e.md'])
  })

  test('a listing that brought nothing new still counts as the newest', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    await tickN(3)
    const before = names(ws, 'd:\\ws')
    const list = files.listMarkdownDir.bind(files)
    let release = () => {}
    files.listMarkdownDir = async (path) => {
      const entries = await list(path)
      return [...entries, { name: 'gone.md', path: 'D:\\ws\\gone.md', isDir: false }].concat(
        await new Promise<[]>((r) => (release = () => r([]))),
      )
    }
    const slow = ws.refresh()
    await tickN(2)
    files.listMarkdownDir = list
    void ws.refresh() // the file is gone again: the same as at the start
    await tickN(3)
    release()
    await slow
    expect(names(ws, 'd:\\ws')).toEqual(before)
  })

  test('a slow refresh does not overwrite what was listed after it began', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    ws.toggle('D:\\ws\\sub')
    await tickN(3)
    const list = files.listMarkdownDir.bind(files)
    const held: (() => void)[] = []
    files.listMarkdownDir = async (path) => {
      const entries = await list(path)
      await new Promise<void>((r) => held.push(r))
      return entries
    }
    files.put('D:\\ws\\root-new.md')
    const refreshed = ws.refresh()
    await tickN(2)
    files.listMarkdownDir = list
    // meanwhile: one folder is opened for the first time, another one again
    ws.toggle('D:\\ws\\sub\\deep')
    files.put('D:\\ws\\sub\\later.md')
    ws.toggle('D:\\ws\\sub')
    ws.toggle('D:\\ws\\sub')
    await tickN(3)
    held.forEach((r) => r())
    await refreshed
    expect(names(ws, 'd:\\ws\\sub\\deep')).toEqual(['d.md'])
    expect(names(ws, 'd:\\ws\\sub')).toContain('later.md')
    expect(names(ws, 'd:\\ws')).toContain('root-new.md')
  })

  test('a folder that does not answer leaves the rest of the tree and the scan fresh', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    ws.toggle('D:\\ws\\sub')
    ws.toggle('D:\\ws\\sub\\deep')
    await tickN(3)
    const list = files.listMarkdownDir.bind(files)
    files.listMarkdownDir = (p) => (p.endsWith('deep') ? new Promise(() => {}) : list(p))
    files.put('D:\\ws\\top.md')
    files.put('D:\\ws\\sub\\new.md')
    void ws.refresh()
    await tickN(3)
    expect(names(ws, 'd:\\ws')).toContain('top.md')
    expect(names(ws, 'd:\\ws\\sub')).toContain('new.md')
    expect(names(ws, 'd:\\ws\\sub\\deep')).toEqual(['d.md'])
    expect(ws.snapshot().scanned.map((f) => f.name)).toContain('new.md')
  })

  test('a collapsed folder that was renamed is offered under its new name only', async () => {
    const files = seeded()
    const ws = createWorkspace(files, nullSession, () => null)
    await ws.openFolder('D:\\ws')
    ws.toggle('D:\\ws\\sub')
    await tickN(3)
    ws.toggle('D:\\ws\\sub')
    files.remove('D:\\ws\\sub\\c.md')
    files.remove('D:\\ws\\sub\\deep\\d.md')
    files.put('D:\\ws\\renamed\\c.md')
    await ws.refresh()
    await tickN(3)
    const paths = ws.candidates({ docs: [], currentId: null }).map((c) => c.path)
    expect(paths.sort()).toEqual(['D:\\ws\\a.md', 'D:\\ws\\b.md', 'D:\\ws\\renamed\\c.md'])
  })

  test('a file opened while the recent files are checked stays in the list', async () => {
    const files = seeded()
    const session = new FakeSession()
    session.data = {
      v: 1,
      root: null,
      current: null,
      recents: ['D:\\gone.md', 'D:\\ws\\a.md'],
      expanded: [],
    }
    const ws = createWorkspace(files, session, () => null)
    ws.loadSession()
    const check = ws.validateRecents()
    ws.noteFileViewed('D:\\ws\\b.md')
    await check
    expect(ws.snapshot().recents).toEqual(['D:\\ws\\b.md', 'D:\\ws\\a.md'])
  })

  describe('while the saved session is being restored', () => {
    const saved = (): Session => ({
      v: 1,
      root: { path: 'D:\\ws', single: false },
      current: 'D:\\ws\\a.md',
      recents: ['D:\\ws\\a.md'],
      expanded: ['D:\\ws\\sub'],
    })
    const start = () => {
      const session = new FakeSession()
      session.data = saved()
      const cur = { path: null as string | null }
      const ws = createWorkspace(seeded(), session, () => cur.path)
      ws.loadSession()
      return { session, ws, cur }
    }

    test('a save keeps the folder and document that are not open yet', async () => {
      const { session, ws, cur } = start()
      await new Promise((r) => setTimeout(r, 400))
      expect(session.saves.length).toBe(1)
      expect(session.data).toEqual(saved())

      // a document opened first brings its own folder along, which is no choice
      cur.path = 'D:\\other\\x.md'
      ws.noteFileViewed(cur.path)
      expect(ws.snapshot().root).toEqual({ path: 'D:\\other', single: true })
      ws.saveSessionNow()
      expect(session.data).toEqual({
        ...saved(),
        current: 'D:\\other\\x.md',
        recents: ['D:\\other\\x.md', 'D:\\ws\\a.md'],
      })
    })

    test('a folder the user opens replaces the saved one at once', async () => {
      const { session, ws } = start()
      await ws.openFolder('D:\\other')
      ws.saveSessionNow()
      expect(session.data!.root).toEqual({ path: 'D:\\other', single: false })
      expect(session.data!.expanded).toEqual([])
    })

    test('afterwards what could not be restored is dropped', async () => {
      const { session, ws } = start()
      ws.restored()
      await new Promise((r) => setTimeout(r, 400))
      expect(session.data).toEqual({ ...saved(), root: null, current: null, expanded: [] })
    })

    test.each(['nothing', 'an error'])(
      'what is on a drive that is away is kept, a file deleted elsewhere is not: %s for an answer',
      async (answer) => {
        const files = seeded()
        if (answer === 'an error') {
          files.statFile = async (p) => {
            if (p.startsWith('E:')) throw new Error('os error 21')
            return files.files.get(p) ?? null
          }
          const kind = files.pathKind.bind(files)
          files.pathKind = async (p) => {
            if (p.startsWith('E:')) throw new Error('os error 21')
            return kind(p)
          }
        }
        const session = new FakeSession()
        const away: Session = {
          v: 1,
          root: { path: 'E:\\notes', single: false },
          current: 'E:\\notes\\a.md',
          recents: ['E:\\notes\\a.md', 'D:\\gone.md', 'D:\\ws\\a.md', '\\\\nas\\docs\\n.md'],
          expanded: ['E:\\notes\\sub'],
        }
        session.data = away
        const cur = { path: null as string | null }
        const ws = createWorkspace(files, session, () => cur.path)
        ws.loadSession()
        ws.restored()
        await ws.validateRecents()
        await new Promise((r) => setTimeout(r, 400))
        const kept = { ...away, recents: away.recents.filter((p) => p !== 'D:\\gone.md') }
        expect(session.data).toEqual(kept)

        // the folder of a file that is viewed meanwhile does not take its place
        cur.path = 'D:\\other\\x.md'
        ws.noteFileViewed(cur.path)
        ws.saveSessionNow()
        expect(session.data).toMatchObject({ root: away.root, expanded: away.expanded, current: cur.path })
        await ws.openFolder('D:\\ws')
        ws.saveSessionNow()
        expect(session.data).toMatchObject({ root: { path: 'D:\\ws' }, expanded: [] })
      },
    )

    test('the drive is asked for only when something on it was not there, and once', async () => {
      const { ws, files } = (() => {
        const files = seeded()
        const session = new FakeSession()
        session.data = { ...saved(), recents: ['D:\\ws\\a.md', 'E:\\1.md', 'e:/2.md', 'D:\\ws\\b.md'] }
        return { ws: createWorkspace(files, session, () => 'D:\\ws\\a.md'), files }
      })()
      const asked: string[] = []
      files.pathKind = async (p) => {
        asked.push(p)
        return null
      }
      ws.loadSession()
      await ws.openFolder('D:\\ws')
      ws.restored()
      await ws.validateRecents()
      expect(asked).toEqual(['E:\\'])
      expect(ws.snapshot().recents.length).toBe(4)
    })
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
    // a damaged part is dropped, the rest is used
    const good = { v: 1, root: { path: 'D:\\ws', single: true }, current: 'D:\\ws\\a.md', recents: ['a'], expanded: ['b'] }
    const load = (part: object) => {
      map.set(key, JSON.stringify({ ...good, ...part }))
      return localStorageSession(key, kv).load()
    }
    expect(load({})).toEqual(good)
    for (const root of [{}, 'D:', { path: 5 }]) expect(load({ root })).toEqual({ ...good, root: null })
    expect(load({ current: 5 })).toEqual({ ...good, current: null })
    expect(load({ recents: [null, 'a', {}] })).toEqual(good)
    expect(load({ expanded: 'b' })).toEqual({ ...good, expanded: [] })
  })

  test('nullSession reads and writes nothing', () => {
    expect(nullSession.load()).toBeNull()
    nullSession.save({ v: 1, root: null, current: null, recents: [], expanded: [] })
    expect(nullSession.load()).toBeNull()
  })
})
