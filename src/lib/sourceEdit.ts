import { matchBlocks } from './blockMatch'
import type { Eol } from './markdownFile'

export function spliceEdit(raw: string, editedLf: string, eol: Eol): string {
  // Uniform files need no diff. Only mixed endings (or lone CRs) carry
  // information that the textarea's LF representation has lost.
  if (eol === '\n' && !raw.includes('\r')) return editedLf
  if (eol === '\r\n' && !/\r(?!\n)|(?<!\r)\n/.test(raw)) return editedLf.replace(/\n/g, eol)

  const endings = raw.match(/\r\n?|\n/g) ?? []
  const before = raw.split(/\r\n?|\n/)
  const after = editedLf.split('\n')
  const matches = matchBlocks(after, before)
  // Equal-length replacement runs are edits in place. Keep those line
  // endings too, rather than normalizing everything between distant edits.
  let oldStart = 0
  let newStart = 0
  for (let i = 0; i <= after.length; i++) {
    const j = i === after.length ? before.length : matches[i]
    if (j === null) continue
    if (i - newStart === j - oldStart) {
      for (let k = newStart; k < i; k++) matches[k] = oldStart + k - newStart
    }
    oldStart = j + 1
    newStart = i + 1
  }
  for (let i = 0; i < after.length - 1; i++) {
    const j = matches[i]
    const ending = j === null ? eol : endings[j] ?? eol
    // A blank LF after a standalone CR would be read as a single newline.
    const wouldJoin = !after[i] && ending === '\n' && after[i - 1]?.endsWith('\r')
    after[i] += wouldJoin ? '\r\n' : ending
  }
  return after.join('')
}
