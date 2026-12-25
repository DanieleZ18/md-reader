// What typing, pasting and the commands of tables and links do to the text, in
// the real app: every result is also saved and opened again.
import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { Node as PMNode } from 'prosemirror-model'
import { TextSelection } from 'prosemirror-state'
import { mountApp } from './mountApp'
import { mouseAt } from './mouse'
import { ui } from '../src/state/ui'

type App = Awaited<ReturnType<typeof mountApp>>

const FENCE = '```'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, what = 'waitFor'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > 5000) throw new Error(`${what} timed out`)
    await sleep(20)
  }
}

/** the blocks of a document, short enough to compare: p(a <b>c</b>). Not the signs of Markdown, which can be text. */
function outline(doc: PMNode): string {
  const marks: Record<string, string> = { strong: 'b', emphasis: 'i', strike_through: 's', inlineCode: 'code' }
  const names: Record<string, string> = {
    paragraph: 'p', heading: 'h', bullet_list: 'ul', ordered_list: 'ol', blockquote: 'quote', code_block: 'code',
  }
  const inline = (node: PMNode) => {
    if (node.type.name === 'hardbreak') return '⏎'
    if (node.type.name === 'image') return `![${node.attrs.alt}](${node.attrs.src} "${node.attrs.title}")`
    let text = node.text ?? (node.attrs.value as string)
    for (const mark of node.marks) {
      if (mark.type.name === 'link') text = `[${text}](${mark.attrs.href}${mark.attrs.title ? ` "${mark.attrs.title}"` : ''})`
      else text = `<${marks[mark.type.name]}>${text}</${marks[mark.type.name]}>`
    }
    return text
  }
  const block = (node: PMNode): string => {
    const inside: string[] = []
    if (node.type.name === 'table') {
      node.forEach((row) => {
        const cells: string[] = []
        row.forEach((cell) => {
          let text = ''
          cell.firstChild!.forEach((child) => (text += inline(child)))
          cells.push(text)
        })
        inside.push(cells.join('|'))
      })
      return `table(${inside.join(' / ')})`
    }
    node.forEach((child) => inside.push(node.isTextblock ? inline(child) : block(child)))
    if (node.type.name === 'list_item') {
      const box = node.attrs.checked === null ? '' : node.attrs.checked ? '[x] ' : '[ ] '
      return box + inside.join(' ')
    }
    const name = `${names[node.type.name] ?? node.type.name}${node.type.name === 'heading' ? node.attrs.level : ''}`
    if (node.type.name === 'code_block') return `${name}:${node.attrs.language}(${node.textContent})`
    return inside.length || node.isTextblock ? `${name}(${inside.join(node.isTextblock ? '' : ', ')})` : name
  }
  const blocks: string[] = []
  doc.forEach((node) => blocks.push(block(node)))
  while (blocks.at(-1) === 'p()') blocks.pop()
  return blocks.join('\n')
}

const shown = (m: App) => outline(m.editor.view().state.doc)

async function open(markdown: string): Promise<App> {
  const m = await mountApp({ markdown })
  await waitFor(() => m.editor.view().editable && m.store.current()?.mode === 'rich', 'open')
  await sleep(60)
  return m
}

/** puts the caret to the first occurrence of `text`, or selects it */
async function caret(m: App, text: string, where: 'behind' | 'before' | 'around' = 'behind') {
  const view = m.editor.view()
  let at = -1
  view.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text)
    return at < 0
  })
  if (at < 0) throw new Error(`not in the document: ${text}`)
  view.focus()
  const [from, to] = [where === 'behind' ? at + text.length : at, where === 'before' ? at : at + text.length]
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)))
  await sleep(30)
}

async function keys(text: string, wait = 60) {
  await userEvent.keyboard(text)
  await sleep(wait)
}
const undo = () => keys('{Control>}z{/Control}')

async function paste(m: App, data: string | Record<string, string>) {
  const clipboardData = new DataTransfer()
  for (const [type, value] of Object.entries(typeof data === 'string' ? { 'text/plain': data } : data)) {
    clipboardData.setData(type, value)
  }
  m.editor.view().dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  await sleep(60)
}
const html = (value: string) => ({ 'text/html': value, 'text/plain': 'the same as plain text' })

