/** a CSS time in ms: the build writes 110ms as .11s */
export const cssMs = (time: string): number =>
  (Number.parseFloat(time) || 0) * (/\dms\s*$/.test(time) ? 1 : 1000)

// A critically damped spring: it goes to its place without passing it, and can
// be turned round on the way without a jolt.

/** ms until it has arrived, to a thousandth of the way, from rest */
export const SPRING_MS = 300
// (1 + x) e^-x = 0.001
const PULL = 9.2334 / SPRING_MS
const STEPS = 96

/** a move from `from` to `to`, begun at `speed` per ms */
export interface Move {
  from: number
  to: number
  speed: number
}

/** where it is after `t` ms, and how fast */
export function springAt({ from, to, speed }: Move, t: number): { at: number; speed: number } {
  const a = from - to
  const b = speed + PULL * a
  const e = Math.exp(-PULL * t)
  return { at: to + (a + b * t) * e, speed: (b - PULL * (a + b * t)) * e }
}

/** the same move as a CSS curve from 0 to 1, for an animation of `ms` */
export function springCurve(move: Move, ms: number): string {
  const way = move.to - move.from
  // turned round before it had moved: it is where it goes
  if (way === 0) return 'linear'
  const stops = Array.from({ length: STEPS }, (_, i) =>
    ((springAt(move, (ms * i) / STEPS).at - move.from) / way).toFixed(4),
  )
  return `linear(${stops.join(',')},1)`
}
