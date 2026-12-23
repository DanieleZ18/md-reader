// Brings HTML from the clipboard into a form that Markdown has: tables with one
// line in each cell, code blocks without the frame a page draws around them.

/** what is cleaned below; everything else goes to the editor as it came */
const CONCERNS = /<(?:table|pre)\b/i

export function tidyHtml(html: string): string {
  // the editor's own copies are complete
  if (!CONCERNS.test(html) || html.includes('data-pm-slice')) return html
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  body.querySelectorAll('table').forEach(tidyTable)
  body.querySelectorAll('pre').forEach(tidyCode)
  return body.innerHTML
}

/** Marks up nothing but single words, as when a part of a code block was copied. */
export const isBare = (html: string) => !/<(?!(?:html|body|head|meta|span|font|br)\b)[a-z]/i.test(html)

const BLOCKS =
  'address,article,aside,blockquote,dd,div,dl,dt,figure,figcaption,footer,h1,h2,h3,h4,h5,h6,header,li,main,ol,p,pre,section,ul'

function tidyTable(table: HTMLTableElement) {
  const doc = table.ownerDocument
  const rows = [...table.rows]
  // a frame for the layout of a page or a mail, or a single value of a spreadsheet
  if (table.querySelector('table') || (rows.length === 1 && rows[0].cells.length === 1)) {
    const parts = rows.flatMap((row) => [...row.cells]).map((cell) => {
      const part = doc.createElement('div')
      part.append(...cell.childNodes)
      return part
    })
    table.replaceWith(...parts)
    return
  }

  // a cell that covers several places stands in the first, the others are empty
  const grid: (HTMLTableCellElement | null)[][] = rows.map(() => [])
  rows.forEach((row, r) => {
    let c = 0
    for (const cell of row.cells) {
      while (grid[r][c] !== undefined) c++
      const bottom = Math.min(rows.length, r + (cell.rowSpan || rows.length))
      for (let y = r; y < bottom; y++) {
        for (let x = c; x < c + cell.colSpan; x++) grid[y][x] ??= y === r && x === c ? cell : null
      }
    }
  })
  const width = Math.max(0, ...grid.map((cells) => cells.length))

  const next = doc.createElement('table')
  grid.forEach((cells, r) => {
    const head = r === 0 && !!rows[0].querySelector('th')
    const row = next.insertRow()
    for (let c = 0; c < width; c++) {
      const place = row.appendChild(doc.createElement(head ? 'th' : 'td'))
      const cell = cells[c]
      if (!cell) continue
      const align = cell.style.textAlign
      if (align === 'center' || align === 'right') place.style.textAlign = align
      cell.querySelectorAll('br').forEach((br) => br.replaceWith(' '))
      cell.querySelectorAll(BLOCKS).forEach((block) => block.replaceWith(' ', ...block.childNodes, ' '))
      place.append(...cell.childNodes)
    }
  })
  const caption = table.caption
  if (caption) {
    const above = doc.createElement('p')
    above.append(...caption.childNodes)
    table.before(above)
  }
  table.replaceWith(next)
}

/** the text of a code block, with a line break wherever the page shows one */
function codeText(from: Node): string {
  let text = ''
  const add = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) text += node.nodeValue
    if (!(node instanceof Element) || node.localName === 'button') return
    if (node.localName === 'br') text += '\n'
    const line = node !== from && /^(?:div|p|li|tr)$/.test(node.localName)
    if (line && text && !text.endsWith('\n')) text += '\n'
    node.childNodes.forEach(add)
    if (line && node.nextSibling && !text.endsWith('\n')) text += '\n'
  }
  add(from)
  return text
}

const LANGUAGE = /(?:^|\s)(?:language|lang|highlight-source)-([\w#+.-]+)/

function tidyCode(pre: HTMLPreElement) {
  const parts = [...pre.querySelectorAll('code')]
  // `$ <code>npm i</code>`: the text beside it belongs to the block
  const beside = [...pre.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue!.trim())
  const text =
    parts.length === 0 || beside
      ? codeText(pre)
      : parts.map((part) => (parts.length > 1 ? codeText(part).replace(/\n$/, '') : codeText(part))).join('\n')

  let language = pre.dataset.language ?? ''
  for (const el of [...parts, pre, pre.parentElement!, pre.parentElement!.parentElement]) {
    language ||= LANGUAGE.exec(el?.className ?? '')?.[1] ?? ''
  }

  // what a page puts around a code block: boxes, a copy button, the language
  const others = (el: Element) => {
    const copy = el.cloneNode(true) as Element
    copy.querySelectorAll('pre, button').forEach((child) => child.remove())
    return copy.querySelector('img, hr') ? 'something else' : copy.textContent!.trim().toLowerCase()
  }
  let frame: Element = pre
  for (let el = pre.parentElement; el && /^(?:div|figure|section)$/.test(el.localName); el = el.parentElement) {
    if (el.querySelectorAll('pre').length > 1) break
    const rest = others(el)
    if (rest && rest !== language.toLowerCase()) break
    frame = el
  }

  const doc = pre.ownerDocument
  const next = doc.createElement('pre')
  if (language) next.dataset.language = language
  next.appendChild(doc.createElement('code')).textContent = text.replace(/\n+$/, '')
  frame.replaceWith(next)
}
