// What an edit may change in the file, and what must open again after a save.
import { splitBlock, splitBlockKeepMarks, toggleMark } from 'prosemirror-commands'
import { undo } from 'prosemirror-history'
import type { Node as PMNode } from 'prosemirror-model'
import { splitListItem } from 'prosemirror-schema-list'
import { TextSelection, type Command, type EditorState } from 'prosemirror-state'
import { describe, expect, test } from 'vitest'
import { buildBaseline, prepareSave } from '../src/lib/sourceMap'
import { markdownKit } from './markdownKit'

const kit = await markdownKit()

/** where `text` stands in the document */
function find(doc: PMNode, text: string): [number, number] {
  let at = -1
  doc.descendants((node, pos) => {
    if (at !== -1 || !node.isTextblock) return at === -1
    const i = node.textBetween(0, node.content.size, undefined, '\ufffc').indexOf(text)
    if (i !== -1) at = pos + 1 + i
    return false
  })
  if (at === -1) throw new Error(`not in the document: ${text}`)
  return [at, at + text.length]
}

/** a file that is open in the editor */
function open(file: string) {
  let state = kit.open(file)
  let loaded = state.doc
  let baseline = buildBaseline(file, kit.toMarkdown(state))
  const run = (command: Command) => command(state, (tr) => (state = state.apply(tr)))
  const self = {
    formatted: baseline !== null,
    get doc() {
      return state.doc
    },
    modified: () => !state.doc.eq(loaded),
    select(text: string, side?: 'before' | 'behind') {
      const [from, to] = find(state.doc, text)
      const range = side === 'before' ? [from, from] : side === 'behind' ? [to, to] : [from, to]
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, range[0], range[1])))
      return self
    },
    type(text: string) {
      state = state.apply(state.tr.insertText(text))
      return self
    },
    delete(text: string) {
      state = state.apply(state.tr.delete(...find(state.doc, text)))
      return self
    },
    enter() {
      const inItem = state.selection.$from.node(-1)?.type.name === 'list_item'
      run(inItem ? splitListItem(state.schema.nodes.list_item) : splitBlock)
      return self
    },
    run(command: Command) {
      run(command)
      return self
    },
    undoAll() {
      while (run(undo));
      return self
    },
    save(): string {
      const eol = file.includes('\r\n') ? '\r\n' : '\n'
      const { body, next } = prepareSave(baseline!, kit.toMarkdown(state), eol)
      if (!next) throw new Error('refused')
      baseline = next
      file = body
      loaded = state.doc
      return body
    },
  }
  return self
}

const strong = (state: EditorState, dispatch?: Parameters<Command>[1]) =>
  toggleMark(state.schema.marks.strong)(state, dispatch)
const crlf = (text: string) => text.replace(/\n/g, '\r\n')
/** as when two programs have written in one file: every other line ends differently */
const mixed = (text: string, n: number) => text.replace(/\n/g, () => (n++ % 2 ? '\r\n' : '\n'))

