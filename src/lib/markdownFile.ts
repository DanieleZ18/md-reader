export type Eol = '\r\n' | '\n'

export type ParsedFile =
  | { ok: true; bom: boolean; eol: Eol; frontMatter: string | null; body: string }
  | { ok: false; reason: 'not-utf8' }

export function parseFile(bytes: Uint8Array): ParsedFile {
  const bom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, reason: 'not-utf8' }
  }

  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') crlf++
      else lf++
    }
  }
  const eol: Eol = crlf > lf ? '\r\n' : '\n'

  let frontMatter: string | null = null
  let body = text
  const firstLine = readLine(text, 0)
  if (firstLine.content === '---') {
    let pos = firstLine.end
    while (pos < text.length) {
      const line = readLine(text, pos)
      if (line.content === '---' || line.content === '...') {
        frontMatter = text.slice(0, line.end)
        body = text.slice(line.end)
        break
      }
      pos = line.end
    }
  }

  return { ok: true, bom, eol, frontMatter, body }
}

function readLine(text: string, from: number): { content: string; end: number } {
  const nl = text.indexOf('\n', from)
  if (nl === -1) return { content: text.slice(from), end: text.length }
  const end = nl + 1
  const contentEnd = text[nl - 1] === '\r' ? nl - 1 : nl
  return { content: text.slice(from, contentEnd), end }
}

export function frontMatterInner(fm: string): string {
  const openEnd = fm.indexOf('\n') + 1
  let end = fm.length
  if (fm.endsWith('\n')) end -= 1
  const closeStart = fm.lastIndexOf('\n', end - 1) + 1
  let inner = fm.slice(openEnd, closeStart).replace(/\r\n?/g, '\n')
  if (inner.endsWith('\n')) inner = inner.slice(0, -1)
  return inner
}

export function rebuildFrontMatter(original: string, inner: string, eol: Eol): string {
  if (inner === frontMatterInner(original)) return original
  const openEnd = original.indexOf('\n') + 1
  let end = original.length
  let trailing = ''
  if (original.endsWith('\n')) {
    trailing = original.endsWith('\r\n') ? '\r\n' : '\n'
    end -= trailing.length
  }
  const closeStart = original.lastIndexOf('\n', end - 1) + 1
  const closeLine = original.slice(closeStart, end)
  let out = original.slice(0, openEnd)
  if (inner !== '') out += inner.replace(/\n/g, eol) + eol
  return out + closeLine + trailing
}

export function serializeFile(p: {
  bom: boolean
  frontMatter: string | null
  body: string
}): Uint8Array {
  const text = (p.bom ? '\uFEFF' : '') + (p.frontMatter ?? '') + p.body
  return new TextEncoder().encode(text)
}
