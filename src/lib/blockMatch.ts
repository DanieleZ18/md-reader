// Pairs the editor's current top-level blocks with the baseline's blocks by
// exact text. A save usually touches a handful of blocks, so the work is kept
// proportional to the size of the change, not to the size of the document.

export interface MatchLimits {
  /** differing regions up to this many table cells use the plain LCS table */
  tableMaxCells: number
  /** larger regions give up after this many block-level inserts plus deletes */
  maxEdits: number
}

const DEFAULT_LIMITS: MatchLimits = { tableMaxCells: 16_000_000, maxEdits: 4_000 }

/**
 * For each current block: the index of the baseline block it keeps, or null.
 * Pairs never cross and each pair has equal text. The result is a longest
 * common subsequence, except when a region too large for the table also
 * differs by more than `maxEdits` blocks: that region stays unpaired.
 */
export function matchBlocks(
  current: readonly string[],
  base: readonly string[],
  limits: MatchLimits = DEFAULT_LIMITS,
): (number | null)[] {
  const match = new Array<number | null>(current.length).fill(null)

  // Equal blocks at both ends pair up first. An edit in place then keeps the
  // blocks around it paired with their own baseline block, even when a
  // look-alike block sits next to it.
  let head = 0
  const headMax = Math.min(current.length, base.length)
  while (head < headMax && current[head] === base[head]) {
    match[head] = head
    head++
  }
  let cEnd = current.length
  let bEnd = base.length
  while (cEnd > head && bEnd > head && current[cEnd - 1] === base[bEnd - 1]) {
    cEnd--
    bEnd--
    match[cEnd] = bEnd
  }

  const n = cEnd - head
  const m = bEnd - head
  if (n === 0 || m === 0) return match
  if (n === m && editedInPlace(current, base, head, cEnd)) {
    for (let i = head; i < cEnd; i++) if (current[i] === base[i]) match[i] = i
    return match
  }
  if (n * m <= limits.tableMaxCells) {
    tableMatch(current, base, head, cEnd, bEnd, match)
  } else {
    diffMatch(current, base, head, cEnd, bEnd, limits.maxEdits, match)
  }
  return match
}

/**
 * Whether every text that differs from its counterpart is new. Then no other
 * pairing keeps more blocks, and among look-alikes this one is the right one.
 */
function editedInPlace(current: readonly string[], base: readonly string[], lo: number, end: number): boolean {
  let known: Set<string> | undefined
  for (let i = lo; i < end; i++) {
    if (current[i] === base[i]) continue
    known ??= new Set(base.slice(lo, end))
    if (known.has(current[i])) return false
  }
  return true
}

/** LCS table over current[lo, cEnd) x base[lo, bEnd) */
function tableMatch(
  current: readonly string[],
  base: readonly string[],
  lo: number,
  cEnd: number,
  bEnd: number,
  match: (number | null)[],
) {
  const n = cEnd - lo
  const m = bEnd - lo
  const w = m + 1
  const dp = new Int32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        current[lo + i] === base[lo + j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (current[lo + i] === base[lo + j]) {
      match[lo + i] = lo + j
      i++
      j++
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i++
    } else {
      j++
    }
  }
}

/**
 * Myers' O(ND) diff over current[lo, cEnd) x base[lo, bEnd): time and memory
 * grow with the number of edits D, not with the product of the lengths.
 * Leaves the region unpaired when D would exceed `maxEdits`.
 */
function diffMatch(
  current: readonly string[],
  base: readonly string[],
  lo: number,
  cEnd: number,
  bEnd: number,
  maxEdits: number,
  match: (number | null)[],
) {
  const n = cEnd - lo
  const m = bEnd - lo
  const max = Math.min(n + m, maxEdits)
  const off = max + 1
  // v[off + k]: furthest x reached on diagonal k (x - y = k)
  const v = new Int32Array(2 * max + 3)
  // trace[d]: v for diagonals -d-1 .. d+1 as it was before round d
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
          ? v[off + k + 1]
          : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && current[lo + x] === base[lo + y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        backtrack(trace, d, n, m, lo, match)
        return
      }
    }
  }
}

function backtrack(
  trace: Int32Array[],
  dEnd: number,
  n: number,
  m: number,
  lo: number,
  match: (number | null)[],
) {
  let x = n
  let y = m
  for (let d = dEnd; d > 0; d--) {
    const prev = trace[d]
    const at = (k: number) => prev[k + d + 1]
    const k = x - y
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      match[lo + x] = lo + y
    }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    x--
    y--
    match[lo + x] = lo + y
  }
}