// ‸ is the caret. Typing there may change nothing but the place itself.
const typing: Record<string, string> = {
  'Windows paths': '配置‸在 C:\\Users\\me\\.claude\\CLAUDE.md，日志在 D:\\logs\\_old\\*.log。\n',
  'LaTeX': '$$\na‸ \\\\ b \\{x\\}\n$$\n',
  'a path in another item': '- a‸\n- D:\\a\\.b\\_c\n\n  `` x`y ``\n',
  'what stands behind the language of a fence': '```js title="a.js" {1,3}\nx‸ = 1\n```\n',
  'the options of R Markdown': '~~~{r setup, include=FALSE}\nx‸\n~~~\n',
  'numbers of a long list': Array.from({ length: 12 }, (_, i) => `${i + 1}. item${i === 0 ? '‸' : ''}\n`).join(''),
  'a list that begins at 3': '3. three\n4. four‸\n5. five\n',
  'numbers with a bracket': '1) a‸\n2) b\n',
  'a list of ones': '1. a\n1. b‸\n1. c\n',
  'ranges with a tilde': '预计‸1~2天完成，测试3~5天。\n',
  'line breaks': 'one‸  \ntwo\\\nthree\nfour\n',
  'entities': 'x‸ AT&amp;T &lt;tag&gt; &nbsp; &mdash; &#42; y\n',
  'addresses': '‸见 https://example.com/a_b?x=1&y=2 和 www.example.com、<https://a.b/c>、me@x.com\n',
  'list and emphasis markers': "* a‸ __b__ _i_ ***x***\n* [**b** c](u 't')\n\n  + x\n+ y\n",
  'an underlined heading': '标题‸ \\# x\n===\n',
  'a heading with closing marks': '## A‸ ##\n',
  'other cells of a table': '| a   | b |\n|-----|:-:|\n| x \\| y | `p`‸ D:\\a\\.b |\n| 1 |\n',
  'a table without outer pipes': 'a | b\n--- | ---\nx‸ | 2\n',
  'spaces behind the last pipe of a row': '| a | b |  \n|---|---|\n| 1‸ | 2 |  \n| 3 |  \n',
  'quotes': '>a‸ \\_x\\_\n>b\n>\n>> c\n',
  'indented code': '    a‸\n      b\\_c\n',
  'a fence that is never closed': 'x\n\n```js title="a"\na‸\n\n',
  'a fence indented so far that it is part of the text': '- 说明‸\n      ```\n      npm i\n      ```\n  \\_x\\_\n',
  'HTML': 'a‸ <kbd>Ctrl</kbd> <!-- c -->\n<br>x\n',
  'footnotes': '正文[^1]‸\n\n[^1]: D:\\a\\.b\n',
  'a missing line break at the end': '- a\n- b‸',
  'a space at the start of a line, spelled out': '&#x20;x‸ D:\\a\\.b AT&amp;T __b__\n&#32;&#9;y \\_z\\_\n\n&#9;&#32;y \\_z\\_\n',
  'a space at the end of a line, spelled out': 'x‸ D:\\a\\.b&#x20;\ny &#32;\\\nz __b__&#x20;\n\n| a |\n|---|\n| D:\\a\\.b&#32; |\n',
  'a space spelled out inside bold text or a link at the end of a line': 'x‸ **b&#x20;**\nD:\\a\\.b [c&#x20;](u)\n\\_y\\_\n',
  'a task that begins with a line of nothing but a tag': '- [ ] <!-- todo -->\n  x‸ D:\\a\\.b &lt;c&gt;\n- [x] <u>\n  \\_y\\_\n',
  'a cell with a space spelled out inside bold text': '| D:\\a\\.b **c&#x20;** d | x‸ |\n| --- | --- |\n',
  'a tag alone on the line behind a list item': '- a\\_b‸\n<br>\n- c\\_d\n<br>\n',
  'spaces and blank lines': ' \n# T  \n\n\nx‸  \n \ny\n\n\n',
  'nested lists': '1.  a\n\n    - [X] b‸\n      ```js  \n      x\n      ```\n2.  [ ] c\n',
}

