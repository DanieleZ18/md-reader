import { beforeEach, expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { applyTheme } from '../src/state/themes'

// each test mounts an app of its own; one below another would be off screen
beforeEach(async () => {
  await page.viewport(1000, 720)
  document.body.innerHTML = ''
})

test('long code lines wrap without changing the text or covering the controls', async () => {
  await page.viewport(1000, 720)
  const text = '这段文字随窗口换行，但文件仍然只有一行。' + 'identifier'.repeat(16)
  const { editor, store } = await mountApp({ markdown: 'before\n\n```\n' + text + '\n```\n\nafter\n' })
  const block = editor.view().dom.querySelector<HTMLElement>('.milkdown-code-block')!
  await expect.poll(() => !!block.querySelector('.cm-line')).toBe(true)
  const line = block.querySelector<HTMLElement>('.cm-line')!
  const scroller = block.querySelector<HTMLElement>('.cm-scroller')!
  const tools = block.querySelector<HTMLElement>('.tools')!
  const language = tools.querySelector<HTMLButtonElement>('.language-button')!
  const copy = tools.querySelector<HTMLButtonElement>('.copy-button')!

  for (const width of [1000, 640]) {
    applyTheme(width === 1000 ? 'dark' : 'light')
    await page.viewport(width, 720)
    await document.fonts.ready
    await expect.poll(() => scroller.scrollWidth - scroller.clientWidth).toBeLessThanOrEqual(1)
    expect(line.offsetHeight).toBeGreaterThan(parseFloat(getComputedStyle(line).lineHeight) * 1.5)
    expect(tools.getBoundingClientRect().bottom).toBeLessThanOrEqual(line.getBoundingClientRect().top)
    const { x, y, width: w, height: h } = copy.getBoundingClientRect()
    expect(copy.contains(document.elementFromPoint(x + w / 2, y + h / 2))).toBe(true)
    expect(editor.view().state.doc.child(1).textContent).toBe(text)
    expect(store.current()?.dirty).toBe(false)
  }
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  try {
    await userEvent.click(copy)
    await expect.poll(() => copy.dataset.copied).toBe('已复制')
    expect(write).toHaveBeenCalledWith(text)
    expect(store.current()?.dirty).toBe(false)
  } finally {
    write.mockRestore()
  }
  const content = block.querySelector<HTMLElement>('.cm-content')!
  content.focus()
  await userEvent.keyboard('{Control>}{Home}{/Control}{ArrowDown}')
  expect(document.activeElement).toBe(content)
  expect(editor.view().state.selection.$head.parentOffset).toBeGreaterThan(0)
  expect(editor.view().state.selection.$head.parentOffset).toBeLessThan(text.length)
  await userEvent.keyboard('{Control>}{End}{/Control}{ArrowUp}')
  expect(document.activeElement).toBe(content)
  expect(editor.view().state.selection.$head.parentOffset).toBeLessThan(text.length)
  expect(editor.view().state.selection.$head.parentOffset).toBeGreaterThan(0)
  await userEvent.keyboard('{Control>}{End}{/Control}{ArrowDown}')
  expect(editor.view().state.selection.$head.parent.textContent).toBe('after')
  expect(store.current()?.dirty).toBe(false)
  await userEvent.click(language)
  await expect.poll(() => {
    const item = block.querySelector<HTMLElement>('.language-list-item')
    if (!item) return false
    const { x, y } = item.getBoundingClientRect()
    return item.contains(document.elementFromPoint(x + 16, y + 10))
  }).toBe(true)
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type App = Awaited<ReturnType<typeof mountApp>>
async function open(m: App, path: string, text: string) {
  m.files.put(path, text)
  const r = await m.store.open(path)
  if (!('id' in r)) throw new Error(JSON.stringify(r))
  await m.store.ready(r.id)
}
async function clickCode(m: App) {
  const find = () => m.editor.view().dom.querySelector<HTMLElement>('.cm-content')
  await expect.poll(find).not.toBeNull()
  await userEvent.click(find()!)
}

test('a code block that was on screen while the file loaded takes typing', async () => {
  const m = await mountApp()
  // once small, once large enough to load in two stages
  for (const rest of ['z\n', 'filler text here\n\n'.repeat(1500)]) {
    const path = `D:\\t\\${rest.length}.md`
    m.files.put(path, `a\n\n\`\`\`js\ncode\n\`\`\`\n\n${rest}`)
    const r = await m.store.open(path)
    if (!('id' in r)) throw new Error(JSON.stringify(r))
    // the block exists before the document may be edited
    await expect.poll(() => m.editor.view().dom.querySelector('.cm-content')).not.toBeNull()
    await m.store.ready(r.id)
    await clickCode(m)
    await userEvent.keyboard('{End}XY')
    expect(m.editor.getMarkdown().slice(0, 30)).toContain('codeXY\n')

    m.editor.setReadonly(true)
    await userEvent.keyboard('Z')
    expect(m.editor.getMarkdown().slice(0, 30)).toContain('codeXY\n')
    expect(m.editor.view().dom.querySelector('.cm-line')!.textContent).toBe('codeXY')
    m.editor.setReadonly(false)
  }
})

test('undo in a code block never brings back the code of another document or version', async () => {
  const m = await mountApp()
  const text = (code: string) => `intro\n\n\`\`\`js\n${code}\n\`\`\`\n\nend\n`
  // more documents than editor slots: the last ones get a block that is in use
  for (let i = 0; i < 6; i++) {
    await open(m, `D:\\t\\n${i}.md`, text(`BODY_${i}`))
    await expect.poll(() => m.editor.view().dom.querySelector('.cm-content')).not.toBeNull()
    await sleep(200)
  }
  await clickCode(m)
  await userEvent.keyboard('{Control>}z{/Control}')
  await sleep(100)
  expect(m.editor.getMarkdown()).toBe(text('BODY_5'))

  // the same with another program's change to the file
  m.files.mutate('D:\\t\\n5.md', text('CHANGED'))
  m.files.fireChanged('D:\\t\\n5.md', 'modified')
  await expect.poll(() => m.editor.getMarkdown()).toBe(text('CHANGED'))
  await expect.poll(() => m.store.current()!.mode).toBe('rich')
  await clickCode(m)
  await userEvent.keyboard('{Control>}z{/Control}')
  await sleep(100)
  expect(m.editor.getMarkdown()).toBe(text('CHANGED'))
  expect(m.store.current()!.dirty).toBe(false)
})

test('repeated undo and redo in a code block follow the document history only', async () => {
  const m = await mountApp({ markdown: 'a\n\n```\ncode\n```\n\nz\n' })
  const code = () => m.editor.view().state.doc.child(1).textContent
  await clickCode(m)
  await userEvent.keyboard('{End}XY')
  expect(code()).toBe('codeXY')
  // slower than CodeMirror's grouping of steps
  for (let i = 0; i < 4; i++) {
    await userEvent.keyboard('{Control>}z{/Control}')
    await sleep(700)
    expect(code()).toBe('code')
  }
  await userEvent.keyboard('{Control>}y{/Control}')
  expect(code()).toBe('codeXY')
  // Undo of the context menu arrives as an input event
  const content = m.editor.view().dom.querySelector('.cm-content')!
  const input = (inputType: string) =>
    content.dispatchEvent(new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }))
  input('historyUndo')
  expect(code()).toBe('code')
  input('historyRedo')
  expect(code()).toBe('codeXY')
})

test("no key opens CodeMirror's own English panels in a code block", async () => {
  const m = await mountApp({ markdown: '```\ncode\n```\n' })
  await clickCode(m)
  for (const keys of [
    '{F3}',
    '{Shift>}{F3}{/Shift}',
    '{Control>}g{/Control}',
    '{Control>}{Alt>}g{/Alt}{/Control}',
    '{Control>}{Shift>}m{/Shift}{/Control}',
  ]) {
    await userEvent.keyboard(keys)
    expect(m.editor.view().dom.querySelector('.cm-panels'), keys).toBeNull()
  }
})

test('no key changes a code block while its document is locked', async () => {
  const { editor } = await mountApp({ markdown: 'before\n\n```js\nx\n```\n\nafter\n' })
  const content = () => editor.view().dom.querySelector<HTMLElement>('.cm-content')!
  await expect.poll(() => !!content()).toBe(true)
  content().focus()
  await userEvent.keyboard('{End}Y')
  await userEvent.keyboard('{Control>}z{/Control}')
  await userEvent.keyboard('Z')
  const locked = editor.view().state.doc
  expect(locked.child(1).textContent).toBe('xZ')
  // as while another version of the file is being read
  editor.setReadonly(true)
  content().focus()
  for (const key of ['{Control>}z{/Control}', '{Control>}y{/Control}', '{Control>}{Enter}{/Control}', '{Home}{Backspace}', 'Q']) {
    await userEvent.keyboard(key)
    expect(editor.view().state.doc.eq(locked), key).toBe(true)
  }
  editor.setReadonly(false)
  content().focus()
  await userEvent.keyboard('{Control>}z{/Control}')
  expect(editor.view().state.doc.child(1).textContent).toBe('x')
})
