export const pathKey = (p: string) => p.replace(/\//g, '\\').toLowerCase()
export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p
/** "E:" means the current folder on that drive, "E:x" a file in it: both are meant from the root */
export const fixDrive = (p: string) => p.replace(/^([a-zA-Z]:)(?![\\/])/, '$1\\')
export const dirName = (p: string) =>
  fixDrive(p.slice(0, Math.max(0, p.lastIndexOf('\\'), p.lastIndexOf('/'))))
/** the drive or network share a path is on: `D:\` or `\\server\share\` */
export const driveOf = (path: string) =>
  `${/^(?:[\\/]{2}[^\\/]+[\\/][^\\/]+|[a-z]:)/i.exec(path)?.[0] ?? ''}\\`
/** what the pathKey of everything below `dir` starts with */
export const dirPrefix = (dir: string) => pathKey(dir).replace(/\\+$/, '') + '\\'

interface Named {
  name: string
  path: string | null
}

/**
 * The folder that tells a document from the open ones of the same name, with
 * as many levels as that takes; '' when its name is enough or it has no path.
 */
export function tellingFolder(doc: Named, open: readonly Named[]): string {
  if (doc.path === null) return ''
  const same = open.filter((d) => d.path !== doc.path && pathKey(d.name) === pathKey(doc.name))
  if (same.length === 0) return ''
  const folders = (d: Named) => (d.path ?? '').split(/[\\/]/).slice(0, -1).filter(Boolean)
  const end = (d: Named, levels: number) => folders(d).slice(-levels).join('\\')
  let levels = 1
  const taken = () => same.some((d) => pathKey(end(d, levels)) === pathKey(end(doc, levels)))
  while (levels < folders(doc).length && taken()) levels++
  return end(doc, levels)
}

/** the name of a document as a question has to put it */
export function tellingName(doc: Named, open: readonly Named[]): string {
  const folder = tellingFolder(doc, open)
  return folder ? `${doc.name}（${folder}）` : doc.name
}
