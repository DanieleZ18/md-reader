import type { FileApi, FileStamp } from '../platform/files'
import type { EditorHandle } from '../editor/createEditor'
import type { SourceMapService } from '../lib/sourceMapService'
import type { Baseline } from '../lib/sourceMap'
import {
  frontMatterInner,
  parseFile,
  rebuildFrontMatter,
  serializeFile,
  type Eol,
} from '../lib/markdownFile'
import { spliceEdit } from '../lib/sourceEdit'
import { baseName, pathKey } from '../lib/paths'

export type ReadOnlyReason = 'not-utf8' | null
export type DocMode = 'pending' | 'rich' | 'source'

export interface Doc {
  id: string
  path: string | null
  name: string
  mode: DocMode
  dirty: boolean
  readOnly: ReadOnlyReason
  hasFrontMatter: boolean
  loadVersion: number
  external: 'none' | 'modified' | 'removed'
  error: string | null
  saving: boolean
}

export interface DocsSnapshot {
  docs: readonly Doc[]
  currentId: string | null
}

export interface DocumentStore {
  subscribe(cb: () => void): () => void
  snapshot(): DocsSnapshot
  current(): Doc | null
  get(id: string): Doc | null
  open(path: string): Promise<Doc | { refused: 'too-large' } | { failed: string }>
  newUntitled(): Doc
  activate(id: string): void
  ready(id: string): Promise<void>
  noteEdit(id: string): void
  frontMatterText(id: string): string | null
  setFrontMatter(id: string, inner: string): void
  sourceText(id: string): string | null
  setSourceText(id: string, lfText: string): void
  save(id: string): Promise<boolean>
  saveAs(id: string, path: string): Promise<boolean>
  saveAll(pickPath: (doc: Doc) => Promise<string | null>): Promise<boolean>
  close(id: string): void
  reloadFromDisk(id: string): Promise<void>
  keepMine(id: string): void
}

const TOO_LARGE = 5 * 1024 * 1024
const toLf = (s: string) => s.replace(/\r\n?/g, '\n')
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const idle = () =>
  new Promise<void>((resolve) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => resolve(), { timeout: 300 })
    } else {
      setTimeout(resolve, 0)
    }
  })

interface Rec {
  doc: Doc
  bom: boolean
  eol: Eol
  rawFrontMatter: string | null
  body: string
  rawBody: string
  rawText: string
  baseline: Baseline | null
  fmInner: string
  savedFmInner: string
  sourceLf: string
  savedSourceLf: string
  mtimeMs: number
  size: number
  conflictStamp: FileStamp | null
  acceptedStamp: FileStamp | null
  diskGen: number
  editGen: number
  saveChain: Promise<void>
  loadGen: number
  needsEditorOpen: boolean
  readyResolve: (() => void) | null
  readyPromise: Promise<void> | null
}

