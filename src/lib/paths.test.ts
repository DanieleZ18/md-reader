import { expect, test } from 'vitest'
import { baseName, dirName, dirPrefix, fixDrive, pathKey, tellingFolder, tellingName } from './paths'

test('the folder of a file in a drive root is the root, not the bare drive', () => {
  expect(dirName('E:\\notes.md')).toBe('E:\\')
  expect(dirName('E:/notes.md')).toBe('E:\\')
  expect(dirName('E:\\a\\notes.md')).toBe('E:\\a')
  expect(dirName('\\\\nas\\share\\notes.md')).toBe('\\\\nas\\share')
  expect(dirName('notes.md')).toBe('')
})

test('documents of one name are told apart by as much of their folder as it takes', () => {
  const doc = (path: string | null, name = baseName(path ?? '')) => ({ name, path })
  const all = [
    doc('D:\\one\\a\\SKILL.md'),
    doc('D:\\two\\a\\SKILL.md'),
    doc('D:/one/b/skill.md'),
    doc('D:\\one\\a\\README.md'),
    doc('D:\\未命名.md'),
    doc(null, '未命名.md'),
  ]
  expect(all.map((d) => tellingFolder(d, all))).toEqual(['one\\a', 'two\\a', 'b', '', 'D:', ''])
  expect(all.slice(2).map((d) => tellingName(d, all))).toEqual([
    'skill.md（b）',
    'README.md',
    '未命名.md（D:）',
    '未命名.md',
  ])
  // one folder is the end of the other
  const nested = [doc('D:\\a\\x.md'), doc('D:\\b\\a\\x.md')]
  expect(nested.map((d) => tellingFolder(d, nested))).toEqual(['D:\\a', 'b\\a'])
})

test('dirPrefix matches what lies below a folder, drive roots included', () => {
  expect(pathKey('E:\\Sub').startsWith(dirPrefix('E:\\'))).toBe(true)
  expect(pathKey('D:\\ws\\sub').startsWith(dirPrefix('D:/WS'))).toBe(true)
  expect(pathKey('D:\\ws2\\sub').startsWith(dirPrefix('D:\\ws'))).toBe(false)
})

test('fixDrive gives a drive-relative path its missing backslash', () => {
  expect(fixDrive('E:')).toBe('E:\\')
  expect(fixDrive('E:notes.md')).toBe('E:\\notes.md')
  expect(fixDrive('E:\\notes.md')).toBe('E:\\notes.md')
  expect(fixDrive('E:/notes.md')).toBe('E:/notes.md')
  expect(fixDrive('\\\\nas\\share\\a.md')).toBe('\\\\nas\\share\\a.md')
})
