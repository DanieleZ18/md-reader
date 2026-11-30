import { describe, expect, test } from 'vitest'
import { page } from 'vitest/browser'
import { mountApp } from './mountApp'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 10_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

const key = (el: Element, init: KeyboardEventInit) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))

const rowTexts = () =>
  [...document.querySelectorAll('.mdr-list .mdr-row .name')].map((n) => n.textContent)

// The page itself must never scroll: the title strip sits at the top of the
// shell and overflow is hidden. Any nonzero document scroll means something
// moved the whole page (a stray scrollIntoView, an ancestor scroll...).
function expectPageUnscrolled() {
  const se = document.scrollingElement
  expect(se?.scrollTop ?? 0).toBe(0)
  expect(se?.scrollLeft ?? 0).toBe(0)
  const strip = document.querySelector('.mdr-strip')?.getBoundingClientRect()
  expect(strip).toBeTruthy()
  expect(strip!.top).toBeGreaterThanOrEqual(0)
  expect(strip!.top).toBeLessThan(window.innerHeight)
}

const setInput = (input: HTMLInputElement, v: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, v)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('workspace file tree and quick open', () => {
  test('expand dir, open file marks current, quick open filters and opens', async () => {
    await page.viewport(1200, 800)
    const { store, files, workspace } = await mountApp()
    files.put('D:\\ws\\notes.md', '# notes\n')
    files.put('D:\\ws\\sub\\deep.md', '# deep\n')
    files.put('D:\\ws\\sub\\inner\\more.md', '# more\n')
    files.put('D:\\ws\\skip.txt', 'not md\n')

    const { ui, toggleQuickOpen } = await import('../src/state/ui')
    ui.set({ sidebarView: 'files', sidebarCollapsed: false })

    await workspace.openFolder('D:\\ws')
    await waitFor(() => rowTexts().includes('notes.md'))
    await waitFor(() => rowTexts().includes('sub'))

    // 点目录展开
    const subRow = [...document.querySelectorAll('.mdr-list .mdr-row')].find(
      (r) => r.querySelector('.name')?.textContent === 'sub',
    ) as HTMLElement
    subRow.click()
    await waitFor(() => rowTexts().includes('deep.md'))
    expect(rowTexts()).toContain('inner')

    // 点文件打开，该行变 current
    const fileRow = [...document.querySelectorAll('.mdr-list .mdr-row')].find(
      (r) => r.querySelector('.name')?.textContent === 'deep.md',
    ) as HTMLElement
    fileRow.click()
    await waitFor(() => store.current()?.path === 'D:\\ws\\sub\\deep.md')
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-list .mdr-row.current')].some(
        (r) => r.querySelector('.name')?.textContent === 'deep.md',
      ),
    )
    expectPageUnscrolled()

    // Ctrl+P 打开浮层
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    const input = document.querySelector('.mdr-quickopen-input') as HTMLInputElement

    // 输入过滤
    setInput(input, 'mo')
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-quickrow-name')].some(
        (n) => n.textContent === 'more.md',
      ),
    )
    const names = () =>
      [...document.querySelectorAll('.mdr-quickrow-name')].map((n) => n.textContent)
    expect(names()).toEqual(['more.md'])

    // 下键 + 回车打开所选文件
    key(input, { key: 'ArrowDown' })
    await sleep(50)
    key(input, { key: 'Enter' })
    await waitFor(() => store.current()?.path === 'D:\\ws\\sub\\inner\\more.md')
    await waitFor(() => document.querySelector('.mdr-quickopen') === null)
    expectPageUnscrolled()

    // Esc 关闭
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    key(document.querySelector('.mdr-quickopen-input')!, { key: 'Escape' })
    await waitFor(() => document.querySelector('.mdr-quickopen') === null)

    // 组字中回车不打开
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    const input2 = document.querySelector('.mdr-quickopen-input') as HTMLInputElement
    const before = store.current()?.path
    key(input2, { key: 'Enter', isComposing: true })
    await sleep(150)
    expect(store.current()?.path).toBe(before)
    expect(document.querySelector('.mdr-quickopen')).not.toBeNull()
  })
})
