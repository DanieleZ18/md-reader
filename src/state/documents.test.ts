import { describe, expect, test } from 'vitest'
import { createDocumentStore, type Doc } from './documents'
import type { FileApi } from '../platform/files'
import type { EditorHandle } from '../editor/createEditor'
import type { EditorView } from 'prosemirror-view'
import { localSourceMap, type SourceMapService } from '../lib/sourceMapService'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

class FakeFiles implements FileApi {
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  reads = 0
  writes: { path: string; bytes: Uint8Array }[] = []
  failWrites = false
  holdWrites = false
  /** the disk, or the network drive, does not answer */
  unreachable = false
  /** folders that are gone: a new file cannot be created in them */
  goneDirs: string[] = []
  /** reads of these paths wait until the promise resolves */
  slow = new Map<string, Promise<void>>()
  private held: (() => void)[] = []
  private clock = 0

  put(path: string, text: string) {
    this.files.set(path, { bytes: enc(text), mtimeMs: ++this.clock })
  }
  mutate(path: string, text: string) {
    this.put(path, text)
  }
  remove(path: string) {
    this.files.delete(path)
  }
  releaseWrites() {
    this.holdWrites = false
    this.held.splice(0).forEach((r) => r())
  }
  async statFile(path: string) {
    if (this.unreachable) throw new Error('network path not found')
    const f = this.files.get(path)
    return f ? { mtimeMs: f.mtimeMs, size: f.bytes.length } : null
  }
  async readFile(path: string) {
    this.reads++
    await this.slow.get(path)
    const f = this.files.get(path)
    if (!f) throw new Error(`file not found: ${path}`)
    return { bytes: f.bytes, mtimeMs: f.mtimeMs, size: f.bytes.length }
  }
  private async hold() {
    if (this.holdWrites) {
      await new Promise<void>((r) => this.held.push(r))
    }
  }
  private writeNow(path: string, bytes: Uint8Array) {
    this.writes.push({ path, bytes })
    if (this.failWrites) throw new Error('io fail')
    if (this.goneDirs.some((d) => path.startsWith(d))) throw new Error('os error 3')
    this.files.set(path, { bytes, mtimeMs: ++this.clock })
    return { mtimeMs: this.clock, size: bytes.length }
  }
  async writeFileAtomic(path: string, bytes: Uint8Array) {
    await this.hold()
    return this.writeNow(path, bytes)
  }
  // like the real backend: the stamp is compared at the moment of writing
  async writeFileIfUnchanged(
    path: string,
    bytes: Uint8Array,
    expect: { mtimeMs: number; size: number } | null,
  ) {
    await this.hold()
    const f = this.files.get(path)
    if (!f && expect) return { conflict: 'removed' as const, current: null }
    if (f && (!expect || f.mtimeMs !== expect.mtimeMs || f.bytes.length !== expect.size)) {
      return { conflict: 'modified' as const, current: { mtimeMs: f.mtimeMs, size: f.bytes.length } }
    }
    return this.writeNow(path, bytes)
  }
  watched: string[] = []
  unwatched: string[] = []
  private changedCb: ((e: { path: string; kind: 'modified' | 'removed' }) => void) | null = null
  async listMarkdownDir() {
    return []
  }
  /** the drive is unplugged: the backend then reports its files as missing */
  driveAway = false
  async pathKind() {
    return this.driveAway ? null : ('dir' as const)
  }
  async listMarkdownTree() {
    return []
  }
  // like the real backend: it reports every file it was asked to watch once
  async watchFile(path: string) {
    this.watched.push(path)
    setTimeout(() => this.fireChanged(path, this.files.has(path) ? 'modified' : 'removed'), 0)
  }
  async unwatchFile(path: string) {
    this.unwatched.push(path)
  }
  fireChanged(path: string, kind: 'modified' | 'removed') {
    this.changedCb?.({ path, kind })
  }
  onFileChanged(cb: (e: { path: string; kind: 'modified' | 'removed' }) => void) {
    this.changedCb = cb
    return () => {
      this.changedCb = null
    }
  }
  async takeStartupPaths() {
    return []
  }
  onOpenPaths() {
    return () => {}
  }
}

class FakeEditor implements EditorHandle {
  bodies = new Map<string, string>()
  tokens = new Map<string, object>()
  saved = new Map<string, object>()
  current: string | null = null
  captureCalls = 0
  getMarkdownCalls = 0
  readOnlyCalls: boolean[] = []
  closed: string[] = []
  /** a text with this in it cannot be parsed */
  refused: string | null = null
  private seq = 0

  open(id: string, markdown: string) {
    if (this.refused !== null && markdown.includes(this.refused)) throw new Error('failed to parse')
    const t = { n: ++this.seq }
    this.bodies.set(id, markdown)
    this.tokens.set(id, t)
    this.saved.set(id, t)
    this.current = id
  }
  holdFullLoads() {
    return () => {}
  }
  /** the start of a long text was shown, the rest cannot be parsed */
  restRefused = false
  async ready() {
    if (this.restRefused) throw new Error('failed to parse')
  }
  switchTo(id: string) {
    if (!this.tokens.has(id)) throw new Error(`document not open: ${id}`)
    this.current = id
  }
  close(id: string) {
    this.closed.push(id)
    this.bodies.delete(id)
    this.tokens.delete(id)
    this.saved.delete(id)
    if (this.current === id) this.current = null
  }
  getMarkdown() {
    this.getMarkdownCalls++
    return this.bodies.get(this.current!) ?? ''
  }
  getLoadedMarkdown(id: string) {
    const m = this.bodies.get(id)
    if (m === undefined) throw new Error(`document not open: ${id}`)
    return m
  }
  isModified(id: string) {
    const t = this.tokens.get(id)
    if (t === undefined) return false
    return this.saved.get(id) !== t
  }
  capture(id: string) {
    this.captureCalls++
    const t = this.tokens.get(id)
    if (t === undefined) throw new Error(`document not open: ${id}`)
    return { markdown: this.bodies.get(id)!, token: t }
  }
  markSaved(id: string, token: object) {
    if (!this.tokens.has(id)) throw new Error(`document not open: ${id}`)
    this.saved.set(id, token)
  }
  edit(id: string, markdown: string) {
    this.bodies.set(id, markdown)
    this.tokens.set(id, { n: ++this.seq })
  }
  undoAll(id: string, markdown: string) {
    this.bodies.set(id, markdown)
    this.tokens.set(id, this.saved.get(id)!)
  }
  view(): EditorView {
    throw new Error('no view in fake')
  }
  onChange() {
    return () => {}
  }
  setReadonly(r: boolean) {
    this.readOnlyCalls.push(r)
  }
  headings() {
    return []
  }
  scrollToPos() {}
  keepPlace() {}
  setResolver() {}
  setLinkHandler() {}
  setNoticeHandler() {}
  destroy() {}
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0))
async function settle() {
  for (let i = 0; i < 10; i++) await tick()
}

