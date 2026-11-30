import { describe, expect, test } from 'vitest'
import { docScale } from './docScale'

describe('docScale', () => {
  test('is 1 while the pane is within 1.6x of the column width', () => {
    expect(docScale(720, 720)).toBe(1)
    expect(docScale(1152, 720)).toBe(1) // exactly 1.6x
    expect(docScale(1150, 720)).toBe(1)
  })

  test('grows past 1.6x and caps at 1.25', () => {
    expect(docScale(1440, 720)).toBe(1.25)
    expect(docScale(3000, 720)).toBe(1.25)
  })

  test('quantizes to 0.025 steps', () => {
    // 1240 / (720 * 1.6) = 1.0763.. → nearest step is 1.075
    expect(docScale(1240, 720)).toBe(1.075)
    // 1300 / 1152 = 1.1284.. → 1.125
    expect(docScale(1300, 720)).toBe(1.125)
    for (const w of [1153, 1200, 1255, 1311, 1400, 1439]) {
      const s = docScale(w, 720)
      expect(Math.round(s / 0.025)).toBeCloseTo(s / 0.025, 9)
    }
  })

  test('a doc-width override changes the result', () => {
    // same pane: a narrower column leaves more room → larger scale
    expect(docScale(1300, 560)).toBeGreaterThan(docScale(1300, 720))
    expect(docScale(1300, 960)).toBe(1)
  })

  test('degenerate input stays 1', () => {
    expect(docScale(0, 720)).toBe(1)
    expect(docScale(1200, 0)).toBe(1)
    expect(docScale(Number.NaN, 720)).toBe(1)
  })
})