/** saves, opens what was written as a new document, and returns what that shows */
async function reopened(m: App): Promise<string> {
  const doc = m.store.current()!
  await keys('{Control>}s{/Control}')
  await waitFor(() => !m.store.get(doc.id)!.dirty, 'save')
  m.files.put('D:\\test\\again.md', m.files.text(doc.path!))
  const again = await m.store.open('D:\\test\\again.md')
  if (!('id' in again)) throw new Error('open failed')
  await m.store.ready(again.id)
  await sleep(60)
  expect(m.store.current()!.mode).toBe('rich')
  const result = shown(m)
  m.store.activate(doc.id)
  await m.store.close(again.id)
  await sleep(30)
  return result
}

/** runs `act`; the result must look like `wanted`, survive a save, and one undo leads back */
async function check(m: App, act: () => Promise<unknown>, wanted: string) {
  const before = m.editor.view().state.doc
  await act()
  expect(shown(m)).toBe(wanted)
  // an empty paragraph is only a place to type
  expect(await reopened(m)).toBe(wanted.replace(/\np\(\)/g, ''))
  m.editor.view().focus()
  await undo()
  expect(outline(m.editor.view().state.doc)).toBe(outline(before))
  expect(m.editor.view().state.doc.eq(before)).toBe(true)
}

async function mouse(type: Parameters<typeof mouseAt>[0], el: Element, dx = 0.5, more: object = {}) {
  const r = el.getBoundingClientRect()
  await mouseAt(type, r.left + r.width * dx, r.top + r.height / 2, more)
  await sleep(25)
}
async function click(el: Element) {
  await mouse('mouseMoved', el)
  await mouse('mousePressed', el)
  await mouse('mouseReleased', el)
  await sleep(200)
}
async function drag(from: Element, to: Element) {
  await mouse('mouseMoved', from)
  await mouse('mousePressed', from)
  for (const dx of [0.2, 0.4, 0.6]) await mouse('mouseMoved', to, dx, { buttons: 1, button: 'left' })
  await mouse('mouseReleased', to, 0.6)
  await sleep(80)
}
const cell = (m: App, text: string) =>
  [...m.editor.view().dom.querySelectorAll<HTMLElement>('td, th')].find((c) => c.textContent === text)!

beforeEach(async () => {
  await page.viewport(1000, 720)
  document.querySelectorAll('#root').forEach((r) => r.remove())
  ui.set({ findOpen: false, quickOpen: false, message: '', headings: [], sidebarView: 'files' })
})