describe('typing keeps', () => {
  for (const [name, marked] of Object.entries(typing)) {
    test(name, () => {
      for (const text of [marked, crlf(marked), mixed(marked, 0), mixed(marked, 1)]) {
        const doc = open(text.replace('‸', ''))
        expect(doc.save()).toBe(text.replace('‸', ''))
        // the caret has the same place in the text that contains its mark
        const [at] = find(kit.open(text).doc, '‸')
        doc.run((state, dispatch) => (dispatch?.(state.tr.insertText('X', at)), true))
        expect(doc.save()).toBe(text.replace('‸', 'X'))
        doc.undoAll()
        expect(doc.save()).toBe(text.replace('‸', ''))
      }
    })
  }

  test('everything else when the text goes on behind a space that is spelled out', () => {
    const cases = [
      ['# D:\\a\\.b x&#x20;\n', 'x', '# D:\\a\\.b xX\n'],
      ['# D:\\a\\.b x&#x20;\n', 'x ', '# D:\\a\\.b x X\n'],
      ['D:\\a\\.b x&#x20;\n\\_y\\_\n', 'x', 'D:\\a\\.b xX\n\\_y\\_\n'],
      ['D:\\a\\.b __x__&#x20;\n', 'x', 'D:\\a\\.b __xX__&#x20;\n'],
      ['D:\\a\\.b __x__&#x20;\n', 'x ', 'D:\\a\\.b __x__ X\n'],
      ['| D:\\a\\.b x&#32; |\n|---|\n', 'x', '| D:\\a\\.b xX |\n|---|\n'],
      ['D:\\a\\.b me@x.com&#x20;\n', 'com ', 'D:\\a\\.b me@x.com X\n'],
      ['D:\\a\\.b <!--\nx -->&#x20;\n', '\ufffc ', 'D:\\a\\.b <!--\nx --> X\n'],
      ['D:\\a\\.b\n&#x20;x\n', ' ', 'D:\\a\\.b\nXx\n'],
      ['D:\\a\\.b\n*&#x20;* x\n', 'x', 'D:\\a\\.b\nxX\n'],
      ['x D:\\a\\.b *&#x20;*\n\\_y\\_\n', 'x', 'xX D:\\a\\.b\n\\_y\\_\n'],
    ]
    for (const [file, text, saved] of cases) expect(open(file).select(text, 'behind').type('X').save()).toBe(saved)
    const joined = open('D:\\a\\.b\n&#x20;x &lt;y&gt;\n')
    joined.run((state, dispatch) => (dispatch?.(state.tr.delete(find(state.doc, 'b')[1], find(state.doc, 'x')[0] - 1)), true))
    expect(joined.save()).toBe('D:\\a\\.b x &lt;y&gt;\n')
  })

  test('the other items of a list, however they are written', () => {
    // the comment is part of its paragraph only because it is indented that far
    for (const other of ['- D:\\a\\.b &lt;c&gt;  \n      <!-- c --> \\_y\\_\n- z\n', '- D:\\a\\.b *c&#x20;*`` d\n  e``\n- z\n']) {
      expect(open(`- x\n${other}`).select('x').type('Q').save()).toBe(`- Q\n${other}`)
      expect(open(`- x\n${other}`).select('z').type('Q').save()).toBe(`- x\n${other.replace('z', 'Q')}`)
    }
    // edited itself, only the place the editor cannot write like that changes
    const doc = open('- D:\\a\\.b &lt;c&gt;  \n      <!-- c --> \\_y\\_\n')
    expect(doc.select('D', 'before').type('Q').save()).toBe('- QD:\\a\\.b &lt;c&gt; <!-- c --> \\_y\\_\n')
  })

  test('what lies between two edits', () => {
    const doc = open('x D:\\a\\.b\\_c y\n\n- one\n- D:\\a\\.b\n- three\n')
    doc.select('x', 'before').type('Q').select('y', 'behind').type('Z')
    doc.select('one', 'before').type('Q').select('three', 'behind').type('Z')
    expect(doc.save()).toBe('Qx D:\\a\\.b\\_c yZ\n\n- Qone\n- D:\\a\\.b\n- threeZ\n')
  })

  test('the rest of a paragraph with a new tag, address or path, also at the next save', () => {
    const doc = open('见 D:\\a\\.b\\_c\n')
    doc.select('见', 'behind').type(' <name> https://a.com/x_y ')
    expect(doc.save()).toBe('见 <name> https://a.com/x_y  D:\\a\\.b\\_c\n')
    doc.select('见', 'before').type('C:\\_x ')
    expect(doc.save()).toBe('C:\\\\_x 见 <name> https://a.com/x_y  D:\\a\\.b\\_c\n')
  })

  test('a paragraph in front of which HTML was begun', () => {
    const text = 'D:\\a\\.b snake_case AT&amp;T'
    for (const tag of ['<!-- ', '<script>', '<pre>', '<?', '<![CDATA[']) {
      for (const rest of ['\n\nsecond\n', '\n']) {
        const doc = open(text + rest).select('D:', 'before').type(tag)
        expect(doc.save()).toBe((tag === '<![CDATA[' ? '<![CDATA\\[' : `\\${tag}`) + text + rest)
        expect(kit.open(`${doc.save()}\nlast\n`).doc.lastChild!.textContent).toBe('last')
      }
    }
    // one that is complete is HTML
    expect(open('x\n\nsecond\n').select('x', 'before').type('<!-- c --> ').save()).toBe('<!-- c --> x\n\nsecond\n')
  })

  test('a block of HTML beside which something was typed', () => {
    const html = '<p align="center">\n  <img src="a.png">&nbsp;\\_\n</p>'
    const at = (doc: ReturnType<typeof open>, pos: number) =>
      doc.run((state, dispatch) => (dispatch?.(state.tr.insertText('X', pos)), true)).save()
    expect(at(open(`${html}\n\nafter\n`), 1)).toBe(`X\n\n${html}\n\nafter\n`)
    expect(at(open(`${html}\n\nafter\n`), 2)).toBe(`${html}X\n\nafter\n`)
  })

  test('escapes in a paragraph that is split, joined or moved', () => {
    const doc = open('甲 D:\\a\\.b 乙 D:\\c\\_d\n\n丙\n')
    doc.select(' 乙', 'before').enter()
    expect(doc.save()).toBe('甲 D:\\a\\.b\n\n乙 D:\\c\\_d\n\n丙\n')
    doc.run((state, dispatch) => {
      const [first, ...others] = [0, 1, 2].map((i) => state.doc.child(i))
      dispatch?.(state.tr.replaceWith(0, state.doc.content.size, [...others, first]).insertText('X', 1))
      return true
    })
    expect(doc.save()).toBe('X 乙 D:\\c\\_d\n\n丙\n\n甲 D:\\a\\.b\n')
  })
})

