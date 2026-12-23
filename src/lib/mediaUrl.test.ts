import { describe, expect, test } from 'vitest'
import {
  classifyImage,
  classifyLink,
  remoteImagePlaceholder,
  resolveDocPath,
} from './mediaUrl'

const DOC = 'D:\\notes\\sub\\doc.md'

describe('classifyLink', () => {
  test('http and https go to the browser', () => {
    expect(classifyLink(DOC, 'https://a.b/c.md')).toEqual({
      kind: 'http',
      url: 'https://a.b/c.md',
    })
    expect(classifyLink(DOC, 'HTTP://x')).toEqual({ kind: 'http', url: 'HTTP://x' })
  })
  test('relative md path resolves against the doc dir', () => {
    expect(classifyLink(DOC, 'other.md')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\sub\\other.md',
    })
    expect(classifyLink(DOC, '../up.md')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\up.md',
    })
    expect(classifyLink(DOC, './a/b.markdown')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\sub\\a\\b.markdown',
    })
  })
  test('percent escapes and fragments', () => {
    expect(classifyLink(DOC, 'my%20doc.md#sec')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\sub\\my doc.md',
    })
  })
  test('an encoded hash and literal percent escape belong to the filename', () => {
    expect(classifyLink(DOC, 'a%23b%2520c.md#section')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\sub\\a#b%20c.md',
    })
  })
  test('windows absolute path', () => {
    expect(classifyLink(DOC, 'C:/abs/x.md')).toEqual({
      kind: 'local',
      path: 'C:\\abs\\x.md',
    })
    expect(classifyLink(DOC, 'D:\\abs\\y.md')).toEqual({
      kind: 'local',
      path: 'D:\\abs\\y.md',
    })
  })
  test('mailto and other schemes are ignored', () => {
    expect(classifyLink(DOC, 'mailto:a@b.c')).toEqual({ kind: 'ignore' })
    expect(classifyLink(DOC, 'ftp://x/y.md')).toEqual({ kind: 'ignore' })
    expect(classifyLink(DOC, 'readme.txt')).toEqual({ kind: 'ignore' })
    expect(classifyLink(DOC, '#anchor')).toEqual({ kind: 'ignore' })
  })
  test('no doc path: relative links ignored, absolute still work', () => {
    expect(classifyLink(null, 'a.md')).toEqual({ kind: 'ignore' })
    expect(classifyLink(undefined, 'C:/a.md')).toEqual({
      kind: 'local',
      path: 'C:\\a.md',
    })
  })
})

describe('resolveDocPath', () => {
  test('climbing above the drive root returns null', () => {
    expect(resolveDocPath('C:\\a.md', '../../x.md')).toBeNull()
    expect(resolveDocPath('C:\\d\\a.md', '../x.md')).toBe('C:\\x.md')
  })
  test('unc absolute path', () => {
    expect(resolveDocPath(DOC, '//share/dir/pic.png')).toBe('\\\\share\\dir\\pic.png')
  })
  test('a document on a network or WSL path keeps the leading backslashes', () => {
    const nas = '\\\\nas\\share\\docs\\a.md'
    expect(resolveDocPath(nas, 'b.md')).toBe('\\\\nas\\share\\docs\\b.md')
    expect(resolveDocPath(nas, '../b.md')).toBe('\\\\nas\\share\\b.md')
    // the share itself is the top
    expect(resolveDocPath(nas, '../../b.md')).toBeNull()
    expect(resolveDocPath('\\\\wsl.localhost\\Ubuntu\\home\\a.md', 'img/x.png')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\img\\x.png',
    )
  })
  test('one file has one path, whichever way .. is written', () => {
    const up = 'D:\\notes\\b.md'
    expect(resolveDocPath(DOC, '../b.md')).toBe(up)
    expect(resolveDocPath(DOC, '..\\b.md')).toBe(up)
    expect(resolveDocPath(DOC, 'D:/notes/sub/../b.md')).toBe(up)
    expect(resolveDocPath('D:\\a.md', 'b.md')).toBe('D:\\b.md')
  })
  test('scheme-looking input returns null', () => {
    expect(resolveDocPath(DOC, 'file:///etc/passwd')).toBeNull()
  })
})

describe('classifyImage', () => {
  test('remote http and protocol-relative', () => {
    expect(classifyImage(DOC, 'https://x/p.png')).toEqual({ kind: 'remote' })
    expect(classifyImage(DOC, '//x/p.png')).toEqual({ kind: 'remote' })
  })
  test('data and asset pass through', () => {
    expect(classifyImage(DOC, 'data:image/png;base64,AA')).toEqual({ kind: 'pass' })
    expect(classifyImage(DOC, 'asset://localhost/x.png')).toEqual({ kind: 'pass' })
  })
  test('local relative and absolute', () => {
    expect(classifyImage(DOC, 'p.png')).toEqual({
      kind: 'local',
      path: 'D:\\notes\\sub\\p.png',
    })
    expect(classifyImage(DOC, 'D:/i/p.webp')).toEqual({
      kind: 'local',
      path: 'D:\\i\\p.webp',
    })
  })
})

describe('remoteImagePlaceholder', () => {
  test('is a data svg with label and escaped url', () => {
    const u = 'https://x/y.png?a=1&b=<x>'
    const p = remoteImagePlaceholder(u)
    expect(p.startsWith('data:image/svg+xml')).toBe(true)
    const svg = decodeURIComponent(p.slice('data:image/svg+xml;charset=utf-8,'.length))
    expect(svg).toContain('网络图片未加载')
    expect(svg).toContain('&lt;x&gt;')
    expect(svg).not.toContain('<x>')
  })
  test('long urls are truncated', () => {
    const p = remoteImagePlaceholder(`https://x/${'a'.repeat(200)}`)
    expect(p.length).toBeLessThan(2000)
  })
})