describe('pasted text', { timeout: 60_000 }, () => {
  test('keeps every character', async () => {
    const m = await open('前文\n\nend\n')
    const texts = [
      'C:\\Users\\me\\.claude\\CLAUDE.md',
      '"D:\\_work\\-x\\#1\\!a.md"',
      '\\\\server\\share\\_new\\*.md',
      '配置在C:\\Users\\me\\.claude\\CLAUDE.md，日志在 D:\\logs\\__old__\\*.log。',
      '^\\d+\\.\\w*\\[.*\\]$ and <T> & a<b &lt; __init__ *.md *.ts',
      'src/*.ts and lib/*.ts, 2**3 + 4**2',
      '{"path":"C:\\\\a\\\\.b","re":"\\\\*"}',
      'git commit -m "a_b_c" && echo `date` > C:\\t\\_x.txt',
      '\\frac{a_1}{b_1} \\{x\\} \\\\ $\\alpha_{i}*\\beta_{j}$',
      ' - 1',
    ]
    for (const text of texts) {
      await caret(m, '前文')
      await check(m, () => paste(m, text), `p(前文${text.trimEnd()})\np(end)`)
    }
  })

  test('keeps its lines', async () => {
    const m = await open('前文\n\nend\n')
    await caret(m, '前文')
    await check(
      m,
      () => paste(m, 'D:\\a\\.b\r\n# note\r\n\r\n2026-12-23 [ERROR] C:\\x\\_y.py in <module>\r\n'),
      'p(前文D:\\a\\.b⏎# note)\np(2026-12-23 [ERROR] C:\\x\\_y.py in <module>)\np(end)',
    )
    // lines that are indented one below the other are code
    const code = '{\n  "a": "C:\\\\.x",\n\n    "b": "*_*"\n}'
    await caret(m, '前文')
    await keys('{Enter}')
    await check(m, () => paste(m, code), `p(前文)\ncode:(${code})\np(end)`)
  })

  test('that is Markdown gets its formatting, and paths in it keep theirs', async () => {
    const m = await open('前文\n\nend\n')
    await caret(m, '前文')
    await keys('{Enter}')
    await check(
      m,
      () => paste(m, '# 标题\n\n- **注意**：C:\\Users\\me\\.claude\\__a__.md\n- [x](b.md) `C:\\.c` snake\\_case\n'),
      'p(前文)\nh1(标题)\nul(p(<b>注意</b>：C:\\Users\\me\\.claude\\__a__.md), p([x](b.md) <code>C:\\.c</code> snake_case))\np(end)',
    )
    await check(m, () => paste(m, '| a | b |\n|---|---|\n| 1 \\| 2 | 3 |\n| 4 |'), 'p(前文)\ntable(a|b / 1 | 2|3 / 4|)\np(end)')
    // a caret inside a text leaves no place for a heading or a code block
    await caret(m, '前')
    await check(m, () => paste(m, `## H\n\n${FENCE}js\na\nb\n${FENCE}`), 'p(前)\nh2(H)\ncode:js(a\nb)\np(文)\np()\np(end)')
  })

  test('out of VS Code: Markdown is Markdown, code is code', async () => {
    const m = await open('前文\n\nend\n')
    const from = (mode: string, text: string) => ({
      'text/plain': text,
      'text/html': '<div style="white-space: pre;"><div><span>x</span></div></div>',
      'vscode-editor-data': JSON.stringify({ version: 1, mode }),
    })
    await caret(m, '前文')
    await keys('{Enter}')
    await check(m, () => paste(m, from('markdown', '# 标题\r\n正文 D:\\.a\r\n')), 'p(前文)\nh1(标题)\np(正文 D:\\.a)\np(end)')
    await check(m, () => paste(m, from('plaintext', 'a\r\n__b__')), 'p(前文)\np(a⏎__b__)\np(end)')
    await check(m, () => paste(m, from('python', 'def f():\r\n    pass')), 'p(前文)\ncode:python(def f():\n    pass)\np(end)')
  })
})

describe('pasted from a web page', { timeout: 60_000 }, () => {
  test('code keeps its lines and its language', async () => {
    const m = await open('前文\n\nend\n')
    const pages = {
      'a chat with a header inside': '<p>t</p><pre class="overflow"><div><div>python</div><div><button>Copy code</button></div><div><code class="hljs language-python"><span>import</span> os\n\n<span>print</span>(1)\n</code></div></div></pre><p>z</p>',
      'a chat with a header above': '<p>t</p><div role="group"><div><button>Copy</button></div><div>python</div><div><pre class="block"><code class="language-python"><span>import os\n</span><span>\n</span><span>print(1)</span></code></pre></div></div><p>z</p>',
      'one element for each line': '<p>t</p><pre class="language-python"><code>import os</code><code></code><code>print(1)</code></pre><p>z</p>',
      'lines ended by br': '<p>t</p><div class="highlight highlight-source-python"><pre>import os<br><br>print(1)</pre></div><p>z</p>',
    }
    for (const [name, page] of Object.entries(pages)) {
      await caret(m, '前文')
      await keys('{Enter}')
      await paste(m, html(page))
      expect(shown(m), name).toBe('p(前文)\np(t)\ncode:python(import os\n\nprint(1))\np(z)\np(end)')
      while (shown(m) !== 'p(前文)\np(end)') await undo()
    }
    // when only a part of a block is copied, nothing says that it is code
    const part = {
      'text/html': '<span style="white-space: pre;">def f():\n    </span><span style="white-space: pre;">return 1</span>',
      'text/plain': 'def f():\r\n    return 1',
    }
    await caret(m, '前文')
    await keys('{Enter}')
    await check(m, () => paste(m, part), 'p(前文)\ncode:(def f():\n    return 1)\np(end)')
    await undo()
    // text behind the caret does not become code
    await caret(m, '前')
    await check(m, () => paste(m, html('<pre><code>a\nb</code></pre>')), 'p(前)\ncode:(a\nb)\np(文)\np(end)')
  })

  test('values of a table stay in their column', async () => {
    const m = await open('前文\n\nend\n')
    const tables: [string, string][] = [
      ['<table><tr><th>k</th><th>v</th></tr><tr><td rowspan="2">A</td><td>1</td></tr><tr><td>2</td></tr></table>', 'k|v / A|1 / |2'],
      ['<table><tr><th colspan="2">wide</th></tr><tr><td>1</td><td>2</td></tr></table>', 'wide| / 1|2'],
      ['<table><tr><td><p>Name</p></td><td><p>Value</p></td></tr><tr><td><p>a</p></td><td><p>first</p><ul><li>second</li></ul></td></tr></table>', 'Name|Value / a|first second'],
      ['<table><thead><tr><td></td><th>x</th></tr></thead><tbody><tr><th>r</th><td>1<br>2</td></tr></tbody></table>', '|x / r|1 2'],
    ]
    for (const [page, wanted] of tables) {
      await caret(m, '前文')
      await keys('{Enter}')
      await check(m, () => paste(m, html(page)), `p(前文)\ntable(${wanted})\np(end)`)
      await undo()
    }
  })

  test('a copied picture gets no title', async () => {
    const m = await open('![logo](a.png) text\n\nend\n')
    m.editor.view().focus()
    await keys('{Control>}{Home}{/Control}{Shift>}{End}{/Shift}')
    await keys('{Control>}x{/Control}', 200)
    await keys('{Control>}v{/Control}', 200)
    expect(shown(m)).toBe('p(![logo](a.png "") text)\np(end)')
  })
})

