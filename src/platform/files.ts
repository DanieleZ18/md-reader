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

/** version of a file on disk: what a later write is compared against */
export interface FileStamp {
  mtimeMs: number
  size: number
}

export type WriteOutcome =
  | FileStamp
  | { conflict: 'modified'; current: FileStamp }
  | { conflict: 'removed'; current: null }

export interface FileApi {
  /** the stamp is never newer than the bytes: a change racing the read shows up as a stale stamp */
  readFile(path: string): Promise<{ bytes: Uint8Array } & FileStamp>
  statFile(path: string): Promise<FileStamp | null>
  writeFileAtomic(path: string, bytes: Uint8Array): Promise<FileStamp>
  /** null requires a vacant path, not an unconditional overwrite */
  writeFileIfUnchanged(path: string, bytes: Uint8Array, expect: FileStamp | null): Promise<WriteOutcome>
  listMarkdownDir(path: string): Promise<DirEntry[]>
  pathKind(path: string): Promise<PathKind>
  listMarkdownTree(
    path: string,
    maxFiles: number,
    maxDepth: number,
    maxDirs: number,
  ): Promise<TreeFile[]>
  watchFile(path: string): Promise<void>
  unwatchFile(path: string): Promise<void>
  onFileChanged(cb: (e: { path: string; kind: 'modified' | 'removed' }) => void): () => void
  /** paths waiting to be opened: the ones the app was started with, then any forwarded since */
  takeStartupPaths(): Promise<string[]>
  /** paths forwarded by later launches; nothing queued before the call is lost */
  onOpenPaths(cb: (paths: string[]) => void): () => void
}

/** read_file reply: f64 mtime in ms, u64 size (both little-endian), then the file bytes */
const READ_HEADER = 16

function writeFile(path: string, bytes: Uint8Array, expect?: FileStamp | null) {
  const headers: Record<string, string> = { 'x-mdr-path': encodeURIComponent(path) }
  if (expect === null) headers['x-mdr-expect'] = 'missing'
  else if (expect) headers['x-mdr-expect'] = `${expect.mtimeMs}:${expect.size}`
  return invoke<WriteOutcome>('write_file_atomic', bytes, { headers })
}

export const tauriFiles: FileApi = {
  async readFile(path) {
    const buf = await invoke<ArrayBuffer>('read_file', { path })
    const view = new DataView(buf)
    return {
      mtimeMs: view.getFloat64(0, true),
      size: Number(view.getBigUint64(8, true)),
      bytes: new Uint8Array(buf, READ_HEADER),
    }
  },

  statFile(path) {
    return invoke<FileStamp | null>('stat_file', { path })
  },

  async writeFileAtomic(path, bytes) {
    // without an expected stamp the backend never reports a conflict
    return (await writeFile(path, bytes)) as FileStamp
  },

  writeFileIfUnchanged(path, bytes, expect) {
    return writeFile(path, bytes, expect)
  },

  listMarkdownDir(path) {
    return invoke<DirEntry[]>('list_markdown_dir', { path })
  },

  pathKind(path) {
    return invoke<PathKind>('path_kind', { path })
  },

  listMarkdownTree(path, maxFiles, maxDepth, maxDirs) {
    return invoke<TreeFile[]>('list_markdown_tree', { path, maxFiles, maxDepth, maxDirs })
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
    // The backend queues forwarded paths; the event only says "look at the
    // queue". One look right after the listener is live picks up whatever
    // was forwarded before that, so a launch during boot is not lost.
    const drain = () => {
      void invoke<string[]>('take_startup_paths')
        .then((paths) => {
          if (paths.length > 0) cb(paths)
        })
        .catch(() => {})
    }
    const un = listen('open-paths', drain)
    void un.then(drain)
    return () => {
      void un.then((f) => f())
    }
  },
}
