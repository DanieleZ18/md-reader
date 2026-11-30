import type { Eol } from './markdownFile'

function rawOffset(raw: string, lfOffset: number): number {
  let li = 0
  let ri = 0
  while (ri < raw.length && li < lfOffset) {
    if (raw[ri] === '\r' && raw[ri + 1] === '\n') ri += 2
    else ri += 1
    li += 1
  }
  return ri
}

export function spliceEdit(raw: string, editedLf: string, eol: Eol): string {
  const lf = raw.replace(/\r\n?/g, '\n')
  let p = 0
  const maxP = Math.min(lf.length, editedLf.length)
  while (p < maxP && lf[p] === editedLf[p]) p++
  let s = 0
  const maxS = Math.min(lf.length - p, editedLf.length - p)
  while (s < maxS && lf[lf.length - 1 - s] === editedLf[editedLf.length - 1 - s]) s++
  const rawStart = rawOffset(raw, p)
  const rawEnd = rawOffset(raw, lf.length - s)
  const mid = editedLf.slice(p, editedLf.length - s).replace(/\n/g, eol)
  return raw.slice(0, rawStart) + mid + raw.slice(rawEnd)
}