describe('a table', { timeout: 60_000 }, () => {
  const T = 'top\n\n| name | town | year | note |\n| --- | --- | --- | --- |\n| Anna | Rome | 1990 | first |\n| Bert | Oslo | 1991 | second |\n\nend\n'
  const table = (rows: string) => `p(top)\ntable(${rows})\np(end)`
  const HEAD = 'name|town|year|note'

  test('a paste into a cell stays in it', async () => {
    const m = await open(T)
    const pastes: [string | Record<string, string>, string][] = [
      ['a\n\nb|c\n- d', 'a b|c - d'],
      ['- a\n- **b**', 'a <b>b</b>'],
      [`${FENCE}js\na\nb\n${FENCE}`, 'a b'],
      ['# a', '# a'],
      ['a\n  b\n    c', 'a b c'],
      [html('<p>a</p><p>b</p><ul><li>c</li></ul>'), 'a b c'],
      [html('<table><tr><td>42</td></tr></table>'), '42'],
      [{ 'text/plain': 'a\nb', 'vscode-editor-data': '{"mode":"python"}' }, 'a b'],
    ]
    for (const [data, text] of pastes) {
      await caret(m, 'Rome')
      await check(m, () => paste(m, data), table(`${HEAD} / Anna|Rome${text}|1990|first / Bert|Oslo|1991|second`))
    }
  })

  test('cells pasted into a table go cell by cell, and it grows', async () => {
    const m = await open(T)
    const cells = html('<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td></td></tr></table>')
    await caret(m, 'Rome')
    await check(m, () => paste(m, cells), table(`${HEAD} / Anna|A|B|first / Bert|C||second`))
    await caret(m, 'note')
    await check(m, () => paste(m, cells), table('name|town|year|A|B / Anna|Rome|1990|C| / Bert|Oslo|1991|second|'))
    await caret(m, 'second')
    await check(m, () => paste(m, cells), table(`${HEAD}| / Anna|Rome|1990|first| / Bert|Oslo|1991|A|B / |||C|`))
    await caret(m, 'Anna')
    await check(m, () => paste(m, html('<table><tr><td>A</td><td>B</td></tr></table>')), table(`${HEAD} / A|B|1990|first / Bert|Oslo|1991|second`))
  })

  test('cells selected with the mouse are emptied, not joined', async () => {
    for (const [to, wanted] of [['1990', `${HEAD} / Anna|||first / Bert|Oslo|1991|second`], ['Oslo', `${HEAD} / Anna||1990|first / Bert||1991|second`]]) {
      const m = await open(T)
      await caret(m, 'top')
      await drag(cell(m, 'Rome'), cell(m, to))
      await check(m, () => keys('{Delete}'), table(wanted))
      document.querySelectorAll('#root').forEach((r) => r.remove())
    }
  })

  test('selected cells are copied as cells and filled by a paste', async () => {
    const m = await open(T)
    await caret(m, 'top')
    await drag(cell(m, 'Rome'), cell(m, '1991'))
    await keys('{Control>}c{/Control}', 200)
    await caret(m, 'end')
    await keys('{Enter}')
    await keys('{Control>}v{/Control}', 200)
    expect(shown(m)).toBe(`${table(`${HEAD} / Anna|Rome|1990|first / Bert|Oslo|1991|second`)}\ntable(Rome|1990 / Oslo|1991)`)
    await undo()
    await drag(cell(m, 'Rome'), cell(m, '1990'))
    await check(m, () => paste(m, 'x'), table(`${HEAD} / Anna|x|x|first / Bert|Oslo|1991|second`))
  })

  test('what is selected within one cell is copied as its text, not as a table', async () => {
    const m = await open(T.replace('Rome', 'in **Rome** [b](o.md)').replace('Oslo', '2*3_4'))
    const copied = async (text: string, select: string) => {
      await caret(m, text)
      await keys(select)
      const clipboardData = new DataTransfer()
      m.editor.view().dom.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }))
      return clipboardData.getData('text/plain')
    }
    const all = '{Home}{Shift>}{End}{/Shift}'
    expect(await copied('Rome', all)).toBe('in **Rome** [b](o.md)')
    expect(await copied('Rome', '{Home}{Shift>}{ArrowRight>7/}{/Shift}')).toBe('in **Rome**')
    expect(await copied('2*3_4', all)).toBe('2*3_4')
  })

  test('after a row or column was deleted, typing replaces nothing', async () => {
    const menu = async (m: App, text: string, line: 'row' | 'col') => {
      await caret(m, 'Anna')
      await mouse('mouseMoved', cell(m, text), 0.4)
      await mouse('mouseMoved', cell(m, text))
      await sleep(250)
      const handle = `[data-role="${line}-drag-handle"]`
      await click(m.editor.view().dom.querySelector(handle)!)
      await click([...m.editor.view().dom.querySelectorAll(`${handle} button`)].at(-1)!)
    }
    const m = await open(T)
    await menu(m, 'town', 'col')
    await keys('X')
    expect(shown(m)).toContain('X')
    expect(shown(m).replace('X', '')).toBe(table('name|year|note / Anna|1990|first / Bert|1991|second'))
    await undo()
    await undo()
    expect(shown(m)).toBe(table(`${HEAD} / Anna|Rome|1990|first / Bert|Oslo|1991|second`))
    await menu(m, 'Rome', 'row')
    await keys('X')
    expect(shown(m)).toContain('X')
    expect(shown(m).replace('X', '')).toBe(table(`${HEAD} / Bert|Oslo|1991|second`))
    // nothing comes into the place of the last ones
    await undo()
    await undo()
    await menu(m, 'note', 'col')
    await keys('X')
    expect(shown(m)).toBe(table('name|town|yearX / Anna|Rome|1990 / Bert|Oslo|1991'))
    await undo()
    await undo()
    await menu(m, 'Oslo', 'row')
    await keys('X')
    expect(shown(m).replace('X', '')).toBe(table(`${HEAD} / Anna|Rome|1990|first`))
    // with an empty cell beside it, and with only one row
    for (const [text, wanted] of [
      [T.replace('1991', ''), 'name|town|yearX / Anna|Rome|1990 / Bert|Oslo|'],
      [T.replace(/\| Bert.*\n/, ''), 'name|town|yearX / Anna|Rome|1990'],
      ['top\n\n| one | note |\n| --- | --- |\n| Anna | first |\n\nend\n', 'oneX / Anna'],
    ]) {
      const other = await open(text)
      await menu(other, 'note', 'col')
      await keys('X')
      expect(shown(other)).toBe(table(wanted))
    }
  })

  test('an undo in another table is not taken for a deleted row or column', async () => {
    const m = await open(`| one |\n| --- |\n| small |\n\n${T}`)
    await caret(m, 'small', 'around')
    await keys('X')
    await drag(cell(m, 'Rome'), cell(m, '1991'))
    await undo()
    await keys('Y')
    expect(shown(m)).toBe(`table(one / Y)\n${table(`${HEAD} / Anna|Rome|1990|first / Bert|Oslo|1991|second`)}`)
  })

  test('nothing typed in a cell tears the table', async () => {
    const m = await open(T.replace('Rome', ''))
    for (const typed of ['---', '___ ', '*** ', '|2x2| ', '/hr', '/table']) {
      await caret(m, 'Anna')
      await keys('{Tab}')
      await keys(typed, 150)
      if (typed.startsWith('/')) expect(document.querySelector('.milkdown-slash-menu[data-show="true"]')).toBeNull()
      expect(shown(m), typed).toBe(table(`${HEAD} / Anna|${typed}|1990|first / Bert|Oslo|1991|second`))
      while (m.store.current()!.dirty) await undo()
    }
    // outside of a table the menu is there
    await caret(m, 'end')
    await keys('{Enter}/hr', 150)
    expect(document.querySelector('.milkdown-slash-menu[data-show="true"]')).not.toBeNull()
  })

  test('Tab in the last cell adds a row', async () => {
    const m = await open(T.replace('| --- | --- |', '| :-: | --- |'))
    await caret(m, 'second')
    await check(m, () => keys('{Tab}'), table(`${HEAD} / Anna|Rome|1990|first / Bert|Oslo|1991|second / |||`))
    await caret(m, 'second')
    await keys('{Tab}X')
    expect(shown(m)).toContain('/ X|||')
  })
})