export function createDocumentStore(
  files: FileApi,
  editor: EditorHandle,
  sm: SourceMapService,
): DocumentStore {
  const recs = new Map<string, Rec>()
  const byPath = new Map<string, string>()
  const listeners = new Set<() => void>()
  let currentId: string | null = null
  let counter = 0
  let snap: DocsSnapshot = { docs: [], currentId: null }

  const emit = () => {
    snap = { docs: [...recs.values()].map((r) => r.doc), currentId }
    listeners.forEach((l) => l())
  }

  const patch = (id: string, p: Partial<Doc>) => {
    const r = recs.get(id)
    if (!r) return
    let changed = false
    const nd = { ...r.doc }
    for (const k of Object.keys(p) as (keyof Doc)[]) {
      if (nd[k] !== p[k]) {
        changed = true
        ;(nd as Record<string, unknown>)[k] = p[k]
      }
    }
    if (!changed) return
    r.doc = nd
    emit()
  }

  const computeDirty = (r: Rec): boolean => {
    if (r.doc.mode === 'source') return r.sourceLf !== r.savedSourceLf
    let modified = false
    if (!r.needsEditorOpen) {
      try {
        modified = editor.isModified(r.doc.id)
      } catch {
        modified = false
      }
    }
    return modified || r.fmInner !== r.savedFmInner
  }

  const refreshDirty = (id: string) => {
    const r = recs.get(id)
    if (r) patch(id, { dirty: computeDirty(r) })
  }

  const newReady = (r: Rec) => {
    r.readyPromise = new Promise<void>((resolve) => {
      r.readyResolve = resolve
    })
  }

  const runBaseline = (id: string) => {
    const r = recs.get(id)
    if (!r) return
    const gen = ++r.loadGen
    const finish = (r3: Rec, baseline: Baseline | null) => {
      if (baseline) {
        r3.baseline = baseline
        patch(id, { mode: 'rich' })
        if (currentId === id) editor.setReadonly(r3.doc.readOnly !== null)
      } else {
        r3.sourceLf = r3.savedSourceLf = toLf(r3.rawText)
        r3.needsEditorOpen = false
        try {
          editor.close(id)
        } catch {
          // editor entry may already be gone
        }
        patch(id, { mode: 'source' })
      }
      refreshDirty(id)
      r3.readyResolve?.()
    }
    void (async () => {
      try {
        await editor.ready(id)
        await idle()
        const r2 = recs.get(id)
        if (!r2 || r2.loadGen !== gen) return
        let baseline: Baseline | null
        try {
          baseline = await sm.buildBaseline(r2.rawBody, editor.getLoadedMarkdown(id))
        } catch {
          baseline = null
        }
        const r3 = recs.get(id)
        if (!r3 || r3.loadGen !== gen) return
        finish(r3, baseline)
      } catch {
        const r3 = recs.get(id)
        if (r3 && r3.loadGen === gen) finish(r3, null)
      }
    })()
  }

  const flagConflict = (r: Rec, stamp: FileStamp | null) => {
    r.conflictStamp = stamp
    r.acceptedStamp = null
    patch(r.doc.id, { external: stamp ? 'modified' : 'removed' })
  }

  const doSave = async (id: string, saveAsPath?: string): Promise<boolean> => {
    const target = saveAsPath ?? recs.get(id)?.doc.path ?? null
    await store.ready(id)
    const r = recs.get(id)
    if (!r || r.doc.readOnly) return false
    if (target === null) return false
    if (saveAsPath !== undefined) {
      const other = byPath.get(pathKey(saveAsPath))
      if (other && other !== id) {
        patch(id, { error: '这个文件已经打开了' })
        return false
      }
    } else if (!computeDirty(r) && r.doc.external !== 'removed' && !r.acceptedStamp) {
      return true
    }
    if (r.doc.mode === 'pending') return false
    r.diskGen++
    patch(id, { saving: true })
    try {
      // Capture the version before merging. Even "keep mine" authorizes only
      // the version that triggered the prompt; a removed path must stay empty.
      const expected = r.doc.external === 'removed'
        ? null
        : r.acceptedStamp ?? { mtimeMs: r.mtimeMs, size: r.size }
      // Snapshot the edit buffers now: anything typed while the write is
      // in flight must stay dirty, and must not be marked as saved.
      const fmSnap = r.fmInner
      const sourceSnap = r.sourceLf
      if (fmSnap.split('\n').some((l) => l === '---' || l === '...')) {
        patch(id, { error: '属性里不能有单独一行的 --- 或 ...' })
        return false
      }
      let bytes: Uint8Array
      let captured: object | null = null
      let prepNext: Baseline | null = null
      let newFm: string | null = null
      let newBody = ''
      let newRawBody = ''
      let spliced: string | null = null
      if (r.doc.mode === 'source') {
        spliced = spliceEdit(r.rawText, sourceSnap, r.eol)
        bytes = new TextEncoder().encode((r.bom ? '\uFEFF' : '') + spliced)
      } else {
        const cap = editor.capture(id)
        const prep = await sm.prepareSave(r.baseline!, cap.markdown, r.eol)
        if (prep.next === null) {
          patch(id, { error: '无法安全保存这个文件' })
          return false
        }
        captured = cap.token
        prepNext = prep.next
        newFm = r.rawFrontMatter
          ? rebuildFrontMatter(r.rawFrontMatter, fmSnap, r.eol)
          : null
        if (newFm && prep.body && !newFm.endsWith('\n')) newFm += r.eol
        newRawBody = prep.body
        newBody = toLf(prep.body)
        bytes = serializeFile({ bom: r.bom, frontMatter: newFm, body: prep.body })
      }
      const st = saveAsPath === undefined
        ? await files.writeFileIfUnchanged(target, bytes, expected)
        : await files.writeFileAtomic(target, bytes)
      if ('conflict' in st) {
        flagConflict(r, st.current)
        return false
      }
      r.mtimeMs = st.mtimeMs
      r.size = st.size
      r.conflictStamp = r.acceptedStamp = null
      const p: Partial<Doc> = { external: 'none', error: null }
      if (prepNext && captured) {
        editor.markSaved(id, captured)
        r.baseline = prepNext
        r.rawFrontMatter = newFm
        r.body = newBody
        r.rawBody = newRawBody
        r.savedFmInner = fmSnap
      }
      if (spliced !== null) {
        r.rawText = spliced
        r.savedSourceLf = sourceSnap
      }
      if (saveAsPath !== undefined) {
        if (r.doc.path !== null) {
          byPath.delete(pathKey(r.doc.path))
          void files.unwatchFile(r.doc.path).catch(() => {})
        }
        byPath.set(pathKey(saveAsPath), id)
        void files.watchFile(saveAsPath).catch(() => {})
        p.path = saveAsPath
        p.name = baseName(saveAsPath)
      }
      patch(id, p)
      refreshDirty(id)
      return true
    } catch (e) {
      patch(id, { error: `保存失败：${errText(e)}` })
      return false
    } finally {
      patch(id, { saving: false })
    }
  }

  const activate = (id: string) => {
    const r = recs.get(id)
    if (!r) return
    currentId = id
    if (r.doc.mode === 'source') {
      emit()
      return
    }
    if (r.needsEditorOpen) {
      r.needsEditorOpen = false
      newReady(r)
      editor.open(id, r.body)
      runBaseline(id)
    } else {
      editor.switchTo(id)
    }
    editor.setReadonly(r.doc.mode !== 'rich' || r.doc.readOnly !== null)
    emit()
  }

  files.onFileChanged(({ path, kind }) => {
    const id = byPath.get(pathKey(path))
    if (!id) return
    const r = recs.get(id)
    if (!r) return
    // an event arriving mid-save is re-checked after the write lands; own
    // writes then match mtimeMs/size and are ignored
    if (r.doc.saving) {
      void r.saveChain.then(() => reload(id, true))
    } else if (kind === 'removed') {
      r.diskGen++
      flagConflict(r, null)
    } else {
      void reload(id, true)
    }
  })

  const openRecord = (r: Rec) => {
    recs.set(r.doc.id, r)
    if (r.doc.path !== null) {
      byPath.set(pathKey(r.doc.path), r.doc.id)
      void files.watchFile(r.doc.path).catch(() => {})
    }
    if (r.doc.mode === 'source') {
      activate(r.doc.id)
      r.readyPromise = Promise.resolve()
    } else {
      newReady(r)
      editor.open(r.doc.id, r.body)
      activate(r.doc.id)
      runBaseline(r.doc.id)
    }
    return r.doc
  }

  const makeRec = (partial: Partial<Rec> & { doc: Doc }): Rec => ({
    bom: false,
    eol: '\n',
    rawFrontMatter: null,
    body: '',
    rawBody: '',
    rawText: '',
    baseline: null,
    fmInner: '',
    savedFmInner: '',
    sourceLf: '',
    savedSourceLf: '',
    mtimeMs: 0,
    size: 0,
    conflictStamp: null,
    acceptedStamp: null,
    diskGen: 0,
    editGen: 0,
    saveChain: Promise.resolve(),
    loadGen: 0,
    needsEditorOpen: false,
    readyResolve: null,
    readyPromise: null,
    ...partial,
  })

  const baseDoc = (partial: Partial<Doc> & { id: string; name: string }): Doc => ({
    path: null,
    mode: 'pending',
    dirty: false,
    readOnly: null,
    hasFrontMatter: false,
    loadVersion: 0,
    external: 'none',
    error: null,
    saving: false,
    ...partial,
  })

  const opening = new Map<
    string,
    Promise<Doc | { refused: 'too-large' } | { failed: string }>
  >()

  const openInner = async (
    path: string,
  ): Promise<Doc | { refused: 'too-large' } | { failed: string }> => {
    let st: { mtimeMs: number; size: number } | null
    try {
      st = await files.statFile(path)
    } catch (e) {
      return { failed: errText(e) }
    }
    if (!st) return { failed: '文件不存在' }
    if (st.size > TOO_LARGE) return { refused: 'too-large' }
    let read: { bytes: Uint8Array; mtimeMs: number; size: number }
    try {
      read = await files.readFile(path)
    } catch (e) {
      return { failed: errText(e) }
    }
    if (read.bytes.length > TOO_LARGE) return { refused: 'too-large' }
    const parsed = parseFile(read.bytes)
    const id = `doc-${++counter}`
    const name = baseName(path)
    if (!parsed.ok) {
      const text = new TextDecoder().decode(read.bytes)
      const lf = toLf(text)
      return openRecord(
        makeRec({
          doc: baseDoc({
            id,
            name,
            path,
            mode: 'source',
            readOnly: 'not-utf8',
          }),
          rawText: text,
          sourceLf: lf,
          savedSourceLf: lf,
          mtimeMs: read.mtimeMs,
          size: read.size,
        }),
      )
    }
    const inner = parsed.frontMatter !== null ? frontMatterInner(parsed.frontMatter) : ''
    return openRecord(
      makeRec({
        doc: baseDoc({ id, name, path, hasFrontMatter: parsed.frontMatter !== null }),
        bom: parsed.bom,
        eol: parsed.eol,
        rawFrontMatter: parsed.frontMatter,
        body: toLf(parsed.body),
        rawBody: parsed.body,
        rawText: (parsed.frontMatter ?? '') + parsed.body,
        fmInner: inner,
        savedFmInner: inner,
        mtimeMs: read.mtimeMs,
        size: read.size,
      }),
    )
  }

  // Only the latest read may commit, and only if the user hasn't edited
  // since it started. A manual reload may discard the edits already visible
  // when the user clicked "load from disk", never subsequent ones.
  const reload = async (id: string, automatic: boolean) => {
    const r = recs.get(id)
    if (!r || r.doc.path === null || r.doc.saving) return
    const path = r.doc.path
    const gen = ++r.diskGen
    const editGen = r.editGen
    const stale = () => recs.get(id) !== r || r.diskGen !== gen
    let read: { bytes: Uint8Array } & FileStamp
    try {
      const st = await files.statFile(path)
      if (stale()) return
      if (!st) {
        flagConflict(r, null)
        if (!automatic) patch(id, { error: '无法载入：文件不存在' })
        return
      }
      if (automatic) {
        const known = r.acceptedStamp ?? r
        if (st.mtimeMs === known.mtimeMs && st.size === known.size && r.doc.external === 'none') return
        if (computeDirty(r) || r.acceptedStamp) {
          flagConflict(r, st)
          return
        }
      }
      if (st.size > TOO_LARGE) {
        patch(id, { error: '文件超过 5MB，无法重新载入' })
        return
      }
      read = await files.readFile(path)
    } catch (e) {
      if (!stale()) patch(id, { error: `无法载入：${errText(e)}` })
      return
    }
    if (stale()) return
    if (read.bytes.length > TOO_LARGE) {
      patch(id, { error: '文件超过 5MB，无法重新载入' })
      return
    }
    if (editGen !== r.editGen || (automatic && computeDirty(r))) {
      flagConflict(r, { mtimeMs: read.mtimeMs, size: read.size })
      return
    }
    const parsed = parseFile(read.bytes)
    r.loadGen++
    r.readyResolve?.()
    r.mtimeMs = read.mtimeMs
    r.size = read.size
    r.conflictStamp = r.acceptedStamp = null
    r.doc = {
      ...r.doc,
      external: 'none',
      error: null,
      loadVersion: r.doc.loadVersion + 1,
      dirty: false,
      mode: parsed.ok ? 'pending' : 'source',
      readOnly: parsed.ok ? null : 'not-utf8',
      hasFrontMatter: parsed.ok && parsed.frontMatter !== null,
    }
    if (!parsed.ok) {
      r.rawText = new TextDecoder().decode(read.bytes)
      r.sourceLf = r.savedSourceLf = toLf(r.rawText)
      r.readyPromise = Promise.resolve()
      editor.close(id)
      emit()
      return
    }
    r.bom = parsed.bom
    r.eol = parsed.eol
    r.rawFrontMatter = parsed.frontMatter
    r.body = toLf(parsed.body)
    r.rawBody = parsed.body
    r.rawText = (parsed.frontMatter ?? '') + parsed.body
    r.fmInner = r.savedFmInner = parsed.frontMatter !== null ? frontMatterInner(parsed.frontMatter) : ''
    r.sourceLf = r.savedSourceLf = ''
    r.baseline = null
    r.needsEditorOpen = currentId !== id
    if (r.needsEditorOpen) {
      editor.close(id)
    } else {
      newReady(r)
      editor.open(id, r.body)
      editor.setReadonly(true)
      runBaseline(id)
    }
    emit()
  }

  const store: DocumentStore = {
    subscribe(cb) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    snapshot() {
      return snap
    },
    current() {
      return currentId !== null ? (recs.get(currentId)?.doc ?? null) : null
    },
    get(id) {
      return recs.get(id)?.doc ?? null
    },

    open(path) {
      const key = pathKey(path)
      const existing = byPath.get(key)
      if (existing && recs.has(existing)) {
        activate(existing)
        return Promise.resolve(recs.get(existing)!.doc)
      }
      let p = opening.get(key)
      if (!p) {
        p = openInner(path)
        opening.set(key, p)
        void p.finally(() => opening.delete(key)).catch(() => {})
      }
      return p
    },

    newUntitled() {
      const names = new Set([...recs.values()].map((r) => r.doc.name))
      let n = 1
      let name = '未命名.md'
      while (names.has(name)) name = `未命名 ${++n}.md`
      const id = `doc-${++counter}`
      return openRecord(makeRec({ doc: baseDoc({ id, name }) }))
    },

    activate,

    ready(id) {
      return recs.get(id)?.readyPromise ?? Promise.resolve()
    },

    noteEdit(id) {
      const r = recs.get(id)
      if (r) r.editGen++
      refreshDirty(id)
    },

    frontMatterText(id) {
      const r = recs.get(id)
      if (!r || r.doc.mode === 'source' || !r.doc.hasFrontMatter) return null
      return r.fmInner
    },

    setFrontMatter(id, inner) {
      const r = recs.get(id)
      if (!r || r.doc.mode !== 'rich' || r.doc.readOnly !== null) return
      r.editGen++
      r.fmInner = inner
      refreshDirty(id)
    },

    sourceText(id) {
      const r = recs.get(id)
      if (!r || r.doc.mode !== 'source') return null
      return r.sourceLf
    },

    setSourceText(id, lfText) {
      const r = recs.get(id)
      if (!r || r.doc.mode !== 'source') return
      r.editGen++
      r.sourceLf = lfText
      refreshDirty(id)
    },

    save(id) {
      const r = recs.get(id)
      if (!r) return Promise.resolve(false)
      const p = r.saveChain.then(() => doSave(id))
      r.saveChain = p.then(
        () => undefined,
        () => undefined,
      )
      return p
    },

    saveAs(id, path) {
      const r = recs.get(id)
      if (!r) return Promise.resolve(false)
      const p = r.saveChain.then(() => doSave(id, path))
      r.saveChain = p.then(
        () => undefined,
        () => undefined,
      )
      return p
    },

    async saveAll(pickPath) {
      for (const r of [...recs.values()]) {
        if (!computeDirty(r)) continue
        let ok: boolean
        if (r.doc.path === null) {
          const p = await pickPath(r.doc)
          if (p === null) return false
          ok = await store.saveAs(r.doc.id, p)
        } else {
          ok = await store.save(r.doc.id)
        }
        if (!ok) return false
      }
      return [...recs.values()].every((r) => !r.doc.dirty)
    },

    close(id) {
      const r = recs.get(id)
      if (!r) return
      const order = [...recs.keys()]
      const idx = order.indexOf(id)
      recs.delete(id)
      if (r.doc.path !== null) {
        byPath.delete(pathKey(r.doc.path))
        void files.unwatchFile(r.doc.path).catch(() => {})
      }
      r.loadGen++
      r.readyResolve?.()
      editor.close(id)
      if (currentId === id) {
        const next =
          order[idx + 1] !== undefined && order[idx + 1] !== id
            ? order[idx + 1]
            : order[idx - 1]
        currentId = null
        emit()
        if (next !== undefined) activate(next)
      } else {
        emit()
      }
    },

    reloadFromDisk(id) {
      return reload(id, false)
    },

    keepMine(id) {
      const r = recs.get(id)
      if (!r?.conflictStamp || r.doc.saving) return
      r.diskGen++
      r.acceptedStamp = r.conflictStamp
      r.conflictStamp = null
      patch(id, { external: 'none' })
    },
  }
  return store
}
