import { describe, expect, test } from 'vitest'
import { parseTree, type Tree } from '../lib/markdownTree'
import { readPasted } from './pastedText'

const FENCE = '```'

/** what the reader sees of a pasted text: its characters, and which markup became formatting */
function look(text: string, options?: Parameters<typeof readPasted>[1]) {
  const read = readPasted(text, options)
  if ('code' in read) return { shown: read.code, formats: ['pasted as code'] }
  const formats = new Set<string>()
  const visit = (node: Tree): string => {
    // addresses become links by themselves, which changes no character
    const address = node.type === 'link' && node.children?.[0]?.value === node.url
    if (!/^(?:root|paragraph|text)$/.test(node.type) && !address) formats.add(node.type)
    if (node.children) return node.children.map(visit).join(/^(?:root|list|blockquote|table)$/.test(node.type) ? '\n\n' : '')
    return node.type === 'break' ? '\n' : (node.value ?? '')
  }
  return { shown: visit(parseTree(read.markdown)), formats: [...formats] }
}

describe('text that keeps every character', () => {
  const texts: Record<string, string> = {
    'a path': 'C:\\Users\\me\\.claude\\CLAUDE.md',
    'a path as Explorer copies it': '"D:\\_work\\[old]\\#1 (copy)\\!a.md"',
    'a network path': '\\\\server\\share$\\_new\\-x\\*.md',
    'several paths': 'C:\\a\\.b\nD:\\_c\\__d__\\*.log\n\n..\\.e\\~f',
    'paths in Chinese sentences': '把C:\\Users\\me\\.claude\\_x.md复制到“D:\\文档\\_草稿\\”，再打开 E:\\-a。',
    'a pattern': '^(?:\\d+\\.|\\*\\*)\\s*\\[(.*?)\\]\\(<?[^>]*>?\\)$',
    'globs': 'src/*.ts and lib/*.ts, **/*.md, *foo* or __tests__',
    'arithmetic': '2*3*4 = 24, 2**3 + 4**2, a * b * c, a_1 + b_1, 1~2, 5 < x > 3',
    'JSON': '{"path": "C:\\\\a\\\\.b", "re": "\\\\*\\\\_", "x": ["<b>", "&lt;"]}',
    'commands': 'git commit -m "fix: a_b_c" && rm *.log *.tmp\necho `date` > C:\\t\\_x.txt\n# list files\ndir /b *foo*',
    'code': 'const a = `x ${b[i](c)} y`; // *ptr, **kw\nint **p, *q;',
    'LaTeX': '\\begin{aligned}\n\\alpha_{1} &= \\frac{a_i}{b_i} \\\\\n\\{x\\} \\_ \\, \\$5\n\\end{aligned}',
    'a log': '2026-12-23 10:00:01 [ERROR] *** 3 failed *** in <module> C:\\x\\_y.py:12\n[INFO] __main__ -> ok (1/2) #4\n===== done =====',
    'a diff': '- a = *b*\n+ a = *c*\n- d\n+ d',
    'comments above commands': '# install\nnpm i\n# run\nnpm start',
    'a log with dashes': `[INFO] a_b_c *x*\n${'[INFO] __x__ ok\n'.repeat(9)}- one\n- two\n[INFO] end`,
    'numbers that are no list': '3. x\n7. y\n2026. z',
    'tags': '<div class="a_b_c">x</div>\n<T extends _K_>',
    'escapes of other languages': 'a\\nb\\tc \\"d\\" \\u00e9 100\\%',
  }
  for (const [name, text] of Object.entries(texts)) {
    test(name, () => {
      expect(look(text)).toEqual({ shown: text, formats: [] })
      expect(look(text, { ownLine: true }).shown).toBe(text)
    })
  }

  test('indented lines are code', () => {
    for (const text of [
      'def f(x):\n    """*doc*"""\n\n    return x ** 2',
      '{\n  "名称": "C:\\\\.x"\n}',
      'Error: no\n    at a (C:\\x\\_y.js:1:2)\n    at b',
      '/**\n * a\n * b\n */\nfunction x() {\n\treturn 1\n}',
      'on:\n  push:\n    branches:\n      - main\n      - dev\njobs:\n  a_b_c: 1',
      '## setup ##\ndef f():\n    return __x__',
    ]) {
      expect(look(text)).toEqual({ shown: text, formats: ['pasted as code'] })
    }
    // Chinese prose begins its paragraphs that way
    expect(look('第一段。\n    第二段。\n    第三段。')).toEqual({ shown: '第一段。\n第二段。\n第三段。', formats: [] })
  })
})

