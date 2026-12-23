import { describe, expect, test } from 'vitest'
import { matchBlocks } from './blockMatch'

/** classic quadratic LCS length, the reference the fast paths are checked against */
function lcsLength(a: string[], b: string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0)
  for (let i = a.length - 1; i >= 0; i--) {
    const row = new Array<number>(b.length + 1).fill(0)
    for (let j = b.length - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? prev[j + 1] + 1 : Math.max(prev[j], row[j + 1])
    }
    prev = row
  }
  return prev[0]
}

/** every pair points at an equal block and the pairs never cross */
function expectValid(current: string[], base: string[], match: (number | null)[]) {
  expect(match.length).toBe(current.length)
  let last = -1
  match.forEach((j, i) => {
    if (j === null) return
    expect(base[j]).toBe(current[i])
    expect(j).toBeGreaterThan(last)
    last = j
  })
}

const matched = (m: (number | null)[]) => m.filter((j) => j !== null).length

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('matchBlocks', () => {
  test('identical lists match one to one', () => {
    expect(matchBlocks(['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual([0, 1, 2])
    expect(matchBlocks([], [])).toEqual([])
    expect(matchBlocks(['a'], [])).toEqual([null])
    expect(matchBlocks([], ['a'])).toEqual([])
  })

  test('insert, delete and move', () => {
    expect(matchBlocks(['a', 'NEW', 'b', 'c'], ['a', 'b', 'c'])).toEqual([0, null, 1, 2])
    expect(matchBlocks(['a', 'c'], ['a', 'b', 'c'])).toEqual([0, 2])
    const moved = matchBlocks(['c', 'a'], ['a', 'b', 'c'])
    expectValid(['c', 'a'], ['a', 'b', 'c'], moved)
    expect(matched(moved)).toBe(1)
  })

  test('an edit in place keeps the untouched duplicate that follows it', () => {
    // the second "same" was not touched: it must stay paired with its own
    // baseline block, not with the one that was edited away
    expect(matchBlocks(['changed', 'same'], ['same', 'same'])).toEqual([null, 1])
    expect(matchBlocks(['same', 'changed'], ['same', 'same'])).toEqual([0, null])
    // and so do the look-alikes between several edits
    const current = ['new', 'same', 'same', 'other', 'same', 'last']
    expect(matchBlocks(current, Array(6).fill('same'))).toEqual([null, 1, 2, null, 4, null])
  })

  test('finds a longest common subsequence on random lists', () => {
    const next = rng(20261205)
    for (let round = 0; round < 400; round++) {
      const alphabet = 2 + Math.floor(next() * 5)
      const list = (len: number) =>
        Array.from({ length: len }, () => String.fromCharCode(97 + Math.floor(next() * alphabet)))
      const current = list(Math.floor(next() * 40))
      const base = list(Math.floor(next() * 40))
      // both strategies: the table (default for small lists) and the diff
      for (const limits of [undefined, { tableMaxCells: 0, maxEdits: 4000 }]) {
        const match = matchBlocks(current, base, limits)
        expectValid(current, base, match)
        expect(matched(match)).toBe(lcsLength(current, base))
      }
    }
  })

  test('past the edit budget the differing region stays unpaired, the ends stay paired', () => {
    const base = ['head', 'a', 'b', 'c', 'tail']
    const current = ['head', 'w', 'b', 'x', 'y', 'tail']
    expect(matchBlocks(current, base, { tableMaxCells: 0, maxEdits: 3 })).toEqual([
      0,
      null,
      null,
      null,
      null,
      4,
    ])
    expect(matchBlocks(current, base, { tableMaxCells: 0, maxEdits: 100 })).toEqual([
      0,
      null,
      2,
      null,
      null,
      4,
    ])
  })

  test('a very long list edited at both ends keeps everything in between', () => {
    const n = 60_000
    const base = Array.from({ length: n }, (_, i) => `block ${i}`)
    const current = [...base]
    current[0] = 'new first'
    current[n - 1] = 'new last'
    const match = matchBlocks(current, base)
    expect(match[0]).toBeNull()
    expect(match[n - 1]).toBeNull()
    for (let i = 1; i < n - 1; i++) {
      if (match[i] !== i) throw new Error(`block ${i} lost its pair: ${match[i]}`)
    }
  })

  test('scattered edits, inserts and deletes in a long list are matched exactly', () => {
    const next = rng(7)
    const base = Array.from({ length: 12_000 }, (_, i) => `block ${i}`)
    const current: string[] = []
    let kept = 0
    base.forEach((b, i) => {
      const r = next()
      if (i % 97 === 3) {
        if (r < 0.34) current.push(`edited ${i}`)
        else if (r < 0.67) current.push(b, `inserted ${i}`)
        // else: deleted
        if (r >= 0.34 && r < 0.67) kept++
      } else {
        current.push(b)
        kept++
      }
    })
    const match = matchBlocks(current, base)
    expectValid(current, base, match)
    // all blocks are distinct, so the LCS is exactly the blocks that survived
    expect(matched(match)).toBe(kept)
  })

  test('two long lists with almost nothing in common still give a valid answer quickly', () => {
    const n = 9_000
    const base = ['head', ...Array.from({ length: n }, (_, i) => `old ${i}`), 'tail']
    const current = ['head', ...Array.from({ length: n }, (_, i) => `new ${i}`), 'tail']
    const started = performance.now()
    const match = matchBlocks(current, base)
    expectValid(current, base, match)
    expect(match[0]).toBe(0)
    expect(match[n + 1]).toBe(n + 1)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
