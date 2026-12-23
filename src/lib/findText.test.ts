import { describe, expect, test } from 'vitest'
import { Schema } from 'prosemirror-model'
import { findInDoc, findInText, followEdit, matchFrom } from './findText'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    quote: { group: 'block', content: 'block+' },
    text: { group: 'inline' },
    image: { group: 'inline', inline: true },
    html: { group: 'inline', inline: true, attrs: { value: {} } },
  },
  marks: { strong: {} },
})
const p = (...content: Parameters<typeof schema.node>[2][]) =>
  schema.node('paragraph', null, content.flat() as never)
const bold = (s: string) => schema.text(s, [schema.mark('strong')])

describe('findInText', () => {
  test('offsets belong to the text itself, whatever its lower-case form is', () => {
    expect(findInText('İstanbul BUL', 'bul')).toEqual([
      { from: 5, to: 8 },
      { from: 9, to: 12 },
    ])
  })
  test('the query is plain text, not a pattern', () => {
    const odd = '\\ ^$.*+?()[]{}|/ a-b #&~'
    expect(findInText(`x${odd}y`, odd)).toEqual([{ from: 1, to: 1 + odd.length }])
    expect(findInText('abc', '.')).toEqual([])
    expect(findInText('abc', '')).toEqual([])
  })
})

test('findInDoc gives document positions, across marks and in nested blocks', () => {
  const doc = schema.node('doc', null, [
    p(schema.text('ab'), schema.node('image'), schema.text('c'), bold('def')),
    schema.node('quote', null, [p(schema.node('html', { value: '<cd cd>' }), schema.text('cd'))]),
  ])
  const found = findInDoc(doc, 'cd')
  expect(found.map((m) => m.inner?.from ?? doc.textBetween(m.from, m.to))).toEqual(['cd', 1, 4, 'cd'])
  // a node between two words separates them
  expect(findInDoc(doc, 'abc')).toEqual([])
})

test('the current match is followed through an edit', () => {
  const doc = (...texts: string[]) => schema.node('doc', null, texts.map((t) => p(schema.text(t))))
  const before = doc('foo', 'foo', 'foo')
  const second = findInDoc(before, 'foo')[1].from
  const after = doc('foo foo and a lot more', 'foo', 'foo')
  const found = findInDoc(after, 'foo')
  expect(found[matchFrom(found, followEdit(before, after, second))].from).toBe(found[2].from)
  // an edit further down does not move it
  expect(followEdit(before, doc('foo', 'foo', 'foo and more'), second)).toBe(second)
  // text put in right before it does, a deletion of the match itself does not
  expect(followEdit('a foo', 'a long foo', 2)).toBe(7)
  expect(followEdit(before, doc('foo', 'a foo', 'foo'), second)).toBe(second + 2)
  expect(followEdit(before, doc('foo', 'x', 'foo'), second)).toBe(second)
  expect(followEdit('b foo', 'a long foo', 2)).toBe(7)
})
