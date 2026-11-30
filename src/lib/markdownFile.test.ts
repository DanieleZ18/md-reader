import { expect, test } from 'vitest'
import { frontMatterInner, parseFile, rebuildFrontMatter, serializeFile } from './markdownFile'

const enc = (s: string) => new TextEncoder().encode(s)

test('roundtrip is byte-identical', () => {
  for (const s of ['', 'a', '# t\r\n\r\nbody\r\n', '---\na: 1\n---\n# t\n', '\uFEFF# t\n', '---\na: 1\n---\n']) {
    const p = parseFile(enc(s)); if (!p.ok) throw new Error('not ok')
    expect(serializeFile(p)).toEqual(enc(s))
  }
})
test('front matter split', () => {
  const p = parseFile(enc('---\r\nname: x\r\n---\r\n# t\r\n'))
  expect(p).toMatchObject({ ok: true, bom: false, eol: '\r\n', frontMatter: '---\r\nname: x\r\n---\r\n', body: '# t\r\n' })
})
test('unterminated front matter is body', () => {
  expect(parseFile(enc('---\na: 1\n# t\n'))).toMatchObject({ frontMatter: null, body: '---\na: 1\n# t\n' })
})
test('horizontal rule mid-file is not front matter', () => {
  expect(parseFile(enc('# t\n\n---\n\nx\n'))).toMatchObject({ frontMatter: null })
})
test('bom detected and stripped from body', () => {
  expect(parseFile(enc('\uFEFF# t\n'))).toMatchObject({ bom: true, body: '# t\n' })
})
test('invalid utf-8 rejected', () => {
  expect(parseFile(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toEqual({ ok: false, reason: 'not-utf8' })
})
test('frontMatterInner', () => {
  expect(frontMatterInner('---\n---\n')).toBe('')
  expect(frontMatterInner('---\r\nname: x\r\n---\r\n')).toBe('name: x')
  expect(frontMatterInner('---\na: 1\nb: 2\n...\n')).toBe('a: 1\nb: 2')
  expect(frontMatterInner('---\nname: x\n---')).toBe('name: x')
})
test('rebuildFrontMatter: unchanged inner returns original', () => {
  const fm = '---\r\nname: x\r\n---\r\n'
  expect(rebuildFrontMatter(fm, 'name: x', '\r\n')).toBe(fm)
})
test('rebuildFrontMatter: changed value keeps crlf + delimiters', () => {
  const fm = '---\r\nname: x\r\n---\r\n'
  expect(rebuildFrontMatter(fm, 'name: y', '\r\n')).toBe('---\r\nname: y\r\n---\r\n')
})
test('rebuildFrontMatter: empty inner', () => {
  expect(rebuildFrontMatter('---\r\nname: x\r\n---\r\n', '', '\r\n')).toBe('---\r\n---\r\n')
})
test('rebuildFrontMatter: closing ... line', () => {
  expect(rebuildFrontMatter('---\na: 1\n...\n', 'a: 2', '\n')).toBe('---\na: 2\n...\n')
})
test('rebuildFrontMatter: no trailing eol at eof', () => {
  expect(rebuildFrontMatter('---\na: 1\n---', 'a: 2', '\n')).toBe('---\na: 2\n---')
  expect(rebuildFrontMatter('---\na: 1\n---', 'a: 1', '\n')).toBe('---\na: 1\n---')
})
test('rebuildFrontMatter: mixed eol inner normalizes to eol', () => {
  expect(rebuildFrontMatter('---\na: 1\n---\n', 'a: 1\nb: 2', '\r\n')).toBe('---\na: 1\r\nb: 2\r\n---\n')
})