function setup(sm: SourceMapService = localSourceMap) {
  const files = new FakeFiles()
  const editor = new FakeEditor()
  const store = createDocumentStore(files, editor, sm)
  return { files, editor, store }
}

const asDoc = (r: Doc | { refused: string } | { failed: string }) => r as Doc

describe('document store', () => {
  test('open reads once, reaches rich mode, save of clean doc writes nothing', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'para one\n\npara two\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    expect(doc.mode).toBe('pending')
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.mode).toBe('rich')
    expect(store.current()!.id).toBe(doc.id)
    expect(await store.save(doc.id)).toBe(true)
    expect(files.writes.length).toBe(0)
  })

  test('opening same path twice: one read, same doc; case + slash insensitive', async () => {
    const { files, store } = setup()
    files.put('C:\\Dir\\a.md', 'x\n')
    const a = asDoc(await store.open('C:\\Dir\\a.md'))
    const b = asDoc(await store.open('c:/dir/a.md'))
    expect(a.id).toBe(b.id)
    expect(files.reads).toBe(1)
    expect(files.files.has('C:\\Dir\\a.md')).toBe(true)
  })

  test('missing file and too-large refusal do not read', async () => {
    const { files, store } = setup()
    expect(await store.open('C:\\none.md')).toEqual({ failed: '文件不存在' })
    files.put('C:\\big.md', 'x'.repeat(5 * 1024 * 1024 + 1))
    expect(await store.open('C:\\big.md')).toEqual({ refused: 'too-large' })
    expect(files.reads).toBe(0)
  })

  test('dirty save writes once and clears dirty', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n\nbeta\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'alpha\n\nbeta CHANGED\n')
    store.noteEdit(doc.id)
    expect(store.get(doc.id)!.dirty).toBe(true)
    expect(await store.save(doc.id)).toBe(true)
    expect(files.writes.length).toBe(1)
    expect(dec(files.writes[0].bytes)).toBe('alpha\n\nbeta CHANGED\n')
    expect(store.get(doc.id)!.dirty).toBe(false)
  })

  test('removed file: first save flags removed, second save recreates', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'alpha!\n')
    store.noteEdit(doc.id)
    files.remove('C:\\a.md')
    expect(await store.save(doc.id)).toBe(false)
    expect(store.get(doc.id)!.external).toBe('removed')
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('alpha!\n')
    expect(store.get(doc.id)!.external).toBe('none')
  })

  test('a replacement arriving before the watcher notification survives recreation', async () => {
    const { files, store } = setup()
    const path = 'C:\\a.md'
    files.put(path, 'original')
    const { id } = asDoc(await store.open(path))
    await store.ready(id)
    files.remove(path)
    files.fireChanged(path, 'removed')
    files.put(path, 'replacement')
    expect(await store.save(id)).toBe(false)
    expect(store.get(id)?.external).toBe('modified')
    expect(dec(files.files.get(path)!.bytes)).toBe('replacement')
  })

  test('keepMine accepts only the conflict version, even without another event', async () => {
    const { files, store, editor } = setup()
    const path = 'C:\\a.md'
    files.put(path, 'original')
    const { id } = asDoc(await store.open(path))
    await store.ready(id)
    editor.edit(id, 'mine\n')
    store.noteEdit(id)
    files.put(path, 'external v1')
    files.fireChanged(path, 'modified')
    await tick()
    expect(store.get(id)?.external).toBe('modified')
    files.put(path, 'external v2')
    store.keepMine(id)
    expect(await store.save(id)).toBe(false)
    expect(dec(files.files.get(path)!.bytes)).toBe('external v2')
    expect(store.get(id)?.external).toBe('modified')
    store.keepMine(id)
    expect(await store.save(id)).toBe(true)
  })

  test('externally modified file refuses, keepMine accepts that version', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'mine\n')
    store.noteEdit(doc.id)
    files.mutate('C:\\a.md', 'theirs\n')
    expect(await store.save(doc.id)).toBe(false)
    expect(store.get(doc.id)!.external).toBe('modified')
    expect(await store.save(doc.id)).toBe(false)
    store.keepMine(doc.id)
    expect(store.get(doc.id)!.external).toBe('none')
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('mine\n')
  })

  test('a change on disk while the save is being prepared is not overwritten', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const sm: SourceMapService = {
      buildBaseline: localSourceMap.buildBaseline,
      prepareSave: async (...a) => {
        await gate
        return localSourceMap.prepareSave(...a)
      },
    }
    const { files, editor, store } = setup(sm)
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'mine\n')
    store.noteEdit(doc.id)
    const saving = store.save(doc.id)
    await settle()
    // the save is now merging in the background; another program writes
    files.mutate('C:\\a.md', 'theirs\n')
    release()
    expect(await saving).toBe(false)
    expect(store.get(doc.id)!.external).toBe('modified')
    expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('theirs\n')
    expect(files.writes.length).toBe(0)
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('typing during in-flight save keeps dirty', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'alpha one\n')
    store.noteEdit(doc.id)
    files.holdWrites = true
    const saving = store.save(doc.id)
    await tick()
    editor.edit(doc.id, 'alpha one two\n')
    store.noteEdit(doc.id)
    files.releaseWrites()
    expect(await saving).toBe(true)
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('untitled: save refuses, saveAs writes and sets path/name', async () => {
    const { files, store } = setup()
    const doc = store.newUntitled()
    await store.ready(doc.id)
    await settle()
    expect(doc.name).toBe('未命名.md')
    expect(doc.path).toBeNull()
    expect(await store.save(doc.id)).toBe(false)
    expect(await store.saveAs(doc.id, 'C:\\new.md')).toBe(true)
    expect(files.writes.length).toBe(1)
    const d = store.get(doc.id)!
    expect(d.path).toBe('C:\\new.md')
    expect(d.name).toBe('new.md')
    expect(d.dirty).toBe(false)
    const doc2 = store.newUntitled()
    expect(doc2.name).toBe('未命名.md')
    const doc3 = store.newUntitled()
    expect(doc3.name).toBe('未命名 2.md')
  })

  test('saveAs to a path already open fails', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'a\n')
    files.put('C:\\b.md', 'b\n')
    const a = asDoc(await store.open('C:\\a.md'))
    const b = asDoc(await store.open('C:\\b.md'))
    await store.ready(a.id)
    await store.ready(b.id)
    await settle()
    expect(await store.saveAs(b.id, 'C:\\a.md')).toBe(false)
    expect(store.get(b.id)!.error).toBe('这个文件已经打开了')
  })

  test('appending the first body to a YAML-only file separates the closing delimiter', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\fm.md', '---\r\nname: x\r\n...')
    const { id } = asDoc(await store.open('C:\\fm.md'))
    await store.ready(id)
    editor.edit(id, 'body\n')
    store.noteEdit(id)
    expect(await store.save(id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('---\r\nname: x\r\n...\r\nbody\r\n')
  })

  test('front matter: edit dirties, save keeps crlf + delimiters, body untouched', async () => {
    const { files, store } = setup()
    files.put('C:\\fm.md', '---\r\nname: x\r\n---\r\nbody line\r\n')
    const doc = asDoc(await store.open('C:\\fm.md'))
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.hasFrontMatter).toBe(true)
    expect(store.frontMatterText(doc.id)).toBe('name: x')
    store.setFrontMatter(doc.id, 'name: y')
    expect(store.get(doc.id)!.dirty).toBe(true)
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('---\r\nname: y\r\n---\r\nbody line\r\n')
    store.setFrontMatter(doc.id, 'name: x2')
    store.setFrontMatter(doc.id, 'name: y')
    expect(store.get(doc.id)!.dirty).toBe(false)
    store.setFrontMatter(doc.id, '---')
    expect(await store.save(doc.id)).toBe(false)
    expect(store.get(doc.id)!.error).toBe('属性里不能有单独一行的 --- 或 ...')
  })

  test('source mode: unalignable doc saves only the edited span, crlf kept', async () => {
    const sm: SourceMapService = {
      buildBaseline: () => Promise.resolve(null),
      prepareSave: localSourceMap.prepareSave,
    }
    const { files, editor, store } = setup(sm)
    files.put('C:\\s.md', 'a\r\nb\r\nc\r\n')
    const doc = asDoc(await store.open('C:\\s.md'))
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.mode).toBe('source')
    expect(editor.closed).toContain(doc.id)
    expect(store.sourceText(doc.id)).toBe('a\nb\nc\n')
    store.setSourceText(doc.id, 'a\nB\nc\n')
    expect(store.get(doc.id)!.dirty).toBe(true)
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('a\r\nB\r\nc\r\n')
  })

  test('not-utf8 opens read-only source, cannot save', async () => {
    const { files, store } = setup()
    files.files.set('C:\\u.md', { bytes: new Uint8Array([0xff, 0xfe, 0x41]), mtimeMs: 1 })
    const doc = asDoc(await store.open('C:\\u.md'))
    await settle()
    expect(doc.mode).toBe('source')
    expect(doc.readOnly).toBe('not-utf8')
    expect(await store.save(doc.id)).toBe(false)
  })

  test('write failure keeps dirty and sets error', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'alpha!\n')
    store.noteEdit(doc.id)
    files.failWrites = true
    expect(await store.save(doc.id)).toBe(false)
    expect(store.get(doc.id)!.error).toBe('保存失败：io fail')
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('50 noteEdits without dirty change emit 0 times', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    let emits = 0
    store.subscribe(() => emits++)
    for (let i = 0; i < 50; i++) store.noteEdit(doc.id)
    expect(emits).toBe(0)
  })

  test('front-matter edit during in-flight save stays dirty, bytes use snapshot', async () => {
    const { files, store } = setup()
    files.put('C:\\fm.md', '---\nname: x\n---\nbody\n')
    const doc = asDoc(await store.open('C:\\fm.md'))
    await store.ready(doc.id)
    await settle()
    store.setFrontMatter(doc.id, 'name: y')
    files.holdWrites = true
    const saving = store.save(doc.id)
    await tick()
    store.setFrontMatter(doc.id, 'name: z')
    files.releaseWrites()
    expect(await saving).toBe(true)
    expect(dec(files.writes[0].bytes)).toContain('name: y')
    expect(dec(files.writes[0].bytes)).not.toContain('name: z')
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('source edit during in-flight save stays dirty, bytes use snapshot', async () => {
    const sm: SourceMapService = {
      buildBaseline: () => Promise.resolve(null),
      prepareSave: localSourceMap.prepareSave,
    }
    const { files, store } = setup(sm)
    files.put('C:\\s.md', 'a\r\nb\r\nc\r\n')
    const doc = asDoc(await store.open('C:\\s.md'))
    await store.ready(doc.id)
    await settle()
    store.setSourceText(doc.id, 'a\nB\nc\n')
    files.holdWrites = true
    const saving = store.save(doc.id)
    await tick()
    store.setSourceText(doc.id, 'a\nB\nCC\n')
    files.releaseWrites()
    expect(await saving).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('a\r\nB\r\nc\r\n')
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('keepMine survives a failed write while the disk version stays the same', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'mine\n')
    store.noteEdit(doc.id)
    files.mutate('C:\\a.md', 'theirs\n')
    expect(await store.save(doc.id)).toBe(false)
    store.keepMine(doc.id)
    files.failWrites = true
    expect(await store.save(doc.id)).toBe(false)
    files.failWrites = false
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('mine\n')
  })

  test('removed-but-clean doc: Ctrl+S recreates the file', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'alpha\n\nbeta\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.dirty).toBe(false)
    files.remove('C:\\a.md')
    files.fireChanged('C:\\a.md', 'removed')
    expect(store.get(doc.id)!.external).toBe('removed')
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('alpha\n\nbeta\n')
    expect(store.get(doc.id)!.external).toBe('none')
  })

  test('buildBaseline rejection falls back to source mode and ready resolves', async () => {
    const sm: SourceMapService = {
      buildBaseline: () => Promise.reject(new Error('worker died')),
      prepareSave: localSourceMap.prepareSave,
    }
    const { files, store } = setup(sm)
    files.put('C:\\s.md', 'para one\n')
    const doc = asDoc(await store.open('C:\\s.md'))
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.mode).toBe('source')
    expect(await store.save(doc.id)).toBe(true)
    expect(files.writes.length).toBe(0)
  })

  test('prepareSave rejection becomes a save error, save does not reject', async () => {
    const sm: SourceMapService = {
      buildBaseline: localSourceMap.buildBaseline,
      prepareSave: () => Promise.reject(new Error('prep died')),
    }
    const { files, editor, store } = setup(sm)
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'alpha!\n')
    store.noteEdit(doc.id)
    expect(await store.save(doc.id)).toBe(false)
    expect(store.get(doc.id)!.error).toBe('保存失败：prep died')
    expect(store.get(doc.id)!.dirty).toBe(true)
  })

  test('reloadFromDisk read failure sets error and keeps the doc as it was', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    files.remove('C:\\a.md')
    await store.reloadFromDisk(doc.id)
    expect(store.get(doc.id)!.error).toMatch(/^无法载入：/)
    expect(store.get(doc.id)!.mode).toBe('rich')
  })

  test('saveAs watches the new path and unwatches the old', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    expect(files.watched).toContain('C:\\a.md')
    editor.edit(doc.id, 'alpha!\n')
    store.noteEdit(doc.id)
    expect(await store.saveAs(doc.id, 'C:\\b.md')).toBe(true)
    expect(files.watched).toContain('C:\\b.md')
    expect(files.unwatched).toContain('C:\\a.md')
  })

  test('two concurrent opens of the same path: one read, same doc', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const [a, b] = await Promise.all([store.open('C:\\a.md'), store.open('C:\\a.md')])
    expect(asDoc(a).id).toBe(asDoc(b).id)
    expect(files.reads).toBe(1)
  })

  test('empty file: typing hello writes hello-newline', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\e.md', '')
    const doc = asDoc(await store.open('C:\\e.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'hello')
    store.noteEdit(doc.id)
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('hello\n')
  })

  test('front-matter-only file: typing writes front matter + hello-newline', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\f.md', '---\na: 1\n---\n')
    const doc = asDoc(await store.open('C:\\f.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'hello')
    store.noteEdit(doc.id)
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.writes[0].bytes)).toBe('---\na: 1\n---\nhello\n')
  })

  test('pending is read-only in the editor, rich unlocks it', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'alpha\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    expect(editor.readOnlyCalls[0]).toBe(true)
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.mode).toBe('rich')
    expect(editor.readOnlyCalls[editor.readOnlyCalls.length - 1]).toBe(false)
  })

  test('external modification on a non-current doc stops saveAll', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'a\n')
    files.put('C:\\b.md', 'b\n')
    const a = asDoc(await store.open('C:\\a.md'))
    const b = asDoc(await store.open('C:\\b.md'))
    await store.ready(a.id)
    await store.ready(b.id)
    await settle()
    editor.edit(a.id, 'a!\n')
    store.noteEdit(a.id)
    editor.edit(b.id, 'b!\n')
    store.noteEdit(b.id)
    files.mutate('C:\\a.md', 'a external\n')
    const ok = await store.saveAll(() => Promise.resolve(null))
    expect(ok).toBe(false)
    expect(store.get(a.id)!.external).toBe('modified')
    expect(files.writes.length).toBe(0)
    expect(store.get(b.id)!.dirty).toBe(true)
  })

  test('front matter edited back to the loaded original is clean', async () => {
    const { files, store } = setup()
    files.put('C:\\fm.md', '---\nname: x\n---\nbody\n')
    const doc = asDoc(await store.open('C:\\fm.md'))
    await store.ready(doc.id)
    await settle()
    store.setFrontMatter(doc.id, 'name: z')
    expect(store.get(doc.id)!.dirty).toBe(true)
    store.setFrontMatter(doc.id, 'name: x')
    expect(store.get(doc.id)!.dirty).toBe(false)
  })

  test('close activates next doc, reloadFromDisk refreshes', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'a\n')
    files.put('C:\\b.md', 'b\n')
    const a = asDoc(await store.open('C:\\a.md'))
    const b = asDoc(await store.open('C:\\b.md'))
    await store.ready(a.id)
    await store.ready(b.id)
    await settle()
    files.mutate('C:\\a.md', 'a2\n')
    store.close(b.id)
    expect(store.current()!.id).toBe(a.id)
    await store.reloadFromDisk(a.id)
    expect(store.get(a.id)!.external).toBe('none')
    await store.ready(a.id)
    await settle()
    expect(store.get(a.id)!.mode).toBe('rich')
    expect(store.get(a.id)!.dirty).toBe(false)
  })

  test('an edit made during an automatic reload survives the read', async () => {
    const { files, editor, store } = setup()
    const path = 'C:\\a.md'
    files.put(path, 'old\n')
    const { id } = asDoc(await store.open(path))
    await store.ready(id)
    const read = files.readFile.bind(files)
    let release!: () => void
    files.readFile = async (p) => {
      const result = await read(p)
      await new Promise<void>((resolve) => { release = resolve })
      return result
    }
    files.put(path, 'external\n')
    files.fireChanged(path, 'modified')
    await tick()
    editor.edit(id, 'mine\n')
    store.noteEdit(id)
    release()
    await tick()
    expect(store.get(id)).toMatchObject({ dirty: true, external: 'modified' })
    expect(editor.bodies.get(id)).toBe('mine\n')
  })

  test('oversized external files are not read on automatic or manual reload', async () => {
    const { files, editor, store } = setup()
    const path = 'C:\\a.md'
    files.put(path, 'old\n')
    const { id } = asDoc(await store.open(path))
    await store.ready(id)
    files.files.set(path, { bytes: new Uint8Array(5 * 1024 * 1024 + 1), mtimeMs: 2 })
    files.fireChanged(path, 'modified')
    await tick()
    expect(store.get(id)?.error).toContain('5MB')
    await store.reloadFromDisk(id)
    expect(files.reads).toBe(1)
    expect(editor.bodies.get(id)).toBe('old\n')
  })

  test('clean current doc auto-reloads on external modify, no banner', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'one\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    files.mutate('C:\\a.md', 'two\n')
    files.fireChanged('C:\\a.md', 'modified')
    await settle()
    await store.ready(doc.id)
    await settle()
    const d = store.get(doc.id)!
    expect(d.external).toBe('none')
    expect(d.dirty).toBe(false)
    expect(d.mode).toBe('rich')
    expect(editor.bodies.get(doc.id)).toBe('two\n')
  })

  test('clean background doc auto-reloads without touching the current doc', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'a\n')
    files.put('C:\\b.md', 'b\n')
    const a = asDoc(await store.open('C:\\a.md'))
    const b = asDoc(await store.open('C:\\b.md'))
    await store.ready(a.id)
    await store.ready(b.id)
    await settle()
    expect(store.current()!.id).toBe(b.id)
    files.mutate('C:\\a.md', 'a external\n')
    files.fireChanged('C:\\a.md', 'modified')
    await settle()
    // reloaded in the background: still clean, still not the current doc
    expect(store.get(a.id)!.external).toBe('none')
    expect(store.get(a.id)!.dirty).toBe(false)
    expect(store.current()!.id).toBe(b.id)
    expect(editor.current).toBe(b.id)
    // its pending body was swapped for the next activation
    store.activate(a.id)
    await store.ready(a.id)
    await settle()
    expect(editor.bodies.get(a.id)).toBe('a external\n')
  })

  test('dirty doc on external modify keeps content and flags modified', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'orig\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'mine\n')
    store.noteEdit(doc.id)
    files.mutate('C:\\a.md', 'theirs\n')
    files.fireChanged('C:\\a.md', 'modified')
    await settle()
    expect(store.get(doc.id)!.external).toBe('modified')
    expect(store.get(doc.id)!.dirty).toBe(true)
    expect(editor.bodies.get(doc.id)).toBe('mine\n')
  })

  test('own save event is ignored by mtime match', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'one\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'two\n')
    store.noteEdit(doc.id)
    expect(await store.save(doc.id)).toBe(true)
    files.fireChanged('C:\\a.md', 'modified')
    await settle()
    const d = store.get(doc.id)!
    expect(d.external).toBe('none')
    expect(d.dirty).toBe(false)
    expect(editor.bodies.get(doc.id)).toBe('two\n')
  })

  test('event during an in-flight save is rechecked after, no false flag', async () => {
    const { files, editor, store } = setup()
    files.put('C:\\a.md', 'one\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    editor.edit(doc.id, 'two\n')
    store.noteEdit(doc.id)
    files.holdWrites = true
    const saving = store.save(doc.id)
    await settle()
    expect(store.get(doc.id)!.saving).toBe(true)
    files.fireChanged('C:\\a.md', 'modified')
    files.releaseWrites()
    expect(await saving).toBe(true)
    await settle()
    expect(store.get(doc.id)!.external).toBe('none')
    // an external write racing the save is still caught afterwards: clean doc
    // auto-reloads
    files.mutate('C:\\a.md', 'outside\n')
    files.fireChanged('C:\\a.md', 'modified')
    await settle()
    await store.ready(doc.id)
    await settle()
    expect(store.get(doc.id)!.external).toBe('none')
    expect(editor.bodies.get(doc.id)).toBe('outside\n')
  })

  test('removed event flags removed, save recreates and clears it', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'one\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    files.remove('C:\\a.md')
    files.fireChanged('C:\\a.md', 'removed')
    await settle()
    expect(store.get(doc.id)!.external).toBe('removed')
    expect(await store.save(doc.id)).toBe(true)
    expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('one\n')
    expect(store.get(doc.id)!.external).toBe('none')
  })

  test('clean source-mode doc auto-reloads on external modify', async () => {
    const { files, store } = setup()
    files.put('C:\\a.md', 'x\n')
    const doc = asDoc(await store.open('C:\\a.md'))
    await store.ready(doc.id)
    await settle()
    // invalid utf-8 → source mode + not-utf8 readOnly
    const bad = new Uint8Array([0x80, 0x81, 0x41])
    files.files.set('C:\\b.bin', { bytes: bad, mtimeMs: 99 })
    const bin = asDoc(await store.open('C:\\b.bin'))
    await settle()
    expect(bin.mode).toBe('source')
    expect(bin.readOnly).toBe('not-utf8')
    const bad2 = new Uint8Array([0x80, 0x81, 0x42])
    files.files.set('C:\\b.bin', { bytes: bad2, mtimeMs: 100 })
    files.fireChanged('C:\\b.bin', 'modified')
    await settle()
    const d = store.get(bin.id)!
    expect(d.external).toBe('none')
    expect(d.dirty).toBe(false)
    expect(store.sourceText(bin.id)).toBe(dec(bad2))
  })

  // opens `path` with `text` and waits until it can be edited
  async function openText({ files, store }: ReturnType<typeof setup>, path: string, text: string) {
    files.put(path, text)
    const { id } = asDoc(await store.open(path))
    await store.ready(id)
    await settle()
    return id
  }
  function type({ editor, store }: ReturnType<typeof setup>, id: string, text: string) {
    editor.edit(id, text)
    store.noteEdit(id)
  }
  const noPlace = () => Promise.resolve(null)

  describe('a save that fails', () => {
    test('"save all" brings the document it could not save to the front', async () => {
      const app = setup()
      const a = await openText(app, 'C:\\a.md', 'a\n')
      const b = await openText(app, 'C:\\b.md', 'b\n')
      type(app, a, 'a!\n')
      app.files.mutate('C:\\a.md', 'theirs\n')
      expect(app.store.current()!.id).toBe(b)
      expect(await app.store.saveAll(noPlace)).toBe(false)
      expect(app.store.current()!.id).toBe(a)
      expect(app.store.current()!.external).toBe('modified')
    })

    test('a cancelled file picker during "save all" switches nothing', async () => {
      const app = setup()
      const untitled = app.store.newUntitled()
      await app.store.ready(untitled.id)
      await settle()
      const b = await openText(app, 'C:\\b.md', 'b\n')
      type(app, untitled.id, 'draft\n')
      expect(await app.store.saveAll(noPlace)).toBe(false)
      expect(app.store.current()!.id).toBe(b)
      expect(app.store.get(untitled.id)!.error).toBeNull()
    })

    test('a document whose folder is gone can be saved in another place', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\gone\\a.md', 'alpha\n')
      type(app, id, 'mine\n')
      files.remove('C:\\gone\\a.md')
      files.goneDirs.push('C:\\gone')
      const asked: string[] = []
      const pick = (d: Doc) => {
        asked.push(d.name)
        return Promise.resolve('C:\\other\\b.md')
      }
      // first it says that the file is gone; only a second try asks for a place
      expect(await store.saveAll(pick)).toBe(false)
      expect(store.get(id)!.external).toBe('removed')
      expect(asked).toEqual([])
      expect(await store.saveAll(noPlace)).toBe(false)
      expect(store.get(id)!.dirty).toBe(true)
      expect(await store.saveAll(pick)).toBe(true)
      expect(asked).toEqual(['a.md'])
      expect(dec(files.files.get('C:\\other\\b.md')!.bytes)).toBe('mine\n')
      expect(store.get(id)).toMatchObject({ name: 'b.md', external: 'none', error: null, dirty: false })
    })

    test('a link whose target is gone: refused without an error, and asks all the same', async () => {
      const app = setup()
      const id = await openText(app, 'C:\\link.md', 'alpha\n')
      type(app, id, 'mine\n')
      app.files.writeFileIfUnchanged = async () => ({ conflict: 'removed' as const, current: null })
      expect(await app.store.saveOrAsk(id, noPlace)).toBe('failed')
      expect(await app.store.saveOrAsk(id, noPlace)).toBe('cancelled')
      expect(await app.store.saveOrAsk(id, () => Promise.resolve('C:\\b.md'))).toBe('saved')
      expect(dec(app.files.files.get('C:\\b.md')!.bytes)).toBe('mine\n')
    })

    test('a removed document with text that cannot be saved anywhere asks for no place', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\a.md', '---\nname: x\n---\nbody\n')
      store.setFrontMatter(id, '---')
      files.remove('C:\\a.md')
      files.fireChanged('C:\\a.md', 'removed')
      let asked = 0
      const pick = () => {
        asked++
        return Promise.resolve('C:\\b.md')
      }
      expect(await store.saveAll(pick)).toBe(false)
      expect(asked).toBe(0)
    })

    test('its error is over once the edit has been undone and saved', async () => {
      const app = setup()
      const id = await openText(app, 'C:\\a.md', '---\nname: x\n---\nbody\n')
      app.store.setFrontMatter(id, 'name: y')
      app.files.failWrites = true
      expect(await app.store.save(id)).toBe(false)
      expect(app.store.get(id)!.error).toBe('保存失败：io fail')
      app.store.setFrontMatter(id, 'name: x')
      expect(await app.store.save(id)).toBe(true)
      expect(app.store.get(id)!.error).toBeNull()
    })
  })

  describe('recheck finds what the watcher missed', () => {
    const recheck = async ({ store }: ReturnType<typeof setup>) => {
      store.recheck()
      await settle()
    }

    test('nothing changed, or the disk does not answer: nothing happens', async () => {
      const app = setup()
      const a = await openText(app, 'C:\\a.md', 'a\n')
      const b = await openText(app, 'C:\\b.md', 'b\n')
      type(app, b, 'b!\n')
      let emits = 0
      app.store.subscribe(() => emits++)
      await recheck(app)
      app.files.unreachable = true
      await recheck(app)
      expect(emits).toBe(0)
      expect(app.files.reads).toBe(2)
      expect([app.store.get(a)!.error, app.store.get(b)!.external]).toEqual([null, 'none'])
    })

    test('an unplugged drive is not a deleted file', async () => {
      const app = setup()
      const id = await openText(app, 'E:\\a.md', 'a\n')
      app.files.remove('E:\\a.md')
      app.files.driveAway = true
      await recheck(app)
      expect(app.store.get(id)!.external).toBe('none')
      app.files.driveAway = false
      await recheck(app)
      expect(app.store.get(id)!.external).toBe('removed')
    })

    test('a clean document is reloaded, an edited one is flagged', async () => {
      const app = setup()
      const a = await openText(app, 'C:\\a.md', 'a\n')
      const b = await openText(app, 'C:\\b.md', 'b\n')
      type(app, a, 'mine\n')
      app.files.mutate('C:\\a.md', 'theirs\n')
      app.files.mutate('C:\\b.md', 'new\n')
      await recheck(app)
      expect(app.store.get(a)).toMatchObject({ external: 'modified', dirty: true })
      expect(app.editor.bodies.get(a)).toBe('mine\n')
      expect(app.store.get(b)).toMatchObject({ external: 'none', dirty: false })
      expect(app.editor.bodies.get(b)).toBe('new\n')
    })

    test('a removed document that is back is loaded and watched again', async () => {
      const app = setup()
      const { files, store, editor } = app
      const id = await openText(app, 'C:\\a.md', 'a\n')
      files.remove('C:\\a.md')
      await recheck(app)
      expect(store.get(id)!.external).toBe('removed')
      files.put('C:\\a.md', 'back\n')
      files.watched = []
      await recheck(app)
      expect(store.get(id)!.external).toBe('none')
      expect(editor.bodies.get(id)).toBe('back\n')
      expect(files.watched).toEqual(['C:\\a.md'])
    })

    test('a removed document that is back unchanged keeps its edits without a conflict', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\a.md', 'a\n')
      type(app, id, 'mine\n')
      const file = files.files.get('C:\\a.md')!
      files.remove('C:\\a.md')
      files.fireChanged('C:\\a.md', 'removed')
      files.files.set('C:\\a.md', file)
      await recheck(app)
      expect(store.get(id)).toMatchObject({ external: 'none', dirty: true })
      expect(await store.save(id)).toBe(true)
      expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('mine\n')
    })

    test('it does not cancel a load that the user asked for', async () => {
      const app = setup()
      const { files, store, editor } = app
      const id = await openText(app, 'C:\\a.md', 'a\n')
      type(app, id, 'mine\n')
      files.mutate('C:\\a.md', 'theirs\n')
      await recheck(app)
      let release!: () => void
      files.slow.set('C:\\a.md', new Promise((r) => { release = r }))
      const loading = store.reloadFromDisk(id)
      await tick()
      await recheck(app)
      release()
      await loading
      expect(store.get(id)).toMatchObject({ external: 'none', dirty: false })
      expect(editor.bodies.get(id)).toBe('theirs\n')
    })

    test('nor does a watcher event, which is looked at after it', async () => {
      for (const kind of ['modified', 'removed'] as const) {
        const app = setup()
        const { files, store, editor } = app
        const id = await openText(app, 'C:\\a.md', 'a\n')
        type(app, id, 'mine\n')
        files.mutate('C:\\a.md', 'theirs\n')
        await recheck(app)
        const read = files.readFile.bind(files)
        let release!: () => void
        files.readFile = async (p) => {
          const result = await read(p)
          await new Promise<void>((r) => { release = r })
          return result
        }
        const loading = store.reloadFromDisk(id)
        await tick()
        files.readFile = read
        // newer than what was just read
        files.mutate('C:\\a.md', 'theirs again\n')
        files.fireChanged('C:\\a.md', kind)
        await settle()
        release()
        await loading
        await settle()
        expect(store.get(id)).toMatchObject({ external: 'none', dirty: false })
        expect(editor.bodies.get(id)).toBe('theirs again\n')
      }
    })

    test('a question on screen waits for its answer, even when the edits were undone', async () => {
      const app = setup()
      const { files, store, editor } = app
      const id = await openText(app, 'C:\\a.md', 'a\n')
      type(app, id, 'mine\n')
      files.mutate('C:\\a.md', 'theirs\n')
      files.fireChanged('C:\\a.md', 'modified')
      await settle()
      editor.undoAll(id, 'a\n')
      store.noteEdit(id)
      files.mutate('C:\\a.md', 'theirs again\n')
      await recheck(app)
      expect(store.get(id)).toMatchObject({ external: 'modified', dirty: false })
      expect(editor.bodies.get(id)).toBe('a\n')
      // "keep mine" is meant for the version that is on the disk now
      type(app, id, 'mine\n')
      store.keepMine(id)
      expect(await store.save(id)).toBe(true)
      expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('mine\n')
    })

    test('files with a version the watcher did not tell of are watched again', async () => {
      const app = setup()
      const { files, store, editor } = app
      const clean = await openText(app, 'C:\\skill\\a.md', 'a\n')
      const edited = await openText(app, 'C:\\skill\\b.md', 'b\n')
      await openText(app, 'C:\\other\\c.md', 'c\n')
      type(app, edited, 'mine\n')
      // another folder has taken the place of C:\skill
      files.mutate('C:\\skill\\a.md', 'new a\n')
      files.mutate('C:\\skill\\b.md', 'new b\n')
      files.watched = []
      await recheck(app)
      expect(files.watched).toEqual(['C:\\skill\\a.md', 'C:\\skill\\b.md'])
      expect(store.get(clean)).toMatchObject({ external: 'none', dirty: false, loadVersion: 1 })
      store.activate(clean)
      expect(editor.bodies.get(clean)).toBe('new a\n')
      expect(store.get(edited)).toMatchObject({ external: 'modified', dirty: true })
      // not again with every focus
      files.watched = []
      await recheck(app)
      expect(files.watched).toEqual([])
    })

    test('after a save, the other name of a hard-linked file follows', async () => {
      const app = setup()
      const { files, editor } = app
      const claude = await openText(app, 'C:\\CLAUDE.md', 'one\n')
      const agents = await openText(app, 'C:\\AGENTS.md', 'one\n')
      const write = files.writeFileIfUnchanged.bind(files)
      files.writeFileIfUnchanged = async (...args) => {
        const done = await write(...args)
        files.files.set('C:\\CLAUDE.md', files.files.get('C:\\AGENTS.md')!)
        return done
      }
      type(app, agents, 'two\n')
      expect(await app.store.save(agents)).toBe(true)
      await settle()
      app.store.activate(claude)
      await settle()
      expect(editor.bodies.get(claude)).toBe('two\n')
    })

    test('a file written again after it was removed is watched again', async () => {
      const app = setup()
      const id = await openText(app, 'C:\\a.md', 'a\n')
      app.files.remove('C:\\a.md')
      app.files.fireChanged('C:\\a.md', 'removed')
      app.files.watched = []
      expect(await app.store.save(id)).toBe(true)
      expect(app.files.watched).toEqual(['C:\\a.md'])
    })
  })

  describe('the report that follows when a file gets watched', () => {
    test('brings a change made between reading and watching', async () => {
      const app = setup()
      const { files, store, editor } = app
      files.put('C:\\a.md', 'half\n')
      const read = files.readFile.bind(files)
      files.readFile = async (p) => {
        const result = await read(p)
        files.readFile = read
        files.mutate('C:\\a.md', 'whole\n')
        return result
      }
      const { id } = asDoc(await store.open('C:\\a.md'))
      await settle()
      expect(store.get(id)).toMatchObject({ mode: 'rich', external: 'none', dirty: false })
      expect(editor.bodies.get(id)).toBe('whole\n')
    })

    test('disturbs nobody when nothing has changed', async () => {
      const app = setup()
      const { files, store, editor } = app
      const path = 'C:\\a.md'
      const id = await openText(app, path, 'a\n')
      type(app, id, 'mine\n')
      files.holdWrites = true
      const saving = store.save(id)
      await settle()
      await files.watchFile(path)
      await settle()
      type(app, id, 'mine too\n')
      files.releaseWrites()
      expect(await saving).toBe(true)
      await settle()
      let emits = 0
      store.subscribe(() => emits++)
      await files.watchFile(path)
      await settle()
      expect(emits).toBe(0)
      expect(files.reads).toBe(1)
      expect(store.get(id)).toMatchObject({ external: 'none', dirty: true, loadVersion: 0 })
      expect(editor.bodies.get(id)).toBe('mine too\n')
    })
  })

  describe('a text the editor cannot take is shown as source', () => {
    test('when it is opened; the document that was in front can still be saved', async () => {
      const app = setup()
      const { files, store, editor } = app
      const a = await openText(app, 'C:\\a.md', 'a\n')
      type(app, a, 'mine\n')
      editor.refused = 'deep'
      const id = await openText(app, 'C:\\deep.md', '---\r\nname: x\r\n---\r\ndeep\r\n')
      expect(store.current()).toMatchObject({ id, mode: 'source', dirty: false, readOnly: null })
      expect(store.sourceText(id)).toBe('---\nname: x\n---\ndeep\n')
      store.setSourceText(id, '---\nname: x\n---\ndeep!\n')
      expect(await store.save(id)).toBe(true)
      expect(dec(files.files.get('C:\\deep.md')!.bytes)).toBe('---\r\nname: x\r\n---\r\ndeep!\r\n')
      store.activate(a)
      expect(store.current()).toMatchObject({ id: a, mode: 'rich', dirty: true })
      expect(await store.save(a)).toBe(true)
      expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('mine\n')
    })

    test('when only the later part of a long text is the cause', async () => {
      const app = setup()
      app.editor.restRefused = true
      const id = await openText(app, 'C:\\long.md', 'long\n')
      expect(app.store.get(id)).toMatchObject({ mode: 'source', dirty: false })
      expect(app.store.sourceText(id)).toBe('long\n')
    })

    test('when another program writes it, into the shown document or one behind it', async () => {
      const app = setup()
      const { files, store, editor } = app
      const behind = await openText(app, 'C:\\b.md', 'b\n')
      const shown = await openText(app, 'C:\\a.md', 'a\n')
      editor.refused = 'deep'
      for (const [path, id] of [['C:\\a.md', shown], ['C:\\b.md', behind]]) {
        files.mutate(path, 'deep\n')
        files.fireChanged(path, 'modified')
        await settle()
        store.activate(id)
        await store.ready(id)
        expect(store.get(id)).toMatchObject({ mode: 'source', external: 'none', dirty: false })
        expect(store.sourceText(id)).toBe('deep\n')
        // and it goes back when the text is an ordinary one again
        files.mutate(path, 'flat\n')
        files.fireChanged(path, 'modified')
        await settle()
        expect(store.get(id)!.mode).toBe('rich')
        expect(editor.bodies.get(id)).toBe('flat\n')
      }
    })
  })

  test('a document closed while it is being written is saved and leaves nothing behind', async () => {
    const app = setup()
    const { files, store } = app
    const closeDuring = async (id: string, save: () => Promise<boolean>) => {
      files.holdWrites = true
      const saving = save()
      await settle()
      store.close(id)
      files.releaseWrites()
      return saving
    }
    const a = await openText(app, 'C:\\a.md', 'a\n')
    type(app, a, 'mine\n')
    expect(await closeDuring(a, () => store.save(a))).toBe(true)
    expect(dec(files.files.get('C:\\a.md')!.bytes)).toBe('mine\n')
    // under a new name: nobody watches it, and the name is free
    const b = await openText(app, 'C:\\b.md', 'b\n')
    expect(await closeDuring(b, () => store.saveAs(b, 'C:\\new.md'))).toBe(true)
    expect(files.watched).not.toContain('C:\\new.md')
    const c = await openText(app, 'C:\\c.md', 'c\n')
    expect(await store.saveAs(c, 'C:\\new.md')).toBe(true)
  })

  describe('a document saved under the name of a file that is being opened stays the only one', () => {
    test('when the file has been read only after the save', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\draft.md', 'draft\n')
      await openText(app, 'C:\\b.md', 'b\n')
      files.put('C:\\x.md', 'old x\n')
      let release!: () => void
      files.slow.set('C:\\x.md', new Promise((r) => { release = r }))
      const opening = store.open('C:\\x.md')
      await tick()
      expect(await store.saveAs(id, 'C:\\x.md')).toBe(true)
      release()
      expect(asDoc(await opening).id).toBe(id)
      expect(store.current()!.id).toBe(id)
      expect(store.snapshot().docs.map((d) => d.name)).toEqual(['x.md', 'b.md'])
    })

    test('when the file is chosen while the save is writing', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\draft.md', 'draft\n')
      await openText(app, 'C:\\b.md', 'b\n')
      files.put('C:\\x.md', 'old x\n')
      files.holdWrites = true
      const saving = store.saveAs(id, 'C:\\x.md')
      await settle()
      const opening = store.open('C:\\x.md')
      await settle()
      files.releaseWrites()
      expect(await saving).toBe(true)
      expect(asDoc(await opening).id).toBe(id)
      expect(store.snapshot().docs.map((d) => d.name)).toEqual(['x.md', 'b.md'])
    })

    test('and a save that failed leaves the name free', async () => {
      const app = setup()
      const { files, store } = app
      const id = await openText(app, 'C:\\draft.md', 'draft\n')
      files.failWrites = true
      expect(await store.saveAs(id, 'C:\\x.md')).toBe(false)
      expect(await store.saveAs(id, 'c:\\DRAFT.md')).toBe(false)
      files.failWrites = false
      const x = await openText(app, 'C:\\x.md', 'x\n')
      expect(x).not.toBe(id)
      expect(asDoc(await store.open('C:\\draft.md')).id).toBe(id)
    })
  })

  describe('the last file chosen stays in front', () => {
    // files that finish reading only when told to
    function slowFiles(app: ReturnType<typeof setup>, ...names: string[]) {
      const done: Record<string, () => void> = {}
      for (const name of names) {
        app.files.put(`C:\\${name}.md`, `${name}\n`)
        app.files.slow.set(`C:\\${name}.md`, new Promise((r) => { done[name] = r }))
      }
      return done
    }
    const front = ({ store }: ReturnType<typeof setup>) => store.current()?.name

    test('a file that was slow to read stays behind the one chosen after it', async () => {
      const app = setup()
      const done = slowFiles(app, 'slow')
      const slow = app.store.open('C:\\slow.md')
      await openText(app, 'C:\\fast.md', 'fast\n')
      done.slow()
      const { id } = asDoc(await slow)
      await settle()
      expect(front(app)).toBe('fast.md')
      expect(app.editor.current).toBe(app.store.current()!.id)
      // it is complete all the same
      app.store.activate(id)
      await app.store.ready(id)
      await settle()
      expect(app.store.get(id)!.mode).toBe('rich')
      expect(app.editor.bodies.get(id)).toBe('slow\n')
    })

    test('several at once: the last one, in whatever order they are read', async () => {
      const app = setup()
      const done = slowFiles(app, 'a', 'b', 'c')
      const all = ['a', 'b', 'c'].map((n) => app.store.open(`C:\\${n}.md`))
      for (const n of ['c', 'a', 'b']) {
        done[n]()
        await settle()
      }
      await Promise.all(all)
      expect(front(app)).toBe('c.md')
      expect(app.store.snapshot().docs.map((d) => d.name)).toEqual(['a.md', 'b.md', 'c.md'])
    })

    test('a second click on a file that is still being read counts', async () => {
      const app = setup()
      const done = slowFiles(app, 'slow')
      void app.store.open('C:\\slow.md')
      await openText(app, 'C:\\fast.md', 'fast\n')
      const again = app.store.open('C:\\slow.md')
      done.slow()
      await again
      expect(front(app)).toBe('slow.md')
    })

    test('one that cannot be opened keeps nobody from the front', async () => {
      const app = setup()
      const done = slowFiles(app, 'slow')
      const slow = app.store.open('C:\\slow.md')
      expect(await app.store.open('C:\\none.md')).toEqual({ failed: '文件不存在' })
      done.slow()
      await slow
      expect(front(app)).toBe('slow.md')
    })

    test('a new document stays in front of a file still being read', async () => {
      const app = setup()
      const done = slowFiles(app, 'slow')
      const slow = app.store.open('C:\\slow.md')
      const untitled = app.store.newUntitled()
      done.slow()
      const { id } = asDoc(await slow)
      expect(front(app)).toBe(untitled.name)
      // closing it leaves the other one to be shown
      app.store.close(untitled.id)
      expect(app.store.current()!.id).toBe(id)
    })
  })
})
