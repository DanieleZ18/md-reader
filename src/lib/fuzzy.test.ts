import { describe, expect, test } from 'vitest'
import { fuzzyMatch, fuzzyScore } from './fuzzy'

describe('fuzzyMatch', () => {
  test('plan cases', () => {
    expect(fuzzyScore('agm', 'AGENTS.md')).not.toBeNull()
    expect(fuzzyScore('xyz', 'AGENTS.md')).toBeNull()
    expect(fuzzyScore('read', 'README.md')!).toBeGreaterThan(fuzzyScore('read', 'thread.md')!)
    expect(fuzzyScore('', 'anything.md')).toBe(0)
    expect(fuzzyScore('AGM', 'agents.md')).not.toBeNull()
    expect(fuzzyScore('agm', 'AGENTS.MD')).not.toBeNull()
    expect(fuzzyScore('待', '待办.md')).not.toBeNull()
  })

  test('exact body > prefix > word boundary > scattered', () => {
    const q = 'note'
    const exact = fuzzyScore(q, 'note.md')!
    const prefix = fuzzyScore(q, 'notes.md')!
    const boundary = fuzzyScore(q, 'x-note.md')!
    const scattered = fuzzyScore(q, 'n_o_t_e.md')!
    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(boundary)
    expect(boundary).toBeGreaterThan(scattered)
  })

  test('same score prefers shorter names', () => {
    // both match 'ab' at the same positions; the shorter name wins
    expect(fuzzyScore('ab', 'a-b.md')!).toBeGreaterThan(fuzzyScore('ab', 'a-b-longer.md')!)
  })

  test('positions are the matched character indices', () => {
    const m = fuzzyMatch('am', 'AGENTS.md')
    expect(m).not.toBeNull()
    expect(m!.positions).toEqual([0, 7])
    const m2 = fuzzyMatch('read', 'thread.md')
    expect(m2!.positions).toEqual([2, 3, 4, 5])
  })

  test('empty query matches with score 0 and no positions', () => {
    expect(fuzzyMatch('', 'x.md')).toEqual({ score: 0, positions: [] })
  })
})
