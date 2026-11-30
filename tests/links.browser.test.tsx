import { describe, expect, test } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { mountApp } from './mountApp'
import { classifyImage, classifyLink, remoteImagePlaceholder } from '../src/lib/mediaUrl'
import type { DocumentStore } from '../src/state/documents'
import type { EditorHandle } from '../src/editor/createEditor'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

// same wiring as main.tsx
function wireLinks(store: DocumentStore, editor: EditorHandle) {
  editor.setLinkHandler((docId, href) => {
    const t = classifyLink(docId !== null ? store.get(docId)?.path : null, href)
    if (t.kind === 'http') {
      void invoke('open_external', { url: t.url }).catch(() => {})
    } else if (t.kind === 'local') {
      void store.open(t.path)
    }
  })
  editor.setResolver((docId, url) => {
    const t = classifyImage(docId !== null ? store.get(docId)?.path : null, url)
    if (t.kind === 'remote') return remoteImagePlaceholder(url)
    if (t.kind === 'local') return `asset://localhost/${t.path}`
    return url
  })
}

// mountApp appends a fresh root per test; take the LAST mounted app
const visibleDoc = () => {
  const all = document.querySelectorAll('.mdr-editor-slot:not([hidden]) .ProseMirror')
  return all[all.length - 1] as HTMLElement
}

describe('links and images', () => {
  test('ctrl+click on a local md link opens the file; plain click does not', async () => {
    const { editor, store, files } = await mountApp({
      markdown: 'see [other](other.md) now\n',
      name: 'doc.md',
    })
    files.put('D:\\test\\other.md', 'target\n')
    wireLinks(store, editor)
    const a = visibleDoc().querySelector('a') as HTMLElement
    expect(a).not.toBeNull()

    // plain click: only the caret moves, nothing opens
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: false }))
    await sleep(200)
    expect(store.snapshot().docs.length).toBe(1)

    a.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
    await waitFor(() => store.snapshot().docs.some((d) => d.name === 'other.md'))
  })

  test('local image renders via asset url, remote image becomes a placeholder', async () => {
    for (const md of ['![local](pic.png)\n', '![net](https://example.com/a.png)\n']) {
      const m = await mountApp({ markdown: md, name: 'doc.md' })
      await m.store.ready(m.store.snapshot().docs[0].id)
      // image-only paragraphs must stay in rich mode (baseline matches by URL)
      expect(m.store.snapshot().docs[0].mode).toBe('rich')
    }
    // wire the resolver BEFORE the doc opens, like main.tsx does
    const { editor, store, files } = await mountApp({})
    wireLinks(store, editor)
    files.put(
      'D:\\test\\doc.md',
      '![local](pic.png)\n\nmid ![inl](in.png) text\n\n![net](https://example.com/a.png)\n',
    )
    const r = await store.open('D:\\test\\doc.md')
    if ('id' in r) await store.ready(r.id)

    const doc = visibleDoc()
    await waitFor(() => doc.querySelectorAll('img').length >= 3)
    const srcs = [...doc.querySelectorAll('img')].map((i) => i.getAttribute('src') ?? '')
    // block + inline local images both resolve to asset:
    expect(srcs.some((s) => s.includes('asset://localhost/') && s.includes('pic.png'))).toBe(true)
    expect(srcs.some((s) => s.includes('asset://localhost/') && s.includes('in.png'))).toBe(true)
    // remote: inline svg placeholder, never a real network fetch
    const net = srcs.find((s) => s.includes('data:image/svg'))
    expect(net).not.toBeUndefined()
    expect(decodeURIComponent(net!)).toContain('网络图片未加载')
    expect(decodeURIComponent(net!)).toContain('example.com')
    expect(srcs.every((s) => !s.startsWith('http'))).toBe(true)
  })

  test('ctrl held adds the pointer class on the editor host', async () => {
    const { editor } = await mountApp({ markdown: '[x](a.md)\n' })
    // every mounted app's editor lives in the first #editor-host element
    const host = document.getElementById('editor-host')!
    expect(host.classList.contains('mdr-ctrl')).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }))
    expect(host.classList.contains('mdr-ctrl')).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false }))
    expect(host.classList.contains('mdr-ctrl')).toBe(false)
    void editor
  })
})
