// Link and image URL classification for the editor. Pure helpers — the
// Tauri-facing parts (convertFileSrc, open_external invoke) stay at the
// call site so this stays unit-testable.
import { dirName } from './paths'

const HTTP_RE = /^https?:\/\//i
const MD_RE = /\.(md|markdown)$/i

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

const stripFragment = (s: string): string => {
  const i = s.indexOf('#')
  return i >= 0 ? s.slice(0, i) : s
}

export const isAbsPath = (p: string): boolean =>
  /^[a-zA-Z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p)

/** joins `rel` onto the directory of `docPath`; handles ., .., %20, #frag */
export function resolveDocPath(
  docPath: string | null | undefined,
  rel: string,
): string | null {
  return resolveBarePath(docPath, decode(stripFragment(rel)))
}

function resolveBarePath(docPath: string | null | undefined, bare: string): string | null {
  if (bare === '') return null
  let full = bare
  // drive-letter and UNC paths before the scheme check: C:/x also matches ://
  if (!isAbsPath(bare)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(bare)) return null
    if (!docPath) return null
    full = `${dirName(docPath)}\\${bare}`
  }
  const unc = /^[\\/]{2}/.test(full)
  // .. stops at the drive, or at the share of a network path
  const top = unc ? 2 : 1
  const parts: string[] = []
  for (const seg of full.split(/[\\/]/)) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length <= top) return null
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return (unc ? '\\\\' : '') + parts.join('\\')
}

export type LinkTarget =
  | { kind: 'http'; url: string }
  | { kind: 'local'; path: string }
  | { kind: 'ignore' }

/** classifies a markdown link href: http(s) → system browser, local .md → open in-app */
export function classifyLink(
  docPath: string | null | undefined,
  href: string,
): LinkTarget {
  if (HTTP_RE.test(href)) return { kind: 'http', url: href }
  const bare = decode(stripFragment(href))
  if (!MD_RE.test(bare)) return { kind: 'ignore' }
  const p = resolveBarePath(docPath, bare)
  return p !== null ? { kind: 'local', path: p } : { kind: 'ignore' }
}

export type ImageTarget =
  | { kind: 'remote' }
  | { kind: 'local'; path: string }
  | { kind: 'pass' }

/** the computer in a network path, `\\host\share\…` */
const hostOf = (path: string): string | undefined => /^[\\/]{2}([^\\/]+)/.exec(path)?.[1].toLowerCase()

export function classifyImage(
  docPath: string | null | undefined,
  src: string,
): ImageTarget {
  if (src.startsWith('//')) return { kind: 'remote' }
  // scheme check after isAbsPath: D:/x.webp is a drive path, not a scheme
  if (!isAbsPath(src) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) {
    return { kind: /^data:/i.test(src) ? 'pass' : 'remote' }
  }
  const p = resolveDocPath(docPath, src)
  if (p === null) return { kind: 'pass' }
  // Windows signs in by itself to a computer that a path leads to, and gives a
  // hash of the password away: so only to the one the document is on.
  // src-tauri/src/images.rs keeps to that as well.
  const host = hostOf(p)
  return host === undefined || host === hostOf(docPath ?? '') ? { kind: 'local', path: p } : { kind: 'remote' }
}

const xmlEscape = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/**
 * Inline SVG placeholder for remote images (the app never goes online). In it
 * the media query tells whether the theme around it is a dark one.
 */
export function remoteImagePlaceholder(url: string): string {
  const short = url.length > 64 ? `${url.slice(0, 61)}…` : url
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="72">` +
    `<style>rect{fill:#000;fill-opacity:.05}path{stroke:#5b646c}text{fill:#5b646c;font:14px 'Microsoft YaHei UI',sans-serif}` +
    `.a{font-size:11.5px}@media (prefers-color-scheme:dark){rect{fill:#fff;fill-opacity:.06}path{stroke:#a7b2b9}text{fill:#a7b2b9}}</style>` +
    `<rect width="100%" height="100%"/>` +
    `<path d="M20 26h24v20H20zM20 42l7-7 6 6 3-3 8 8M18 22l28 28" fill="none" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<text x="62" y="32">网络图片未加载</text>` +
    `<text class="a" x="62" y="52">${xmlEscape(short)}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
