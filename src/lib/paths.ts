export const pathKey = (p: string) => p.replace(/\//g, '\\').toLowerCase()
export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p
export const dirName = (p: string) =>
  p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')))