describe('the file gets no markup nobody typed', () => {
  test('empty lines and items', () => {
    const lines = open('hello\n\nafter\n')
    expect(lines.select('hello', 'behind').enter().save()).toBe('hello\n\nafter\n')
    expect(lines.enter().type('new').save()).toBe('hello\n\nnew\n\nafter\n')

    expect(open('- a\n').select('a', 'behind').enter().save()).toBe('- a\n-\n')
    expect(open('- [x] a\n- [x] b\n').delete('b').save()).toBe('- [x] a\n- [x]\n')
    // the file had this one before
    expect(open('a\n\n<br />\n\nb\n').select('b', 'behind').type('X').save()).toBe('a\n\n<br />\n\nbX\n')
  })

  test('spaces at the edge of a line', () => {
    expect(open('hello world\n').select(' world', 'before').enter().save()).toBe('hello\n\nworld\n')
    expect(open('x\n').select('x', 'before').type('  ').save()).toBe('x\n')
  })

  test('a footnote reference typed as text', () => {
    const doc = open('段落 @~/a_b.md\n\n[^1]: note\n')
    doc.select('md', 'behind').type('[^1] [^2]')
    expect(doc.save()).toBe('段落 @~/a_b.md\\[^1] [^2]\n\n[^1]: note\n')
  })

  test('typed text gets an escape only where it needs one', () => {
    for (const text of ['snake_case_name', '@~/a_b.md', '2 * 5', 'a_b*c [x] {y}', 'C:\\Users\\me', '1~2 & 3']) {
      expect(open('').type(text).save()).toBe(`${text}\n`)
    }
    for (const text of ['# x', '1. x', '*x*', '`x`', '- x', '\\_x', '[a](b)']) {
      const saved = open('').type(text).save()
      expect(open(saved).doc.textContent).toBe(text)
    }
  })
})

describe('what was on screen opens again', () => {
  test('bold text beside punctuation', () => {
    const cases = [
      ['注意：内容\n', '注意：', '**注意**：内容\n'],
      ['这是“重点”内容\n', '“重点”', '这是“**重点**”内容\n'],
      ['参数（可选）说明\n', '（可选）', '参数（**可选**）说明\n'],
      ['注意： 内容\n', '注意：', '**注意：** 内容\n'],
    ]
    for (const [file, text, saved] of cases) {
      expect(open(file).select(text).run(strong).save()).toBe(saved)
      expect(open(saved).doc.toString()).toContain('strong("')
    }
  })

  test('bold text around a link with spaces at its edge', () => {
    for (const [file, text] of [['这是[a ](u)测试\n', 'a 测试'], ['测试[ a](u)内容\n', '测试 a'], ['这是[“a”](u)测试\n', '“a”']]) {
      const again = open(open(file).select(text).run(strong).save()).doc
      expect(again.textContent, file).toBe(file.replace(/\[(.*)\]\(u\)|\n/g, '$1'))
      expect(again.toString(), file).toContain('strong(')
    }
  })

  test('a line that begins with HTML once the text before it is gone', () => {
    const cases = [
      ['hello\nworld <div>**bold**</div>\n', 'world '],
      ['hello\nworld <!-- c --> **bold**\n', 'world '],
      ['x <span>\n**bold**\n', 'x '],
      ['x <span>  \n**bold**\n', 'x '],
    ]
    for (const [file, text] of cases) {
      const again = open(open(file).delete(text).save()).doc
      expect(again.toString(), file).toContain('strong("bold")')
    }
  })

  test('an empty item with items of its own', () => {
    const doc = open('- parent\n  - one\n  - two\n- last\n')
    doc.delete('parent')
    const again = open(doc.save())
    expect(again.formatted).toBe(true)
    expect(again.doc.toString()).toBe(doc.doc.toString())
  })

  test('a table behind a list or a quote inside an item', () => {
    const table = kit.open('| x |\n| --- |\n| 1 |\n').doc.firstChild!
    for (const file of ['- a\n  - b\n', '- a\n  > b\n']) {
      const doc = open(file)
      const end = doc.doc.firstChild!.nodeSize - 2
      doc.run((state, dispatch) => (dispatch?.(state.tr.insert(end, table)), true))
      const again = kit.open(doc.save()).doc.firstChild!.firstChild!
      expect(again.lastChild!.type.name, file).toBe('table')
    }
  })

  test('a paragraph split inside bold text', () => {
    const doc = open('a **b c** d\n')
    doc.select(' c', 'before').run(splitBlockKeepMarks)
    expect(doc.save()).toBe('a **b**\n\n**c** d\n')
  })

  test('two rules that would be read as front matter', () => {
    const doc = open('intro\n\n---\n\ntext\n\n---\n')
    doc.run((state, dispatch) => (dispatch?.(state.tr.delete(0, state.doc.child(0).nodeSize)), true))
    expect(doc.save()).toBe('***\n\ntext\n\n---\n')
  })
})

