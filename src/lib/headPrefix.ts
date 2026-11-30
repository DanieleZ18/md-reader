export function headPrefix(md: string, minChars: number): string {
  let pos = 0
  let fenceChar = ''
  let fenceLen = 0

  while (pos < md.length) {
    const nl = md.indexOf('\n', pos)
    const end = nl === -1 ? md.length : nl + 1
    const line = md.slice(pos, nl === -1 ? md.length : nl)

    if (fenceChar === '') {
      const m = /^(`{3,}|~{3,})/.exec(line.trimStart())
      if (m) {
        fenceChar = m[1][0]
        fenceLen = m[1].length
      } else if (/^\s*$/.test(line) && end >= minChars) {
        return md.slice(0, end)
      }
    } else {
      const body = line.replace(/^ {0,3}/, '')
      if (new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`).test(body)) {
        fenceChar = ''
        fenceLen = 0
      }
    }
    pos = end
  }
  return md
}
