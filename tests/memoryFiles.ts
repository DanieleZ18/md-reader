import type { DirEntry, FileApi, PathKind, TreeFile } from '../src/platform/files'

const SKIP_DIRS = ['.git', 'node_modules', 'target', 'dist']
const isMd = (name: string) => /\.(md|markdown)$/i.test(name)

function relUnder(path: string, dir: string): string | null {
  const d = dir.replace(/[/\\]+$/, '')
  for (const sep of ['\\', '/']) {
    if (path.startsWith(d + sep)) return path.slice(d.length + 1)
  }
  return null
}

export class MemoryFiles implements FileApi {
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  reads = 0
  writes: { path: string; bytes: Uint8Array }[] = []
  failWrites = false
  /** folders that are gone: a new file cannot be created in them */
  goneDirs: string[] = []
  private clock = 0
  private listeners: ((e: { path: string; kind: 'modified' | 'removed' }) => void)[] = []

  put(path: string, text: string | Uint8Array) {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text
    this.files.set(path, { bytes, mtimeMs: ++this.clock })
  }
  remove(path: string) {
    this.files.delete(path)
  }
  mutate(path: string, text: string | Uint8Array) {
    this.put(path, text)
  }
  emit(path: string, kind: 'modified' | 'removed') {
    this.listeners.forEach((l) => l({ path, kind }))
  }
  text(path: string): string {
    const f = this.files.get(path)
    return f ? new TextDecoder().decode(f.bytes) : ''
  }
  async statFile(path: string) {
    const f = this.files.get(path)
    return f ? { mtimeMs: f.mtimeMs, size: f.bytes.length } : null
  }
  async readFile(path: string) {
    this.reads++
    const f = this.files.get(path)
    if (!f) throw new Error(`file not found: ${path}`)
    return { bytes: f.bytes, mtimeMs: f.mtimeMs, size: f.bytes.length }
  }
  async writeFileAtomic(path: string, bytes: Uint8Array) {
    this.writes.push({ path, bytes })
    if (this.failWrites) throw new Error('io fail')
    if (this.goneDirs.some((d) => relUnder(path, d) !== null)) throw new Error('os error 3')
    this.files.set(path, { bytes, mtimeMs: ++this.clock })
    return { mtimeMs: this.clock, size: bytes.length }
  }
  async writeFileIfUnchanged(
    path: string,
    bytes: Uint8Array,
    expect: { mtimeMs: number; size: number } | null,
  ) {
    const f = this.files.get(path)
    if (!f && expect) return { conflict: 'removed' as const, current: null }
    if (f && (!expect || f.mtimeMs !== expect.mtimeMs || f.bytes.length !== expect.size)) {
      return { conflict: 'modified' as const, current: { mtimeMs: f.mtimeMs, size: f.bytes.length } }
    }
    return this.writeFileAtomic(path, bytes)
  }
  async listMarkdownDir(path: string): Promise<DirEntry[]> {
    const entries = new Map<string, DirEntry>()
    for (const p of this.files.keys()) {
      const rel = relUnder(p, path)
      if (rel === null) continue
      const segs = rel.split(/[\\/]/)
      if (segs.length === 1) {
        if (isMd(segs[0])) entries.set(p, { name: segs[0], path: p, isDir: false })
      } else {
        const dirName = segs[0]
        if (SKIP_DIRS.includes(dirName.toLowerCase())) continue
        // keep the separator actually used in p
        const dirPath = p.slice(0, path.replace(/[/\\]+$/, '').length + 1) + dirName
        entries.set(dirPath, { name: dirName, path: dirPath, isDir: true })
      }
    }
    return [...entries.values()].sort(
      (a, b) => Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    )
  }
  async pathKind(path: string): Promise<PathKind> {
    if (this.files.has(path)) return 'file'
    if (/^[a-z]:[\\/]?$/i.test(path)) return 'dir'
    for (const p of this.files.keys()) {
      if (relUnder(p, path) !== null) return 'dir'
    }
    return null
  }
  async listMarkdownTree(path: string, maxFiles: number, maxDepth: number): Promise<TreeFile[]> {
    const out: TreeFile[] = []
    for (const p of [...this.files.keys()].sort()) {
      const rel = relUnder(p, path)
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
  // like the real watcher, which reports a file once when it gets watched
  async watchFile(path: string) {
    setTimeout(() => this.fireChanged(path, this.files.has(path) ? 'modified' : 'removed'), 0)
  }
  async unwatchFile() {}
  fireChanged(path: string, kind: 'modified' | 'removed') {
    for (const l of this.listeners) l({ path, kind })
  }
  onFileChanged(cb: (e: { path: string; kind: 'modified' | 'removed' }) => void) {
    this.listeners.push(cb)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb)
    }
  }
  async takeStartupPaths() {
    return [] as string[]
  }
  onOpenPaths() {
    return () => {}
  }
}
