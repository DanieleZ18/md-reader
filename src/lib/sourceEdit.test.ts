import { expect, test } from 'vitest'
import { spliceEdit } from './sourceEdit'

test('crlf file: one line edited keeps crlf', () => {
  expect(spliceEdit('a\r\nb\r\nc\r\n', 'a\nB\nc\n', '\r\n')).toBe('a\r\nB\r\nc\r\n')
})
test('crlf file: inserted line gets crlf', () => {
  expect(spliceEdit('a\r\nb\r\n', 'a\nx\nb\n', '\r\n')).toBe('a\r\nx\r\nb\r\n')
})
test('mixed eol only edit span changes', () => {
  expect(spliceEdit('a\r\nb\nc\r\n', 'a\nb\nC\n', '\r\n')).toBe('a\r\nb\nC\r\n')
})
test('distant edits preserve intervening mixed endings even when lines move', () => {
  const raw = 'first\r\nkeep\n\r\nmiddle\rlast\r\n'
  const edited = 'F\nnew\nkeep\n\nmiddle\nL\n'
  expect(spliceEdit(raw, edited, '\r\n')).toBe('F\r\nnew\r\nkeep\n\r\nmiddle\rL\r\n')
})
test('deletion', () => {
  expect(spliceEdit('a\r\nb\r\nc\r\n', 'a\nc\n', '\r\n')).toBe('a\r\nc\r\n')
})
test('edit at start and end', () => {
  expect(spliceEdit('a\r\nb\r\n', 'A\nb\r\n'.replace(/\r/g, ''), '\r\n')).toBe('A\r\nb\r\n')
  expect(spliceEdit('a\r\nb\r\n', 'a\nB\n', '\r\n')).toBe('a\r\nB\r\n')
})
test('identical text returns raw', () => {
  const raw = 'a\r\nb\nc\r\n'
  expect(spliceEdit(raw, 'a\nb\nc\n', '\n')).toBe(raw)
})
test('lone cr outside edit preserved', () => {
  expect(spliceEdit('a\rb\r\nc\r\n', 'a\nb\nd\n', '\r\n')).toBe('a\rb\r\nd\r\n')
})
test('an inserted blank line after a lone CR cannot collapse into one CRLF', () => {
  const edited = 'a\n\nb\nc'
  expect(spliceEdit('a\rb\nc', edited, '\n').replace(/\r\n?/g, '\n')).toBe(edited)
})
