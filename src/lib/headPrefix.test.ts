import { expect, test } from 'vitest'
import { headPrefix } from './headPrefix'

test('short doc returns whole string', () => {
  expect(headPrefix('a\n\nb\n', 100)).toBe('a\n\nb\n')
})

test('cuts at first qualifying blank line', () => {
  expect(headPrefix('aaaa\n\nbbbb\n\ncccc\n', 5)).toBe('aaaa\n\n')
  expect(headPrefix('aaaa\n\nbbbb\n\ncccc\n', 7)).toBe('aaaa\n\nbbbb\n\n')
})

test('blank line inside fence is not a cut point', () => {
  const s = 'x\n\n```js\nline1\n\nline2\n```\n\ntail\n'
  expect(headPrefix(s, 12)).toBe('x\n\n```js\nline1\n\nline2\n```\n\n')
  const t = 'x\n\n~~~js\nline1\n\nline2\n~~~\n\ntail\n'
  expect(headPrefix(t, 12)).toBe('x\n\n~~~js\nline1\n\nline2\n~~~\n\n')
})

test('backtick fence does not close a tilde fence', () => {
  const s = 'a\n\n~~~\nx\n```\n\ny\n~~~\n\nend\n'
  expect(headPrefix(s, 14)).toBe('a\n\n~~~\nx\n```\n\ny\n~~~\n\n')
})

test('long doc prefix properties', () => {
  let md = ''
  let n = 0
  while (new TextEncoder().encode(md).length < 50 * 1024) {
    md += `## 第 ${n} 节\n\n正文段落 with words and snake_case_${n}，再加一些填充内容。\n\n`
    md += '```txt\ncode line\n\n```\n\n'
    n++
  }
  const out = headPrefix(md, 6000)
  expect(md.startsWith(out)).toBe(true)
  expect(out.length).toBeGreaterThanOrEqual(6000)
  expect(out.length).toBeLessThan(9000)
  expect(out.endsWith('\n\n')).toBe(true)
})
