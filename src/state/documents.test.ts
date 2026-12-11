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
    const f = this.files.get(path)
    return f ? { mtimeMs: f.mtimeMs, size: f.bytes.length } : null
  }
  async readFile(path: string) {
    this.reads++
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
  async pathKind() {
    return null
  }
  async listMarkdownTree() {
    return []
  }
  async watchFile(path: string) {
    this.watched.push(path)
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
  private seq = 0

  open(id: string, markdown: string) {
    const t = { n: ++this.seq }
    this.bodies.set(id, markdown)
    this.tokens.set(id, t)
    this.saved.set(id, t)
    this.current = id
  }
  holdFullLoads() {
    return () => {}
  }
  async ready() {}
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
    this.saved.set(id, token)
  }
  edit(id: string, markdown: string) {
    this.bodies.set(id, markdown)
    this.tokens.set(id, { n: ++this.seq })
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
  setResolver() {}
  setLinkHandler() {}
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
})
