import { afterEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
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

afterEach(() => {
  // the next app must be the only one on the page
  document.querySelectorAll('#root').forEach((r) => r.remove())
})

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
    toggleQuickOpen()
  })

  test('open files of one name show their folder, and every row its path', async () => {
    await page.viewport(1200, 800)
    const { store, files } = await mountApp()
    const { ui } = await import('../src/state/ui')
    ui.set({ sidebarView: 'files', sidebarCollapsed: false })
    const paths = ['D:\\k\\one\\SKILL.md', 'D:\\k\\two\\SKILL.md', 'D:\\k\\two\\README.md']
    for (const p of paths) {
      files.put(p, 'x\n')
      await store.open(p)
    }
    const rows = () => [...document.querySelectorAll<HTMLElement>('.mdr-row:has(.mdr-row-close)')]
    await waitFor(() => rows().length === 3)
    expect(rows().map((r) => r.title)).toEqual(paths)
    expect(rows().map((r) => r.querySelector('.name')!.textContent)).toEqual(['SKILL.md', 'SKILL.md', 'README.md'])
    expect(rows().map((r) => r.querySelector('.mdr-row-dir')?.textContent)).toEqual(['one', 'two', undefined])
    // with only one of them left its name is enough
    store.close(store.snapshot().docs[0].id)
    await waitFor(() => document.querySelector('.mdr-row-dir') === null)
  })

  test('quick open finds one of many files of the same name by its folder', async () => {
    await page.viewport(1200, 800)
    const { files, workspace } = await mountApp()
    for (let i = 0; i < 80; i++) files.put(`D:\\skills\\skill-${i}\\SKILL.md`, 'x\n')
    await workspace.openFolder('D:\\skills')
    await waitFor(() => workspace.snapshot().scanned.length === 80)
    const { toggleQuickOpen } = await import('../src/state/ui')
    const rows = () => [...document.querySelectorAll('.mdr-quickrow')]
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    await userEvent.keyboard('skill-70')
    await waitFor(() => rows().length === 1)
    expect(rows()[0].textContent).toBe('SKILL.mdskill-70')
    expect([...rows()[0].querySelectorAll('b')].map((b) => b.textContent).join('')).toBe('skill-70')
    await userEvent.keyboard('/sk')
    await waitFor(() => rows()[0].querySelector('.mdr-quickrow-name b') !== null)
    expect(rows()).toHaveLength(1)
    toggleQuickOpen()
  })

  test('a resting pointer does not pull the selection back, a moving one selects', async () => {
    await page.viewport(1200, 800)
    const { files, workspace } = await mountApp()
    for (let i = 10; i < 50; i++) files.put(`D:\\many\\note${i}.md`, 'x\n')
    const { toggleQuickOpen } = await import('../src/state/ui')
    await workspace.openFolder('D:\\many')
    await waitFor(() => workspace.snapshot().scanned.length === 40)
    const rows = () => [...document.querySelectorAll('.mdr-quickrow')]
    const sel = () => rows().findIndex((r) => r.classList.contains('sel'))
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    await userEvent.keyboard('note')
    await waitFor(() => rows().length === 40)
    await userEvent.hover(rows()[4])
    await userEvent.hover(rows()[5])
    await waitFor(() => sel() === 5)
    for (let i = 6; i <= 18; i++) {
      await userEvent.keyboard('{ArrowDown}')
      // long enough for the browser to report the row that slid under the pointer
      await sleep(120)
      expect(sel()).toBe(i)
    }
    toggleQuickOpen()
  })
})
