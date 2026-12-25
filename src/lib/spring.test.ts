import { describe, expect, test } from 'vitest'
import { cssMs, SPRING_MS, springAt, springCurve } from './spring'

const rest = { from: 0, to: 1, speed: 0 }

test('a duration is the same as written and as the build writes it', () => {
  expect(['110ms', ' 260ms', '.11s', '0.26s', '1s', '0ms', '0s', ''].map(cssMs)).toEqual([
    110, 260, 110, 260, 1000, 0, 0, 0,
  ])
})

describe('spring', () => {
  test('goes from one place to the other without passing it', () => {
    let last = -1
    for (let t = 0; t <= SPRING_MS; t++) {
      const { at } = springAt(rest, t)
      expect(at).toBeGreaterThanOrEqual(last)
      expect(at).toBeLessThanOrEqual(1)
      last = at
    }
    expect(springAt(rest, 0)).toEqual({ at: 0, speed: 0 })
    expect(1 - last).toBeLessThan(0.0011)
  })

  test('turned round on the way it goes on from the same place at the same speed', () => {
    const { at, speed } = springAt(rest, 60)
    const back = { from: at, to: 0, speed }
    // in the next instant it is still going forward
    expect(springAt(back, 0)).toEqual({ at, speed })
    expect(springAt(back, 1).at).toBeGreaterThan(at)
    expect(springAt(back, 1).at - at).toBeCloseTo(speed, 2)
    expect(Math.abs(springAt(back, SPRING_MS + 60).at)).toBeLessThan(0.001)
  })

  test('turned round before it has moved, there is a curve all the same', () => {
    const { at, speed } = springAt(rest, 0)
    expect(springCurve({ from: at, to: 0, speed }, SPRING_MS)).toBe('linear')
  })

  test('the CSS curve stays within half a pixel of it on the way of the sidebar', () => {
    for (const move of [rest, { from: 0.4, to: 0, speed: 0.012 }]) {
      const ms = SPRING_MS + 60
      const stops = springCurve(move, ms).slice('linear('.length, -1).split(',').map(Number)
      expect(stops[0]).toBe(0)
      expect(stops.at(-1)).toBe(1)
      for (let t = 0; t <= ms; t += 0.5) {
        const x = (t / ms) * (stops.length - 1)
        const i = Math.min(Math.floor(x), stops.length - 2)
        const shown = move.from + (stops[i] + (stops[i + 1] - stops[i]) * (x - i)) * (move.to - move.from)
        expect(Math.abs(shown - springAt(move, t).at) * 248).toBeLessThan(0.5)
      }
    }
  })
})
