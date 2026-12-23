import { expect, test } from 'vitest'
import { blockPlainText, buildBaseline, mergeForSave, prepareSave, splitBlocks } from './sourceMap'

const norm = (s: string) =>
  s.replace(/\r\n/g, '\n').replace(/^\* /gm, '- ').replace(/\n{3,}/g, '\n\n')

const SRC = '# T\r\n\r\n\r\n* a\r\n* b\r\n\r\npara one\r\n\r\n```js\r\nx\r\n```\r\n'
test('split invariant', () => {
  for (const s of ['', '\n\n# a\n', SRC, 'x']) {
    const b = splitBlocks(s)
    expect(b.leading + b.blocks.map(x => x.text + x.gapAfter).join('')).toBe(s)
  }
})
test('unedited merges back byte-identical', () => {
  const base = buildBaseline(SRC, norm(SRC))!
  expect(mergeForSave(base, norm(SRC), '\r\n')).toBe(SRC)
})
test('editing one block leaves the others untouched', () => {
  const base = buildBaseline(SRC, norm(SRC))!
  const out = mergeForSave(base, norm(SRC).replace('para one', 'para two'), '\r\n')
  expect(out).toBe(SRC.replace('para one', 'para two'))
})
test('an edited list keeps its markers and the lines around it', () => {
  const base = buildBaseline(SRC, norm(SRC))!
  const out = mergeForSave(base, norm(SRC).replace('- b', '- b2'), '\r\n')
  expect(out).toBe(SRC.replace('* b', '* b2'))
})
test('insert, delete and reorder keep matched blocks verbatim', () => {
  const base = buildBaseline('* a\n\n\nB\n\nC\n', '- a\n\nB\n\nC\n')!
  // blank lines stay with the block they stand before
  expect(mergeForSave(base, '- a\n\nNEW\n\nB\n\nC\n', '\n')).toBe('* a\n\nNEW\n\n\nB\n\nC\n')
  expect(mergeForSave(base, '- a\n\nC\n', '\n')).toBe('* a\n\nC\n')
  expect(mergeForSave(base, 'C\n\n- a\n', '\n')).toContain('* a')
})
test('editing one of two look-alike blocks leaves the other byte-identical', () => {
  // both paragraphs serialize to the same text; only the source differs
  const base = buildBaseline('_same_\n\n*same*\n', '*same*\n\n*same*\n')!
  expect(mergeForSave(base, 'changed\n\n*same*\n', '\n')).toBe('changed\n\n*same*\n')
  expect(mergeForSave(base, '*same*\n\nchanged\n', '\n')).toBe('_same_\n\nchanged\n')
})
test('structure mismatch gives null', () => {
  expect(buildBaseline('a\n\n[x]: http://e.com\n', 'a\n')).toBeNull()
})
test('empty document', () => {
  const base = buildBaseline('', '')!
  expect(mergeForSave(base, '', '\n')).toBe('')
  expect(mergeForSave(base, 'hello\n', '\n')).toBe('hello\n')
})
test('same structure but lost text gives null', () => {
  expect(buildBaseline('a [^1] b\n', 'a b\n')).toBeNull()
})
/** what is written for new text, given as the serializer puts it */
const written = (md: string) => mergeForSave(buildBaseline('', '')!, md, '\n')
test('new text gets no needless escapes', () => {
  expect(written('use snake\\_case\\_name and @\\~/.kimi-code/AGENTS.md\n'))
    .toBe('use snake_case_name and @~/.kimi-code/AGENTS.md\n')
  expect(written('2 \\* 5 = 10\n')).toBe('2 * 5 = 10\n')
  expect(written('\\# keep, drop snake\\_case\n')).toBe('\\# keep, drop snake_case\n')
})
test('new text keeps escapes that change meaning', () => {
  for (const s of ['\\# not a heading\n', '1\\. not a list\n', '`a\\_b`\n', '```\na\\_b\n```\n', 'plain text\n']) {
    expect(written(s)).toBe(s)
  }
  expect(blockPlainText(written('\\*not emphasis\\*\n'))).toBe('*not emphasis*')
})
test('edited block gains no new escapes', () => {
  const src = 'use snake_case_name here\n\n@~/.kimi-code/AGENTS.md\n'
  const base = buildBaseline(src, 'use snake\\_case\\_name here\n\n@\\~/.kimi-code/AGENTS.md\n')!
  expect(mergeForSave(base, 'use snake\\_case\\_name here now\n\n@\\~/.kimi-code/AGENTS.md\n', '\n'))
    .toBe('use snake_case_name here now\n\n@~/.kimi-code/AGENTS.md\n')
})
test('prepareSave: plain edit needs no fallback', () => {
  const base = buildBaseline(SRC, norm(SRC))!
  const cur = norm(SRC).replace('para one', 'para two')
  const out = prepareSave(base, cur, '\r\n')
  expect(out.fallback).toBe('none')
  expect(out.body).toBe(mergeForSave(base, cur, '\r\n'))
  expect(out.next).not.toBeNull()
})
test('prepareSave: two lists in a row never become one', () => {
  const base = buildBaseline('* a\n\n- b\n', '- a\n\n* b\n')!
  expect(prepareSave(base, '- a2\n\n* b\n', '\n').body).toBe('* a2\n\n- b\n')
  // the one between them is gone, and both have the same marker
  const three = buildBaseline('- a\n\nx\n\n- b\n', '- a\n\nx\n\n- b\n')!
  expect(prepareSave(three, '- a\n\n* b\n', '\n').body).toBe('- a\n\n* b\n')
})
test('prepareSave: only the blocks that run into each other give way', () => {
  // the empty item goes, and the indented paragraph would become part of the list
  const src = '__A__ \\_x\\_\n\n- a\n- \n\n  b \\_y\\_\n\nc\nd\n'
  const now = '__A__ \\_x\\_\n\n- a\n-\n\nb \\_y\\_\n\nc\nd\n'
  const base = buildBaseline(src, now)!
  const out = prepareSave(base, now.replace('- a\n-\n', '- a\n'), '\n')
  expect(out.fallback).toBe('neighbors')
  expect(out.body).toBe('__A__ \\_x\\_\n\n- a\n\nb \\_y\\_\n\nc\nd\n')
})
test('image-only paragraph with mismatched alt refuses the baseline', () => {
  // the commonmark image node keeps alt, so serialized == source and the
  // normal plain-text compare already matches; a differing serialization
  // must still refuse rather than silently rewrite the paragraph
  expect(buildBaseline('![local](pic.png)\n', '![](pic.png)\n')).toBeNull()
  expect(buildBaseline('![a](x.png)\n', '![](y.png)\n')).toBeNull()
})
test('a paragraph with an edit keeps the alt and title of its image', () => {
  const src = "字 ![标志](<./a b.png> '标题')\n"
  const base = buildBaseline(src, '字 ![标志](<./a b.png> "标题")\n')!
  expect(mergeForSave(base, '字X ![标志](<./a b.png> "标题")\n', '\n')).toBe(src.replace('字', '字X'))
})