describe('typing', { timeout: 60_000 }, () => {
  // typed at the end of an empty paragraph; `[[` is one bracket
  const literal = [
    '*.md and *.ts x', 'a * b * c', '** a ** b', '2 * 3*', '~a~ 1~2', '_private_name x', '__a__b x',
    '``a` b', '####### x', '1234567890. x', '|3x2| x', '**a__ b',
  ]
  const markup: [string, string][] = [
    ['*a b* c', 'p(<i>a b</i> c)'],
    ['2*3*4', 'p(2<i>3</i>4)'],
    ['这是*重点*内容', 'p(这是<i>重点</i>内容)'],
    ['**注意：**x', 'p(<b>注意：</b>x)'],
    ['***a*** b', 'p(<b><i>a</i></b> b)'],
    ['_a b_ c', 'p(<i>a b</i> c)'],
    ['__a__ b', 'p(<b>a</b> b)'],
    ['~~a b~~ c', 'p(<s>a b</s> c)'],
    ['`a * b` c', 'p(<code>a * b</code> c)'],
    ['## x', 'h2(x)'],
    ['- x', 'ul(p(x))'],
    ['- [[ ] x', 'ul([ ] p(x))'],
    ['3. x', 'ol(p(x))'],
    ['> x', 'quote(p(x))'],
  ]

  /** types into an empty paragraph, one key after the other */
  const type = async (m: App, text: string) => {
    await caret(m, 'top')
    await keys('{Enter}')
    for (const key of text.match(/\[\[|./g)!) await keys(key, 20)
    const result = shown(m).replace(/^p\(top\)\n/, '')
    while (m.store.current()!.dirty) await undo()
    return result
  }

  test('text that Markdown would not format stays as typed', async () => {
    const m = await open('top\n')
    for (const text of literal) expect.soft(await type(m, text), text).toBe(`p(${text})`)
  })

  test('is formatted where Markdown would do so', async () => {
    const m = await open('top\n')
    for (const [text, wanted] of markup) expect.soft(await type(m, text), text).toBe(wanted)
  })

  test('a rule is undone on its own, and none applies to a line that goes on', async () => {
    const m = await open('top\n')
    await caret(m, 'top')
    await keys(' **a*', 700)
    const before = m.editor.view().state.doc
    await keys('*')
    expect(shown(m)).toBe('p(top <b>a</b>)')
    await undo()
    expect(m.editor.view().state.doc.eq(before)).toBe(true)
    await caret(m, 'top', 'before')
    await keys('---')
    expect(shown(m)).toBe('p(---top **a*)')
  })

  test('Enter behind a finished task begins an open one', async () => {
    const m = await open('- [x] one two\n- [x] three\n')
    await caret(m, 'three')
    await keys('{Enter}x')
    expect(shown(m)).toBe('ul([x] p(one two), [x] p(three), [ ] p(x))')
    // what was finished stays so when it is moved down or split
    await caret(m, 'one', 'before')
    await keys('{Enter}')
    expect(shown(m)).toBe('ul([x] p(), [x] p(one two), [x] p(three), [ ] p(x))')
    await caret(m, 'one')
    await keys('{Enter}')
    expect(shown(m)).toBe('ul([x] p(), [x] p(one), [x] p( two), [x] p(three), [ ] p(x))')
  })
})

describe('the box for the address of a link', { timeout: 60_000 }, () => {
  const box = () => document.querySelector<HTMLElement>('.milkdown-link-edit[data-show="true"]')
  const edit = async (m: App, link = 0) => {
    await caret(m, 'end')
    await mouse('mouseMoved', m.editor.view().dom.querySelectorAll('a')[link], 0.4)
    await mouse('mouseMoved', m.editor.view().dom.querySelectorAll('a')[link])
    await waitFor(() => !!document.querySelector('.milkdown-link-preview[data-show="true"]'), 'preview')
    await click(document.querySelector('.milkdown-link-preview[data-show="true"] .link-edit-button')!)
    await waitFor(() => document.activeElement === box()?.querySelector('input'), 'box')
  }

  test('keeps the title and leaves the caret behind the link', async () => {
    const m = await open('see [**the** site](https://a.b/c "tip") x\n\nend\n')
    await edit(m, 1)
    await check(
      m,
      async () => {
        await keys('{Control>}a{/Control}https://x.y/z_1{Enter}', 200)
        expect(box()).toBeNull()
      },
      'p(see [<b>the</b>](https://x.y/z_1 "tip")[ site](https://x.y/z_1 "tip") x)\np(end)',
    )
    await edit(m, 1)
    await keys('zzz{Escape}', 200)
    await keys('Q')
    expect(shown(m)).toBe('p(see [<b>the</b>](https://a.b/c "tip")[ site](https://a.b/c "tip")Q x)\np(end)')
  })

  test('refuses an address that cannot be used', async () => {
    const m = await open('see [the site](https://a.b/c "tip") x\n\nend\n')
    const notices: string[] = []
    m.editor.setNoticeHandler((text) => notices.push(text))
    for (const address of ['C:\\docs\\a b.md', 'javascript:alert(1)', '{Backspace}']) {
      await edit(m)
      await keys(`{Control>}a{/Control}${address}{Enter}`, 200)
      expect(notices.splice(0)).toHaveLength(1)
      expect(shown(m)).toBe('p(see [the site](https://a.b/c "tip") x)\np(end)')
      expect(m.store.current()!.dirty).toBe(false)
      // it can be corrected at once
      expect(box()).not.toBeNull()
      await keys('{Escape}', 200)
    }
  })

  test('does the same when its button is clicked', async () => {
    const m = await open('see [**the** site](https://a.b/c "tip") x\n\nend\n')
    const notices: string[] = []
    m.editor.setNoticeHandler((text) => notices.push(text))
    const confirm = async (address: string) => {
      await edit(m, 1)
      await keys(`{Control>}a{/Control}${address}`)
      await click(box()!.querySelector('.confirm')!)
      await sleep(200)
    }
    // Milkdown's own handler takes any button of the mouse, and drops the title
    await edit(m, 1)
    await keys('{Control>}a{/Control}https://x.y/other')
    const press = new PointerEvent('pointerdown', { button: 2, bubbles: true, cancelable: true })
    box()!.querySelector('.confirm')!.dispatchEvent(press)
    await sleep(50)
    expect(shown(m)).toContain('](https://a.b/c "tip")')
    expect(box()).not.toBeNull()
    await keys('{Escape}', 200)
    await confirm('https://x.y/z_1')
    expect(box()).toBeNull()
    const after = 'p(see [<b>the</b>](https://x.y/z_1 "tip")[ site](https://x.y/z_1 "tip") x)\np(end)'
    expect(shown(m)).toBe(after)
    await confirm('javascript:alert(1)')
    expect(notices).toHaveLength(1)
    expect(shown(m)).toBe(after)
    expect(box()).not.toBeNull()
  })

  test('adds a link to a selection', async () => {
    const m = await open('one two three\n\nend\n')
    await caret(m, 'two three', 'around')
    await waitFor(() => !!document.querySelector('.milkdown-toolbar[data-show="true"]'), 'toolbar')
    await click(document.querySelector('.milkdown-toolbar[data-show="true"] [data-toolbar-item="link"]')!)
    await waitFor(() => document.activeElement === box()?.querySelector('input'), 'box')
    await keys('docs/a.md')
    await click(box()!.querySelector('.confirm')!)
    await keys('Q')
    expect(shown(m)).toBe('p(one [two three](docs/a.md)Q)\np(end)')
  })
})
