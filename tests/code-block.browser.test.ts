import { expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { applyTheme } from '../src/state/themes'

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
