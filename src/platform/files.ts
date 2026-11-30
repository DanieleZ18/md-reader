import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export interface DirEntry {
  name: string
  path: string
  isDir: boolean
}

export interface TreeFile {
  name: string
  path: string
}

export type PathKind = 'file' | 'dir' | null

export interface FileApi {
  readFile(path: string): Promise<{ bytes: Uint8Array; mtimeMs: number; size: number }>
  statFile(path: string): Promise<{ mtimeMs: number; size: number } | null>
  writeFileAtomic(path: string, bytes: Uint8Array): Promise<{ mtimeMs: number; size: number }>
  listMarkdownDir(path: string): Promise<DirEntry[]>
  pathKind(path: string): Promise<PathKind>
  listMarkdownTree(path: string, maxFiles: number, maxDepth: number): Promise<TreeFile[]>
  watchFile(path: string): Promise<void>
  unwatchFile(path: string): Promise<void>
  onFileChanged(cb: (e: { path: string; kind: 'modified' | 'removed' }) => void): () => void
  takeStartupPaths(): Promise<string[]>
  onOpenPaths(cb: (paths: string[]) => void): () => void
}

interface StatResult {
  mtimeMs: number
  size: number
}

export const tauriFiles: FileApi = {
  async readFile(path) {
    const [stat, buf] = await Promise.all([
      invoke<StatResult | null>('stat_file', { path }),
      invoke<ArrayBuffer>('read_file', { path }),
    ])
    if (!stat) throw new Error(`file not found: ${path}`)
    return { bytes: new Uint8Array(buf), mtimeMs: stat.mtimeMs, size: stat.size }
  },

  statFile(path) {
    return invoke<StatResult | null>('stat_file', { path })
  },

  writeFileAtomic(path, bytes) {
    return invoke<StatResult>('write_file_atomic', bytes, {
      headers: { 'x-mdr-path': encodeURIComponent(path) },
    })
  },

  listMarkdownDir(path) {
    return invoke<DirEntry[]>('list_markdown_dir', { path })
  },

  pathKind(path) {
    return invoke<PathKind>('path_kind', { path })
  },

  listMarkdownTree(path, maxFiles, maxDepth) {
    return invoke<TreeFile[]>('list_markdown_tree', { path, maxFiles, maxDepth })
  },

  watchFile(path) {
    return invoke<void>('watch_file', { path })
  },

  unwatchFile(path) {
    return invoke<void>('unwatch_file', { path })
  },

  onFileChanged(cb) {
    const un = listen<{ path: string; kind: 'modified' | 'removed' }>('file-changed', (e) =>
      cb(e.payload),
    )
    return () => {
      void un.then((f) => f())
    }
  },

  takeStartupPaths() {
    return invoke<string[]>('take_startup_paths')
  },

  onOpenPaths(cb) {
    const un = listen<string[]>('open-paths', (e) => cb(e.payload))
    return () => {
      void un.then((f) => f())
    }
  },
}
