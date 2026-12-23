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
import { baseName, driveOf, pathKey } from '../lib/paths'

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
  /** what the error is about; saving somewhere else gets around a 'place' only */
  errorFrom?: 'load' | 'text' | 'place'
  saving: boolean
}

/** 'cancelled': the user chose no place for it, which is not a failure */
export type SaveResult = 'saved' | 'failed' | 'cancelled'
type PickPath = (doc: Doc) => Promise<string | null>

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
  /**
   * Saves, and asks for a place if the document has none, or if its place is
   * gone: it was known to be removed and could not be written there again.
   */
  saveOrAsk(id: string, pickPath: PickPath): Promise<SaveResult>
  /** stops at the first one not saved; one that failed comes to the front */
  saveAll(pickPath: PickPath): Promise<boolean>
  close(id: string): void
  reloadFromDisk(id: string): Promise<void>
  keepMine(id: string): void
  /**
   * Compares every open file with the disk, for changes the watcher missed.
   * Called when the window regains focus. Silent when nothing changed.
   */
  recheck(): void
}

const TOO_LARGE = 5 * 1024 * 1024
const toLf = (s: string) => s.replace(/\r\n?/g, '\n')
const sameStamp = (a: FileStamp, b: FileStamp) => a.mtimeMs === b.mtimeMs && a.size === b.size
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
  /** the choice that opened it, and so its place in the list */
  turn: number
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
  /** loads from the disk that are running */
  loads: number
  /** the one of them that the user asked for */
  asked: Promise<void> | null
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
  // Every choice of a document has a number, counting up, and `frontTurn` is
  // the one that put the current document in front. A file that was slow to
  // read comes to the front only if nothing chosen after it got there first.
  let turns = 0
  let frontTurn = 0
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

  const fail = (id: string, errorFrom: Doc['errorFrom'], error: string) =>
    patch(id, { error, errorFrom })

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

  // for a text the editor cannot take, or could not give back unchanged
  const toSource = (r: Rec) => {
    const { id } = r.doc
    r.sourceLf = r.savedSourceLf = toLf(r.rawText)
    r.needsEditorOpen = false
    try {
      editor.close(id)
    } catch {
      // editor entry may already be gone
    }
    patch(id, { mode: 'source' })
    refreshDirty(id)
    r.readyResolve?.()
  }

  const runBaseline = (id: string) => {
    const r = recs.get(id)
    if (!r) return
    const gen = ++r.loadGen
    const finish = (r3: Rec, baseline: Baseline | null) => {
      if (!baseline) {
        toSource(r3)
        return
      }
      r3.baseline = baseline
      patch(id, { mode: 'rich' })
      if (currentId === id) editor.setReadonly(r3.doc.readOnly !== null)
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

  const openInEditor = (r: Rec) => {
    r.needsEditorOpen = false
    newReady(r)
    try {
      editor.open(r.doc.id, r.body)
    } catch {
      toSource(r)
      return
    }
    editor.setReadonly(true)
    runBaseline(r.doc.id)
  }

  const flagConflict = (r: Rec, stamp: FileStamp | null) => {
    r.conflictStamp = stamp
    r.acceptedStamp = null
    patch(r.doc.id, { external: stamp ? 'modified' : 'removed' })
  }

  // 'gone': it was known to be removed, and cannot be written there again
  const doSave = async (id: string, saveAsPath?: string): Promise<'saved' | 'failed' | 'gone'> => {
    const target = saveAsPath ?? recs.get(id)?.doc.path ?? null
    await store.ready(id)
    const r = recs.get(id)
    if (!r || r.doc.readOnly) return 'failed'
    if (target === null) return 'failed'
    const wasRemoved = saveAsPath === undefined && r.doc.external === 'removed'
    const newKey = saveAsPath === undefined ? null : pathKey(saveAsPath)
    if (newKey !== null) {
      const other = byPath.get(newKey)
      if (other && other !== id) {
        fail(id, 'place', '这个文件已经打开了')
        return 'failed'
      }
    } else if (!computeDirty(r) && !wasRemoved && !r.acceptedStamp) {
      // nothing left to save, so an earlier failure to save it is over
      if (r.doc.errorFrom !== 'load') patch(id, { error: null })
      return 'saved'
    }
    if (r.doc.mode === 'pending') return 'failed'
    r.diskGen++
    // from here on, choosing that file means this document
    if (newKey !== null) byPath.set(newKey, id)
    patch(id, { saving: true })
    try {
      // Capture the version before merging. Even "keep mine" authorizes only
      // the version that triggered the prompt; a removed path must stay empty.
      const expected = wasRemoved
        ? null
        : r.acceptedStamp ?? { mtimeMs: r.mtimeMs, size: r.size }
      // Snapshot the edit buffers now: anything typed while the write is
      // in flight must stay dirty, and must not be marked as saved.
      const fmSnap = r.fmInner
      const sourceSnap = r.sourceLf
      if (fmSnap.split('\n').some((l) => l === '---' || l === '...')) {
        fail(id, 'text', '属性里不能有单独一行的 --- 或 ...')
        return 'failed'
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
          fail(id, 'text', '无法安全保存这个文件')
          return 'failed'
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
        return wasRemoved && !st.current ? 'gone' : 'failed'
      }
      // closed meanwhile: the text is on the disk, nothing else is left to do
      if (recs.get(id) !== r) return 'saved'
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
      } else if (wasRemoved) {
        // the watch may have gone with the folder
        void files.watchFile(target).catch(() => {})
      }
      patch(id, p)
      refreshDirty(id)
      // another open document may be the same file under a second name (hard link)
      recheck(id)
      return 'saved'
    } catch (e) {
      fail(id, 'place', `保存失败：${errText(e)}`)
      return wasRemoved ? 'gone' : 'failed'
    } finally {
      const kept = r.doc.path === null ? null : pathKey(r.doc.path)
      if (newKey !== null && newKey !== kept && byPath.get(newKey) === id) byPath.delete(newKey)
      patch(id, { saving: false })
    }
  }

  // one save of a document at a time
  const queueSave = (id: string, saveAsPath?: string) => {
    const r = recs.get(id)
    if (!r) return Promise.resolve('failed' as const)
    const p = r.saveChain.then(() => doSave(id, saveAsPath))
    r.saveChain = p.then(
      () => undefined,
      () => undefined,
    )
    return p
  }

  const show = (id: string) => {
    const r = recs.get(id)
    if (!r) return
    currentId = id
    if (r.needsEditorOpen) {
      openInEditor(r)
    } else if (r.doc.mode !== 'source') {
      editor.switchTo(id)
      editor.setReadonly(r.doc.mode !== 'rich' || r.doc.readOnly !== null)
    }
    emit()
  }

  const activate = (id: string) => {
    if (!recs.has(id)) return
    frontTurn = ++turns
    show(id)
  }

  files.onFileChanged(({ path, kind }) => {
    const id = byPath.get(pathKey(path))
    if (!id) return
    const r = recs.get(id)
    if (!r) return
    // An event arriving mid-save is re-checked after the write lands; own
    // writes then match mtimeMs/size and are ignored. Nor may it cancel a load
    // that the user asked for.
    const first = r.doc.saving ? r.saveChain : r.asked
    if (first) {
      void first.then(() => reload(id, true))
    } else if (kind === 'removed') {
      r.diskGen++
      flagConflict(r, null)
    } else {
      void reload(id, true)
    }
  })

  const openRecord = (r: Rec, turn: number) => {
    // another document may have been saved under this name during the read
    const twin = r.doc.path !== null && recs.get(byPath.get(pathKey(r.doc.path)) ?? '')
    if (twin) {
      if (turn > frontTurn) {
        frontTurn = turn
        show(twin.doc.id)
      }
      return twin.doc
    }
    r.turn = turn
    // the list keeps the order of the choices, whichever file was read first
    const later = [...recs.values()].filter((x) => x.turn > turn)
    for (const x of later) recs.delete(x.doc.id)
    for (const x of [r, ...later]) recs.set(x.doc.id, x)
    if (r.doc.path !== null) {
      byPath.set(pathKey(r.doc.path), r.doc.id)
      void files.watchFile(r.doc.path).catch(() => {})
    }
    if (r.doc.mode === 'source') r.readyPromise = Promise.resolve()
    else r.needsEditorOpen = true
    if (currentId === null || turn > frontTurn) {
      frontTurn = turn
      show(r.doc.id)
    } else {
      emit()
    }
    return r.doc
  }

  const makeRec = (partial: Partial<Rec> & { doc: Doc }): Rec => ({
    turn: 0,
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
    loads: 0,
    asked: null,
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

  type Opened = Doc | { refused: 'too-large' } | { failed: string }
  interface Choice {
    turn: number
  }
  const opening = new Map<string, { choice: Choice; result: Promise<Opened> }>()

  const openInner = async (path: string, choice: Choice): Promise<Opened> => {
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
        choice.turn,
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
      choice.turn,
    )
  }

  // Only the latest read may commit, and only if the user hasn't edited
  // since it started. A manual reload may discard the edits already visible
  // when the user clicked "load from disk", never subsequent ones.
  const reload = async (id: string, automatic: boolean, quiet = false) => {
    const r = recs.get(id)
    if (!r) return
    r.loads++
    try {
      await load(r, automatic, quiet)
    } finally {
      r.loads--
    }
  }

  const load = async (r: Rec, automatic: boolean, quiet: boolean) => {
    const id = r.doc.id
    if (r.doc.path === null || r.doc.saving) return
    const path = r.doc.path
    const gen = ++r.diskGen
    const editGen = r.editGen
    const stale = () => recs.get(id) !== r || r.diskGen !== gen
    let read: { bytes: Uint8Array } & FileStamp
    try {
      const st = await files.statFile(path)
      if (stale()) return
      if (!st) {
        // the files of a drive that is not there are missing too, not deleted
        if (quiet && (await files.pathKind(driveOf(path))) === null) return
        if (stale()) return
        flagConflict(r, null)
        if (!automatic) fail(id, 'load', '无法载入：文件不存在')
        return
      }
      const known = sameStamp(st, r.acceptedStamp ?? r)
      const { external } = r.doc
      if (quiet && (external === 'removed' || (external === 'none' && !known))) {
        // The watcher did not tell: its folder is gone, or another one has
        // taken the place. It reports the file once more after this.
        void files.watchFile(path).catch(() => {})
      }
      if (automatic) {
        if (known) {
          // the version we have, perhaps moved away and back meanwhile
          r.conflictStamp = null
          patch(id, { external: 'none' })
          if (r.doc.errorFrom === 'load') patch(id, { error: null })
          return
        }
        if (quiet && external === 'modified') {
          // undone edits are no answer to the question on screen
          r.conflictStamp = st
          return
        }
        if (computeDirty(r) || r.acceptedStamp) {
          flagConflict(r, st)
          return
        }
      }
      if (st.size > TOO_LARGE) {
        fail(id, 'load', '文件超过 5MB，无法重新载入')
        return
      }
      read = await files.readFile(path)
    } catch (e) {
      if (!quiet && !stale()) fail(id, 'load', `无法载入：${errText(e)}`)
      return
    }
    if (stale()) return
    if (read.bytes.length > TOO_LARGE) {
      fail(id, 'load', '文件超过 5MB，无法重新载入')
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
      toSource(r)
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
    // the editor keeps the old text until then, for the reading position
    r.needsEditorOpen = currentId !== id
    if (!r.needsEditorOpen) openInEditor(r)
    emit()
  }

  const recheck = (except?: string) => {
    for (const [id, r] of recs) {
      // a second load would cancel the one that is running
      if (id !== except && r.loads === 0) void reload(id, true, true)
    }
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
      const running = opening.get(key)
      if (running) {
        running.choice.turn = ++turns
        return running.result
      }
      const choice = { turn: ++turns }
      const result = openInner(path, choice)
      opening.set(key, { choice, result })
      void result.finally(() => opening.delete(key)).catch(() => {})
      return result
    },

    newUntitled() {
      const names = new Set([...recs.values()].map((r) => r.doc.name))
      let n = 1
      let name = '未命名.md'
      while (names.has(name)) name = `未命名 ${++n}.md`
      const id = `doc-${++counter}`
      return openRecord(makeRec({ doc: baseDoc({ id, name }) }), ++turns)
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

    async save(id) {
      return (await queueSave(id)) === 'saved'
    },

    async saveAs(id, path) {
      return (await queueSave(id, path)) === 'saved'
    },

    async saveOrAsk(id, pickPath) {
      if (store.get(id)?.path) {
        const outcome = await queueSave(id)
        if (outcome !== 'gone') return outcome
      }
      const doc = store.get(id)
      if (!doc) return 'failed'
      const path = await pickPath(doc)
      if (path === null) return 'cancelled'
      return (await store.saveAs(id, path)) ? 'saved' : 'failed'
    },

    async saveAll(pickPath) {
      for (const r of [...recs.values()]) {
        if (!computeDirty(r)) continue
        const result = await store.saveOrAsk(r.doc.id, pickPath)
        // its banner tells why
        if (result === 'failed') activate(r.doc.id)
        if (result !== 'saved') return false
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
        if (next !== undefined) show(next)
      } else {
        emit()
      }
    },

    async reloadFromDisk(id) {
      const r = recs.get(id)
      if (!r) return
      const load = reload(id, false)
      r.asked = load
      try {
        await load
      } finally {
        if (r.asked === load) r.asked = null
      }
    },

    keepMine(id) {
      const r = recs.get(id)
      if (!r?.conflictStamp || r.doc.saving) return
      r.diskGen++
      r.acceptedStamp = r.conflictStamp
      r.conflictStamp = null
      patch(id, { external: 'none' })
    },

    recheck: () => recheck(),
  }
  return store
}
