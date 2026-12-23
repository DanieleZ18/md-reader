// Subsequence match for Ctrl+P style file search.
// Case-insensitive. Spaces and slashes separate the words of a query, and each
// has to match: in the name, or as one piece in the folder, which counts far
// less. A name that contains the query as it was typed always beats scattered
// letters. Bonuses: match at the start, consecutive characters,
// word boundaries (- _ . space, camelCase humps, CJK↔latin edges), and an
// exact match on the file's name body (without extension). Penalties:
// match span and name length, so shorter, tighter names win ties.

const SEPARATORS = new Set(['-', '_', '.', ' ', '/', '\\', '(', ')', '[', ']'])
const isCjk = (c: string) => /[⺀-鿿豈-﫿]/.test(c)

function isBoundary(name: string, i: number): boolean {
  if (i === 0) return true
  const prev = name[i - 1]
  if (SEPARATORS.has(prev)) return true
  if (/[a-z0-9]/.test(prev) && /[A-Z]/.test(name[i])) return true
  if (isCjk(prev) !== isCjk(name[i])) return true
  return false
}

/** lower case that keeps every position: İ alone would become two characters */
const lower = (s: string) => {
  const l = s.toLowerCase()
  return l.length === s.length ? l : s.replace(/[^İ]+/g, (part) => part.toLowerCase())
}

function nameBody(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export interface FuzzyMatch {
  score: number
  /** matched characters of the name */
  positions: number[]
  /** matched characters of the folder */
  dirPositions: number[]
}

/** where `q` stands in the name as one piece, at a word boundary if possible */
function findWhole(q: string, n: string, name: string): number {
  const first = n.indexOf(q)
  for (let i = first; i >= 0; i = n.indexOf(q, i + 1)) {
    if (isBoundary(name, i)) return i
  }
  return first
}

/** matches one word, or the whole query, against the name; `q` and `n` in lower case */
function matchName(q: string, n: string, name: string): Omit<FuzzyMatch, 'dirPositions'> | null {
  const positions: number[] = []
  const whole = findWhole(q, n, name)
  for (let i = Math.max(whole, 0), qi = 0; i < name.length && qi < q.length; i++) {
    if (n[i] === q[qi]) {
      positions.push(i)
      qi++
    }
  }
  if (positions.length < q.length) return null

  // Scattered letters can gain 8 per letter over a whole match, and lose up
  // to 255 less for the length of the name.
  let score = whole >= 0 ? 300 + q.length * 8 : 0
  for (let k = 0; k < positions.length; k++) {
    const i = positions[k]
    score += 10
    if (isBoundary(name, i)) score += 8
    if (k > 0 && i === positions[k - 1] + 1) score += 15
  }
  if (positions[0] === 0) score += 20
  const span = positions[positions.length - 1] - positions[0] + 1
  score -= (span - q.length) * 2
  score -= name.length
  if (n === q || nameBody(n) === q) score += 40
  return { score, positions }
}

/** `dir` is the folder as the list shows it: a word can be found there instead */
export function fuzzyMatch(query: string, name: string, dir = ''): FuzzyMatch | null {
  const q = lower(query.trim())
  const n = lower(name)
  const words = q.split(/[\s/\\]+/).filter(Boolean)
  if (words.length > 1 && n.includes(q)) {
    const m = matchName(q, n, name)!
    return { ...m, score: m.score + words.length * 1000, dirPositions: [] }
  }
  const out: FuzzyMatch = { score: 0, positions: [], dirPositions: [] }
  for (const word of words) {
    const m = matchName(word, n, name)
    if (m) {
      out.score += m.score
      out.positions.push(...m.positions)
      continue
    }
    const at = lower(dir).indexOf(word)
    if (at < 0) return null
    out.score -= 1000
    for (let i = 0; i < word.length; i++) out.dirPositions.push(at + i)
  }
  return out
}

export function fuzzyScore(query: string, name: string): number | null {
  return fuzzyMatch(query, name)?.score ?? null
}