test('a file that ends inside a fence gets no line end of its own', () => {
  const doc = open('one\n\ntwo\n\n```\n<div>')
  doc.run((state, dispatch) => (dispatch?.(state.tr.delete(0, state.doc.child(0).nodeSize)), true))
  doc.select('two', 'behind').enter().type('three')
  doc.run((state, dispatch) => (dispatch?.(state.tr.insertText('a\n', find(state.doc, '<div>')[0])), true))
  expect(doc.save()).toBe('two\n\nthree\n\n```\na\n<div>')
})

test('short rows get their missing cells at the end', () => {
  const table = '| a | b | c |\n|---|---|---|\n| 1 | 2 |\n| 3 | 4 |\n'
  const above = '一\n\n二\n\n三\n\n四\n\n五\n\n'
  const doc = open(above + table)
  doc.run((state, dispatch) => (dispatch?.(state.tr.delete(0, 5 * state.doc.child(0).nodeSize)), true))
  expect(doc.save()).toBe(table)
  expect(open(table).select('a', 'behind').type('X').save()).toBe(table.replace('a', 'aX'))
  // a pipe in the code makes the header the short row
  const header = '| cmd | desc |\n|---|---|\n| `a | b` | both |\n'
  expect(open(header).select('desc', 'behind').type('X').doc.toString()).toMatch(/cmd.*descX.*table_header\(paragraph\)\)/)
  expect(open('| a | b |\n|---|---|\n').select('a', 'behind').type('X').save()).toBe('| aX | b |\n|---|---|\n')
})

describe('opening', () => {
  const files = [
    '- a\n-\n- c\n', '1. a\n2.\n', '# T\n\n>\n', 'a\n\n<br>\n\nb\n', 'a\n\n<br />\n', '- <br />\n- b\n',
    '- ```js\n  x\n  ```\n- b\n', '- # h\n- b\n', '- a\n- - b\n  - c\n', '- [ ]\n- [x] b\n',
    '- a\n- b\n', '1. a\n', '- [ ] a\n', '```js\nx\n```\n', '| a |\n|---|\n| 1 |\n', '> q\n', 'a\n\n---\n',
    '1. a\n1. b\n', '| a | b |\n|---|---|\n| 1 |\n| 2 |\n', '<div>\nx\n</div>\n',
  ]
  test('shows the formatted view, and neither that nor a click is an edit', () => {
    for (const file of files) {
      const doc = open(file)
      expect(doc.formatted, file).toBe(true)
      expect(doc.save(), file).toBe(file)
      doc.run((state, dispatch) => (dispatch?.(state.tr.setSelection(TextSelection.atEnd(state.doc))), true))
      expect(doc.modified(), file).toBe(false)
      doc.type('x').enter()
      expect(doc.modified(), file).toBe(true)
      expect(doc.undoAll().modified(), file).toBe(false)
    }
  })
})
