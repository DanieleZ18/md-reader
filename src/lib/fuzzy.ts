// Subsequence match for Ctrl+P style file search.
// Case-insensitive. Bonuses: match at the start, consecutive characters,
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

function nameBody(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

export interface FuzzyMatch {
  score: number
  positions: number[]
}

export function fuzzyMatch(query: string, name: string): FuzzyMatch | null {
  if (query.length === 0) return { score: 0, positions: [] }
  const q = query.toLowerCase()
  const n = name.toLowerCase()

  const positions: number[] = []
  for (let i = 0, qi = 0; i < name.length && qi < q.length; i++) {
    if (n[i] === q[qi]) {
      positions.push(i)
      qi++
    }
  }
  if (positions.length < q.length) return null

  let score = 0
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

export function fuzzyScore(query: string, name: string): number | null {
  return fuzzyMatch(query, name)?.score ?? null
}
