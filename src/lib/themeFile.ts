export interface ThemeMeta {
  name: string
  author: string | null
  mode: 'light' | 'dark'
}

export type ThemeCheck =
  | { ok: true; meta: ThemeMeta }
  | { ok: false; reason: 'no-name' | 'bad-mode' | 'remote-url' | 'import' }

const HEADER = /^\s*\/\*([\s\S]*?)\*\//
const FIELD = /@(name|author|mode)\b[^\S\r\n]*([^\r\n*]*)/g
const IMPORT = /@import\b/i
// url( / image-set( containing a remote address: http:, https:, or
// protocol-relative //. Case-insensitive; optional quote and whitespace.
const REMOTE = /\b(?:url|image-set)\(\s*['"]?\s*(?:https?:|\/\/)/i

/** First comment block must declare @name, @author (optional) and @mode. */
export function checkTheme(css: string): ThemeCheck {
  const m = css.match(HEADER)
  if (!m) return { ok: false, reason: 'no-name' }
  const fields: Record<string, string> = {}
  for (const f of m[1].matchAll(FIELD)) {
    if (fields[f[1]] === undefined) fields[f[1]] = f[2].trim()
  }
  if (!fields.name) return { ok: false, reason: 'no-name' }
  if (fields.mode !== 'light' && fields.mode !== 'dark') {
    return { ok: false, reason: 'bad-mode' }
  }
  if (IMPORT.test(css)) return { ok: false, reason: 'import' }
  if (REMOTE.test(css)) return { ok: false, reason: 'remote-url' }
  return {
    ok: true,
    meta: { name: fields.name, author: fields.author || null, mode: fields.mode },
  }
}