describe('Markdown', () => {
  test('is recognised by what is hardly anything else', () => {
    const texts: [string, string[]][] = [
      ['今天做的\n- a\n  b\n- c', ['list', 'listItem']],
      ['长文。\n\n长文。\n\n长文。\n\n长文。\n\n长文。\n\n长文。\n\n长文。\n\n- a\n- b', ['list', 'listItem']],
      ['## 小节\n正文', ['heading']],
      ['# 标题\n\n正文', ['heading']],
      ['- a\n- b', ['list', 'listItem']],
      ['1. a\n2. b', ['list', 'listItem']],
      ['说明：\n\n- [ ] a', ['list', 'listItem']],
      ['> 引用\n> 二', ['blockquote']],
      ['| a |\n| - |\n| b |', ['table', 'tableRow', 'tableCell']],
      [`见：\n${FENCE}js\na\n${FENCE}`, ['code']],
      ['**注意**：这是*重点*。', ['strong', 'emphasis']],
      ['见 [文档](docs/a.md) 和 `npm i`', ['link', 'inlineCode']],
      ['运行 `npm i` 即可', ['inlineCode']],
      ['~~旧~~ 新', ['delete']],
    ]
    for (const [text, formats] of texts) expect(look(text).formats, text).toEqual(formats)
  })

  test('begins with a heading or an item only on a line of its own', () => {
    for (const [text, format] of [['# a', 'heading'], ['- a', 'list'], ['1. a', 'list'], ['> a', 'blockquote']]) {
      expect(look(text, { ownLine: true }).formats[0]).toBe(format)
      expect(look(text)).toEqual({ shown: text, formats: [] })
    }
    expect(look('- **a**')).toEqual({ shown: '- a', formats: ['strong'] })
  })

  test('keeps the paths, patterns and formulas in it', () => {
    const { shown, formats } = look(
      [
        '- **路径**：C:\\Users\\me\\.claude\\__x__.md，*.md',
        '- **C:\\a\\.b** 或 \\\\srv\\.c',
        '- 匹配 ^\\d+\\.\\*$ 与 `\\.\\*`',
        '- 公式 $\\hat{a}_{i} \\{b\\}_{j}$、\\(x_1*y*\\)、\\[ a\\,b \\]',
        '- snake\\_case、\\*x\\*、1\\. a\\|b',
      ].join('\n'),
    )
    expect(shown.split('\n\n')).toEqual([
      '路径：C:\\Users\\me\\.claude\\__x__.md，*.md',
      'C:\\a\\.b 或 \\\\srv\\.c',
      '匹配 ^\\d+\\.\\*$ 与 \\.\\*',
      '公式 $\\hat{a}_{i} \\{b\\}_{j}$、\\(x_1*y*\\)、\\[ a\\,b \\]',
      'snake_case、*x*、1. a|b',
    ])
    expect(formats).toEqual(['list', 'listItem', 'strong', 'inlineCode'])
  })

  test('keeps its front matter as code', () => {
    const text = '---\nname: x\ndescription: |\n  *a*\n---\n\n# T\n\nb'
    expect(look(text)).toEqual({ shown: '---\nname: x\ndescription: |\n  *a*\n---\n\nT\n\nb', formats: ['code', 'heading'] })
  })

  test('is decided quickly', () => {
    const line = '2026-12-23 10:00:01 [INFO] C:\\x\\_y.py a_b *c* `d` $e | - # 1. ** ~~ [f](g '
    const start = performance.now()
    for (const text of ['x\n'.repeat(200_000), `${line}\n`.repeat(3000), line.repeat(3000), ' \n'.repeat(5000), '*'.repeat(20000), '`'.repeat(20000), '['.repeat(20000), '---\n' + '-a: b\n \n'.repeat(3000)]) {
      readPasted(text)
    }
    expect(performance.now() - start).toBeLessThan(5000)
  })
})
