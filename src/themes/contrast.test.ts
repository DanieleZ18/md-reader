import { describe, expect, test } from 'vitest'
import { themes } from '../state/themes'

// What has to be read can be read, in every theme the app brings along.

type Rgba = [number, number, number, number]

function parse(color: string): Rgba {
  const hex = /^#(..)(..)(..)$/.exec(color)
  if (hex) return [...hex.slice(1).map((h) => Number.parseInt(h, 16)), 1] as Rgba
  const [r, g, b, a = 1] = /^rgba?\((.*)\)$/.exec(color)![1].split(',').map(Number)
  return [r, g, b, a]
}

const over = ([r, g, b, a]: Rgba, below: Rgba): Rgba => [
  r * a + below[0] * (1 - a),
  g * a + below[1] * (1 - a),
  b * a + below[2] * (1 - a),
  1,
]

const luminance = ([r, g, b]: Rgba) => {
  const [x, y, z] = [r, g, b].map((v) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * x + 0.7152 * y + 0.0722 * z
}

const contrast = (a: Rgba, b: Rgba) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const SYNTAX = ['keyword', 'string', 'number', 'comment', 'function', 'type']

describe.each(themes.get().entries.map((e) => [e.id, e] as const))('%s', (_, { css, mode }) => {
  const value = (v: string) => new RegExp(`--mdr-${v}:\\s*([^;]+);`).exec(css)?.[1]
  const color = (v: string) => parse(value(v)!)
  const page = color('doc-bg')
  const raised = color('raised-bg')
  const code = color('code-bg')

  test('text on the page, on panels and in code', () => {
    const pairs: [string, Rgba, Rgba, number][] = [
      ['text', color('text'), page, 7],
      ['heading', color('heading'), page, 7],
      ['muted', color('muted'), page, 4.5],
      ['link', color('link'), page, 4.5],
      ['text on a panel', color('text'), raised, 7],
      ['muted on a panel', color('muted'), raised, 4.5],
      ['selected text', color('text'), over(color('selection'), page), 4.5],
      ['code', color('code-text'), code, 7],
      ...SYNTAX.map((s) => [s, color(`syntax-${s}`), code, 4.5] as [string, Rgba, Rgba, number]),
    ]
    for (const [what, a, b, least] of pairs) {
      expect(contrast(a, b), what).toBeGreaterThanOrEqual(least)
    }
  })

  test('names in the sidebar, whatever the window material looks like', () => {
    const materials = mode === 'dark' ? ['#1c1f26', '#202020'] : ['#f0f2fa', '#f3f3f3']
    const tints = value('sidebar-bg')!.match(/rgba\([^)]*\)/g)!
    for (const material of materials) {
      for (const tint of tints) {
        const side = over(parse(tint), parse(material))
        expect(contrast(color('muted'), side), `${tint} over ${material}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(color('heading'), over(color('active'), side))).toBeGreaterThanOrEqual(7)
      }
    }
  })
})
