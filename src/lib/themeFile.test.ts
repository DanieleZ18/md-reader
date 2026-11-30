import { describe, expect, test } from 'vitest'
import { checkTheme } from './themeFile'

const head = (name: string, mode = 'light') => `/* @name ${name}\n   @author T\n   @mode ${mode} */\n`

describe('checkTheme', () => {
  test('valid header parses meta', () => {
    const r = checkTheme(`${head('我的主题')}:root{}`)
    expect(r).toEqual({ ok: true, meta: { name: '我的主题', author: 'T', mode: 'light' } })
    const r2 = checkTheme(`/* @name D\n@mode dark */\n:root{}`)
    expect(r2).toEqual({ ok: true, meta: { name: 'D', author: null, mode: 'dark' } })
  })

  test('missing @name or no header comment', () => {
    expect(checkTheme('/* @author A\n@mode light */\n:root{}')).toEqual({
      ok: false,
      reason: 'no-name',
    })
    expect(checkTheme(':root{}')).toEqual({ ok: false, reason: 'no-name' })
  })

  test('bad @mode', () => {
    expect(checkTheme(`${head('T', 'blue')}:root{}`)).toEqual({ ok: false, reason: 'bad-mode' })
    expect(checkTheme('/* @name T */\n:root{}')).toEqual({ ok: false, reason: 'bad-mode' })
  })

  test('@import rejected', () => {
    expect(checkTheme(`${head('T')}@import "x.css";\n:root{}`)).toEqual({
      ok: false,
      reason: 'import',
    })
    expect(checkTheme(`${head('T')}@IMPORT url(x.css);`)).toEqual({ ok: false, reason: 'import' })
  })

  test('remote urls rejected', () => {
    expect(checkTheme(`${head('T')}a{background:url(https://example.com/x.png)}`)).toEqual({
      ok: false,
      reason: 'remote-url',
    })
    expect(checkTheme(`${head('T')}a{background:url("http://example.com/x.png")}`)).toEqual({
      ok: false,
      reason: 'remote-url',
    })
    expect(checkTheme(`${head('T')}a{background:url(//example.com/x.png)}`)).toEqual({
      ok: false,
      reason: 'remote-url',
    })
    expect(checkTheme(`${head('T')}a{background:URL(  'HTTPS://example.com/x.png' )}`)).toEqual({
      ok: false,
      reason: 'remote-url',
    })
    expect(checkTheme(`${head('T')}a{background:image-set("https://example.com/x.png" 1x)}`)).toEqual(
      { ok: false, reason: 'remote-url' },
    )
  })

  test('local and data urls pass', () => {
    const css = `${head('T')}a{background:url(./bg.png)}b{background:url(data:image/png;base64,AA==)}c{background:url(#frag)}`
    expect(checkTheme(css).ok).toBe(true)
  })
})
