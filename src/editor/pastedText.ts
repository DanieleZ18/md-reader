// Decides what pasted plain text is: Markdown, code, or just characters. In
// doubt the characters win. Markup that was not recognised is still there to be
// seen; a backslash taken out of a path is gone without anybody noticing.

import { endOf, parseTree, startOf, type Tree } from '../lib/markdownTree'

export type Pasted = { code: string } | { markdown: string }

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/

/** Markdown that shows exactly these characters */
const literally = (text: string) => text.replace(/[!-/:-@[-`{-~]/g, '\\$&')

/**
 * `ownLine`: the text goes into an empty paragraph, where a single line can be
 * a heading or an item. `markdown`: it is known to come from a Markdown file.
 */
export function readPasted(text: string, { ownLine = false, markdown = false } = {}): Pasted {
  const lines = text.split('\n').map((line) => line.trimEnd())
  const single = lines.length === 1
  if (isMarkdown(text, lines, ownLine) || (markdown && !single)) {
    const source = keepRaw(frontMatterAsCode(text))
    return { markdown: single && !ownLine ? source.replace(/^\s*(?:[-*+>]|#+|\d+[.)])(?=\s)/, literally) : source }
  }
  if (isIndented(lines)) return { code: lines.join('\n') }
  return { markdown: lines.map((line) => literally(line.trimStart())).join('\n') }
}

// ---------------------------------------------------------------- is it Markdown?

const FRONT_MATTER = /^---[ \t]*\n(?:\w[\w-]*:[^\n]*\n(?:[ \t#-][^\n]*\n|\n)*)+---[ \t]*(?=\n|$)/
const FENCE = /^ {0,3}(`{3,}|~{3,})[^`\n]*\n(?:[^]*\n)? {0,3}\1[`~]*[ \t]*$/m
const TABLE = /\|[^\n]*\n(?=[^\n]*\|)[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*(?:\n|$)/
const SECTION = /^ {0,3}#{2,6}[ \t]+\S/m
/** `# …` directly above other text is more often a comment in a script */
const TITLE = /(?:^|\n[ \t]*\n) {0,3}#[ \t]+\S[^\n]*(?=\n[ \t]*\n|$)/
const QUOTE = /(?:^|\n[ \t]*\n) {0,3}>[ \t]?[^\s>]/
const TASK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]+\S/m
const ITEM = /^[ \t]*(?:([-*+])|(\d{1,9})[.)])[ \t]+\S/
const LIST_START = /(?:^|\n[ \t]*\n|[:：][ \t]*\n)[ \t]*(?:[-*]|\d{1,9}[.)])[ \t]+\S/
const SINGLE_BLOCK = /^ {0,3}(?:#{1,6}[ \t]+\S|[-*][ \t]+\S|\d{1,3}[.)][ \t]+\S|>[ \t]?[^\s>])/

// Not beside a letter, a slash or an equals sign: 2**3, src/**/*.ts, key=**…**
const BOLD = /(?<![\w*/\\=])\*\*(?![\s*/\\])(?:[^*\n]*[^\s*/\\])?\*\*(?![\w*/\\])/
const STRUCK = /(?<![\w~])~~(?=[^\s~])(?:[^~\n]*[^\s~])~~(?![\w~])/
const LINK =
  /(?<![\w)\]])\[[^\]\n]*\]\((?:<[^>\n]+>|(?:https?:|mailto:|#|\.{0,2}\/)[^\s)]*|[^\s()\\|*+^$]*\.\w[^\s()\\|*+^$]*)(?:[ \t]+"[^"\n]*")?\)/
// One marker is also a glob or a private name, so the words inside must be prose.
const ITALIC = /(?<![\w*/\\.=])([*_])(?![\s*_])([^*_\n]*[^\s*_])\1(?![\w*/\\.])/g
const CODE = /(?<![`\\])(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g

function isMarkdown(text: string, lines: string[], ownLine: boolean): boolean {
  const single = lines.length === 1
  if (single && ownLine && SINGLE_BLOCK.test(text)) return true
  if (FRONT_MATTER.test(text) || FENCE.test(text) || TABLE.test(text) || TASK.test(text)) return true
  if (isNested(lines)) return false
  if ((!single && SECTION.test(text)) || hasList(text, lines)) return true
  if (isIndented(lines)) return false
  if (!single && (TITLE.test(text) || QUOTE.test(text))) return true
  if (BOLD.test(text) || STRUCK.test(text) || LINK.test(text)) return true
  return [...text.matchAll(ITALIC)].some(([, , words]) => CJK.test(words) || /\w \w/.test(words)) || hasInlineCode(text)
}

function hasList(text: string, lines: string[]): boolean {
  const found = lines.map((line) => ITEM.exec(line)).filter((m) => m !== null)
  // a few such lines in the middle of a log are no list
  if (!LIST_START.test(text) && found.length * 4 < lines.length) return false
  const bullets = found.flatMap((m) => m[1] ?? [])
  // + is a changed line of a diff, * a line of a comment
  if (bullets.includes('+') || (bullets.includes('*') && /\/\*|\*\//.test(text))) return false
  const numbers = found.flatMap((m) => (m[2] ? Number(m[2]) : []))
  if (bullets.length > 1 || (bullets.length > 0 && numbers.length > 0)) return true
  return numbers.some((n, i) => i > 0 && (n === numbers[i - 1] + 1 || (n === 1 && numbers[i - 1] === 1)))
}

/** `…` in a sentence; in a command it runs something, in a program it is a string */
function hasInlineCode(text: string): boolean {
  const around = text.replace(CODE, '')
  if (around === text || /[=$|;<>{}\\]/.test(around)) return false
  return !around.trim() || CJK.test(around) || /[a-z]\S*\s+\S*[a-z]/i.test(around)
}

const depth = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, '    ').length

/** Chinese prose begins its paragraphs with spaces */
const isProse = (line: string) => CJK.test(line) && !/["'`(){}[\]=;\\<>]/.test(line)

/** Lines that are indented one below the other are code. */
function isIndented(lines: string[]): boolean {
  const filled = lines.filter((line) => line.trim())
  const least = filled.reduce((n, line) => Math.min(n, depth(line)), Infinity)
  const deeper = filled.filter((line) => depth(line) > least + 1)
  if (deeper.length === 0) return false
  if (filled.some((line) => /[:{([\\=>]\s*$|^\s*[}\])]/.test(line))) return true
  return !deeper.every(isProse)
}

/** A line indented directly below another one that is no item: YAML with lists, or a script with comments */
function isNested(lines: string[]): boolean {
  let inItem = false
  return lines.some((line, i) => {
    if (!line.trim()) return false
    if (ITEM.test(line)) inItem = true
    else if (depth(line) === 0) inItem = false
    const above = lines[i - 1]
    return !inItem && !!above?.trim() && depth(line) > depth(above) + 1 && !isProse(line)
  })
}

// ---------------------------------------------------------------- what stays as it is in Markdown

/** read as Markdown, its last line would make a heading of the lines above */
const frontMatterAsCode = (text: string) => text.replace(FRONT_MATTER, '```yaml\n$&\n```\n')

const FORMULA = /\$\$[^]+?\$\$|(?<![\w$\\])\$(?=[^\s$])[^$|\n]*[^\s$|\\]\$(?![\w$])|\\\[[^]+?\\\]|\\\([^\n]+?\\\)/g
/** from one space, quotation mark, table line or Chinese punctuation mark to the next */
const WORD = /[^\s"'`|，。；：！？、（）【】《》「」“”]+/g
const MARKED = /^(\*\*\*|\*\*|\*|__|_|~~)(.+)(\1[.,;:!?)]*)$/

const MAYBE_RAW = /[\\$]|\*\.|\/\*|\*\/|__[a-z]/

/** Paths, patterns and formulas keep their characters. Code does so anyway. */
function keepRaw(text: string): string {
  if (!MAYBE_RAW.test(text)) return text
  const spots: [number, number][] = []
  const collect = (node: Tree) => {
    if (/^(?:code|inlineCode|html)$/.test(node.type)) spots.push([startOf(node), endOf(node)])
    else node.children?.forEach(collect)
  }
  collect(parseTree(text))
  let out = ''
  let at = 0
  for (const [start, end] of [...spots, [text.length, text.length]]) {
    out += keepFormulas(text.slice(at, start)) + text.slice(start, end)
    at = end
  }
  return out
}

function keepFormulas(text: string): string {
  let out = ''
  let at = 0
  for (const { 0: formula, index } of text.matchAll(FORMULA)) {
    // \[x\] can also be a bracket that was escaped
    if (formula[0] === '\\' && !/[\\^_={}+<>]|^\s|^\w{1,3}$/.test(formula.slice(2, -2))) continue
    out += keepWords(text.slice(at, index)) + literally(formula)
    at = index + formula.length
  }
  return out + keepWords(text.slice(at))
}

const keepWords = (text: string) =>
  text.replace(WORD, (word) => {
    const [, open = '', inside = word, close = ''] = MARKED.exec(word) ?? []
    if (!isRaw(inside)) return word
    return open + (inside.includes('](') ? inside.replace(/\\/g, '\\\\') : literally(inside)) + close
  })

/** Markdown puts a backslash only before the punctuation it uses itself. */
function isRaw(word: string): boolean {
  if (/(?:^|[^\\]|\w\\)\*\.\w|\/\*|\*\*\/|__[a-z][a-z\d_]*__/.test(word)) return true
  if (!word.includes('\\')) return false
  if (/^\d{1,9}\\[.)]$/.test(word)) return false
  return /[a-z]:\\|^\\\\|^(?:\.{1,2}|~|%\w+%)\\|\\[\p{L}\p{N}{}",;:%=/?^.]|\.[*+]|\(\?|\[\^/iu.test(word)
}
