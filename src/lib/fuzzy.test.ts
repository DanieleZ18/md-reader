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

  test('a name that contains the typed word beats scattered letters', () => {
    const best = (q: string, names: string[]) =>
      names.sort((a, b) => (fuzzyScore(q, b) ?? -1) - (fuzzyScore(q, a) ?? -1))[0]
    expect(best('design', ['dev-settings-ignore.md', '2026-11-27-md-reader-design.md'])).toBe(
      '2026-11-27-md-reader-design.md',
    )
    expect(best('report', ['repo-rate.md', 'repository-tips.md', 'roundtrip-report.md'])).toBe(
      'roundtrip-report.md',
    )
    // even when every scattered letter starts a word and the other name is long
    expect(best('abcd', ['a-b-c-d.md', `${'x'.repeat(240)}abcd.md`])).toMatch(/^x/)
  })

  test('the typed word itself is highlighted, at a word start if there is one', () => {
    expect(fuzzyMatch('plan', 'project-plan.md')!.positions).toEqual([8, 9, 10, 11])
    expect(fuzzyMatch('plan', 'explanation-plan.md')!.positions).toEqual([12, 13, 14, 15])
  })

  test('spaces around the query do not count', () => {
    expect(fuzzyMatch('readme ', 'README.md')).toEqual(fuzzyMatch('readme', 'README.md'))
    expect(fuzzyMatch('  ', 'x.md')).toEqual({ score: 0, positions: [], dirPositions: [] })
  })

  test('every word of the query must match, in the name or in the folder', () => {
    const found = (q: string, name: string, dir = '') => fuzzyMatch(q, name, dir) !== null
    expect(found('md reader', '2026-11-27-md-reader.md')).toBe(true)
    expect(found('会议 终稿', '项目会议纪要（终稿）.md')).toBe(true)
    expect(found('会议　终稿', '项目会议纪要（终稿）.md')).toBe(true)
    expect(found('meeting plan', 'meeting-notes.md')).toBe(false)
    for (const q of ['skill-70', 'skill-70 skill', 'skill-70/skill', 'SKILL-70\\skill.md', 'skill-70/']) {
      expect(found(q, 'SKILL.md', 'skills\\skill-70'), q).toBe(true)
      expect(found(q, 'SKILL.md', 'skills\\skill-7'), q).toBe(false)
    }
    // in the folder only as it was typed
    expect(found('sl', 'x.md', 'skills')).toBe(false)
  })

  test('what matches is highlighted in the name and in the folder', () => {
    // word by word
    expect(fuzzyMatch('note meet', 'meeting-notes.md')).toMatchObject({
      positions: [8, 9, 10, 11, 0, 1, 2, 3],
      dirPositions: [],
    })
    expect(fuzzyMatch('b/skill', 'SKILL.md', 'a\\b')).toMatchObject({
      positions: [0, 1, 2, 3, 4],
      dirPositions: [2],
    })
  })

  test('the whole query in the name comes first, a match in the folder last', () => {
    const files: [string, string][] = [
      ['x.md', 'meeting notes'],
      ['m-e-e-t-i-n-g-n-o-t-e-s.md', ''],
      ['meeting-notes.md', ''],
      ['the notes of a much longer meeting notes file from last year.md', ''],
    ]
    const ranked = files
      .map(([name, dir]) => ({ name, score: fuzzyMatch('meeting notes', name, dir)!.score }))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.name)
    expect(ranked).toEqual([files[3][0], files[2][0], files[1][0], files[0][0]])
    expect(fuzzyScore('skill', 's-k-i-l-l.md')!).toBeGreaterThan(fuzzyMatch('skill', 'x.md', 'skill')!.score)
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

  // İ is two characters long in lower case
  test('a letter that grows in lower case does not shift the match', () => {
    expect(fuzzyMatch('foo bar', 'İ foo bar.md')?.positions).toEqual([2, 3, 4, 5, 6, 7, 8])
    expect(fuzzyMatch('foo bar.md', 'İİ foo bar.md')?.positions[0]).toBe(3)
    expect(fuzzyMatch('sub', 'x.md', 'İ\\sub')?.dirPositions).toEqual([2, 3, 4])
  })

  test('empty query matches with score 0 and no positions', () => {
    expect(fuzzyMatch('', 'x.md')).toEqual({ score: 0, positions: [], dirPositions: [] })
  })
})
