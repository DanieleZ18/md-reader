import { describe, expect, test } from 'vitest'
import { mountApp } from './mountApp'
import { page } from 'vitest/browser'
import { splitBlocks } from '../src/lib/sourceMap'
import fixture from './fixtures-source/unalignable.md?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

// constructs tried as unalignable fixtures; the probe reports which ones
// actually land in source mode under the real editor + worker pipeline
const CANDIDATES: Record<string, string> = {
  'footnote-multi-para': '[^a]\n\n[^a]: first\n\n    second para\n',
  'footnote-blocks': '[^a]\n\n[^a]: first\n\n    > quote\n\n    - item\n',
  'refdef': 'text [x]\n\n[x]: /url "title"\n\npara\n',
  'html-blank': '<div>\n\npara inside\n\n</div>\n',
  'deflist': 'Term\n:   def one\n\n:   def two\n',
  'footnote-inline-block': '[^a]\n\n[^a]: line\n  continuation\n',
}

describe('source mode', () => {
  test('probe: which constructs are unalignable', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    const modes: Record<string, string> = {}
    for (const [name, md] of Object.entries(CANDIDATES)) {
      const path = `D:\\probe\\${name}.md`
      files.put(path, md)
      const r = await store.open(path)
      if ('id' in r) {
        await store.ready(r.id)
        await waitFor(() => store.get(r.id)?.mode !== 'pending')
        modes[name] = store.get(r.id)!.mode
      }
    }
    console.log('PROBE', JSON.stringify(modes))
    expect(Object.values(modes)).toContain('source')
  }, 60_000)

  test('fixture opens in source mode and one-char edit saves only that span', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    files.put('D:\\test\\unalignable.md', fixture)
    const r = await store.open('D:\\test\\unalignable.md')
    expect('id' in r).toBe(true)
    if (!('id' in r)) return
    await store.ready(r.id)
    await waitFor(() => store.get(r.id)?.mode !== 'pending')
    expect(store.get(r.id)!.mode).toBe('source')
    expect(store.sourceText(r.id)).toBe(fixture.replace(/\r\n?/g, '\n'))
    const lf = fixture.replace(/\r\n?/g, '\n')
    const pos = lf.lastIndexOf('para') + 1
    store.setSourceText(r.id, lf.slice(0, pos) + '⟦X⟧' + lf.slice(pos + 1))
    expect(store.get(r.id)!.dirty).toBe(true)
    expect(await store.save(r.id)).toBe(true)
    const out = files.text('D:\\test\\unalignable.md')
    const a = splitBlocks(fixture).blocks.map((b) => b.text)
    const b = splitBlocks(out).blocks.map((b) => b.text)
    expect(b.length).toBe(a.length)
    const changed = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x !== y)
    expect(changed.length).toBe(1)
    expect(changed[0][1]).toContain('⟦X⟧')
    expect(store.get(r.id)!.dirty).toBe(false)
  }, 60_000)
})
