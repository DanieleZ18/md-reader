import { beforeEach, describe, expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import { MAX_SLOTS } from '../src/editor/createEditor'
import { ui } from '../src/state/ui'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const scroller = () => document.querySelector<HTMLElement>('.mdr-scroll')!
const sections = (n: number) =>
  Array.from({ length: n }, (_, i) => `## H${i}\n\n${`body ${i} words `.repeat(60)}\n`).join('\n')

type App = Awaited<ReturnType<typeof mountApp>>
async function open(m: App, path: string, text: string): Promise<string> {
  m.files.put(path, text)
  const r = await m.store.open(path)
  if (!('id' in r)) throw new Error(JSON.stringify(r))
  await m.store.ready(r.id)
  await sleep(250)
  return r.id
}

beforeEach(async () => {
  await page.viewport(1000, 720)
  document.body.innerHTML = ''
  ui.set({ findOpen: false, quickOpen: false, message: '', headings: [], sidebarView: 'files' })
})

describe('switching documents', () => {
  test('an image with the same relative address comes from the folder of its own document', async () => {
    const m = await mountApp()
    const shown = () => m.editor.view().dom.querySelector('img[alt=logo]')!.getAttribute('src')
    const ids: string[] = []
    // more documents than editor slots, so that a used slot is mounted again
    for (let i = 0; i < 6; i++) {
      ids.push(await open(m, `D:\\p${i}\\readme.md`, `![logo](images/logo.png)\n\ntext ${i}\n`))
      expect(shown()).toContain(`p${i}`)
    }
    m.store.activate(ids[0])
    expect(shown()).toContain('p0')
  })

  test('the reading position survives a visit to a source-mode document', async () => {
    const m = await mountApp()
    const other = await open(m, 'D:\\t\\other.md', sections(30))
    const long = await open(m, 'D:\\t\\long.md', `---\ntitle: x\n---\n\n${sections(40)}`)
    // unused definitions cannot be lined up, so this opens as source
    const source = await open(m, 'D:\\t\\source.md', 'text [x]\n\n[x]: /u "t"\n')
    expect(m.store.get(source)!.mode).toBe('source')
    m.store.activate(long)
    await sleep(100)
    scroller().scrollTop = 3000
    await sleep(300)
    const top = scroller().scrollTop
    // where the text itself stands, not only the number; the view as a whole may move
    const edge = () => scroller().getBoundingClientRect().top
    const heading = () =>
      [...m.editor.view().dom.querySelectorAll('h2')]
        .map((h) => ({ text: h.textContent, y: Math.round(h.getBoundingClientRect().top - edge()) }))
        .find((h) => h.y > 0)
    const seen = heading()
    expect(top).toBeGreaterThan(2000)

    m.store.activate(source)
    await sleep(200)
    expect(scroller().scrollTop).toBe(0)
    m.store.activate(long)
    // already right in the first frame that shows the document again
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))
    expect(heading()).toEqual(seen)
    await sleep(200)
    expect(heading()).toEqual(seen)

    // and with another formatted document in between
    m.store.activate(other)
    await sleep(100)
    m.store.activate(source)
    await sleep(100)
    m.store.activate(long)
    await sleep(200)
    expect(heading()).toEqual(seen)
    m.store.activate(source)
    await sleep(100)
    m.store.activate(other)
    await sleep(100)
    expect(scroller().scrollTop).toBe(0)
  })
})

test('a long text whose later part the editor cannot take is shown as source', async () => {
  const m = await mountApp()
  const text = sections(40)
  // nested too deeply, and behind the part that is shown first
  const deep = `${text}\n${'>'.repeat(3000)} a\n`
  const area = () => document.querySelector<HTMLTextAreaElement>('textarea.mdr-source')?.value
  const first = await open(m, 'D:\\t\\deep.md', deep)
  expect(m.store.get(first)!.mode).toBe('source')
  await expect.poll(() => area() === deep).toBe(true)

  // the same when another program writes it into an open file
  const second = await open(m, 'D:\\t\\fine.md', text)
  expect(m.store.get(second)!.mode).toBe('rich')
  m.files.put('D:\\t\\fine.md', deep)
  m.files.fireChanged('D:\\t\\fine.md', 'modified')
  await expect.poll(() => m.store.get(second)!.mode).toBe('source')
  await expect.poll(() => area() === deep).toBe(true)
})

// as with one that is nested too deeply
test('nothing of a text that could not be read gets into those that are opened after it', async () => {
  const m = await mountApp()
  const id = await open(m, 'D:\\t\\a.md', '# a\n')
  const read = m.editor.view().state.schema.nodes.blockquote.spec.parseMarkdown
  const { runner } = read
  let depth = 0
  read.runner = (...args: Parameters<typeof runner>) => {
    if (++depth > 20) throw new Error('half-way')
    runner(...args)
  }
  // another version of it stays in the same editor
  m.files.mutate('D:\\t\\a.md', `${'>'.repeat(30)} quoted\n`)
  m.files.fireChanged('D:\\t\\a.md', 'modified')
  await expect.poll(() => m.store.get(id)!.mode).toBe('source')
  read.runner = runner
  // in every one of the editors that are kept
  for (let i = 0; i <= MAX_SLOTS; i++) {
    const next = await open(m, `D:\\t\\fine${i}.md`, `# fine ${i}\n`)
    expect(m.store.get(next)!.mode).toBe('rich')
    expect(m.editor.getMarkdown()).toBe(`# fine ${i}\n`)
  }
})

test('nothing of a text that could not be written gets into the next one', async () => {
  const text = '# first\n\n> quoted\n'
  const m = await mountApp({ markdown: text })
  const { id } = m.store.current()!
  const written = m.editor.view().state.schema.nodes.blockquote.spec.toMarkdown
  const { runner } = written
  written.runner = () => {
    throw new Error('half-way')
  }
  expect(() => m.editor.capture(id)).toThrow('half-way')
  written.runner = runner
  expect(m.editor.capture(id).markdown).toBe(text)
})

// it takes half a second for a long one
test('a text is written out once when it is opened, to compare it with the file, and not again', async () => {
  const m = await mountApp()
  const id = await open(m, 'D:\\t\\a.md', '> quoted\n')
  const written = m.editor.view().state.schema.nodes.blockquote.spec.toMarkdown
  const { runner } = written
  let count = 0
  written.runner = (...args: Parameters<typeof runner>) => {
    count++
    return runner(...args)
  }
  // another version of it stays in the same editor
  m.files.mutate('D:\\t\\a.md', '> other\n')
  m.files.fireChanged('D:\\t\\a.md', 'modified')
  await expect.poll(() => m.editor.view().dom.textContent).toContain('other')
  await expect.poll(() => m.store.get(id)!.mode).toBe('rich')
  await sleep(300)
  expect(count).toBe(1)
})

test('a click in the outline brings the heading to the top and leaves the focus alone', async () => {
  const m = await mountApp({ markdown: sections(40) })
  ui.set({ sidebarView: 'outline' })
  await sleep(200)
  const rows = () => [...document.querySelectorAll<HTMLElement>('.mdr-outline-row')]
  for (const i of [5, 30, 12]) {
    await userEvent.click(rows()[i])
    await sleep(300)
    const h = [...m.editor.view().dom.querySelectorAll('h2')][i]
    const y = h.getBoundingClientRect().top - scroller().getBoundingClientRect().top
    // just below the edge, where the text fades
    expect(Math.abs(y - 30)).toBeLessThan(3)
    expect(rows().findIndex((r) => r.classList.contains('active'))).toBe(i)
    expect(m.editor.view().hasFocus()).toBe(false)
  }
})

describe('pasting', () => {
  const paste = async (target: Element, text?: string) => {
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' }))
    if (text !== undefined) data.setData('text/plain', text)
    target.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
    await sleep(150)
  }

  test('a screenshot changes nothing and says so; text beside a picture is pasted', async () => {
    const m = await mountApp({ markdown: 'before\n\n```\ncode\n```\n' })
    const dom = m.editor.view().dom
    await userEvent.click(dom.querySelector('p')!)
    await paste(dom)
    expect(m.editor.getMarkdown()).toBe('before\n\n```\ncode\n```\n')
    expect(ui.get().message).toBe('暂不支持粘贴图片和文件')

    // in a code block the selected text must not be replaced by nothing
    ui.set({ message: '' })
    await expect.poll(() => dom.querySelector('.cm-content')).not.toBeNull()
    await userEvent.click(dom.querySelector('.cm-content')!)
    await userEvent.keyboard('{Control>}a{/Control}')
    await paste(dom.querySelector('.cm-content')!)
    expect(m.editor.getMarkdown()).toBe('before\n\n```\ncode\n```\n')
    expect(ui.get().message).not.toBe('')

    ui.set({ message: '' })
    await userEvent.click(dom.querySelector('p')!)
    await userEvent.keyboard('{Home}')
    await paste(dom, 'words')
    expect(m.editor.getMarkdown()).toBe('wordsbefore\n\n```\ncode\n```\n')
    expect(ui.get().message).toBe('')
  })
})

test('the insert menu, the selection toolbar and the link box speak Chinese', async () => {
  const m = await mountApp({ markdown: 'word\n' })
  const dom = m.editor.view().dom
  const slot = dom.closest('.mdr-editor-slot')!
  const english = (texts: string[]) => texts.filter((t) => !/[\u4e00-\u9fff]/.test(t))

  await userEvent.click(dom.querySelector('p')!)
  await userEvent.keyboard('{End}{Enter}')
  await sleep(50)
  await userEvent.keyboard('/')
  const menu = () => slot.querySelector<HTMLElement>('.milkdown-slash-menu[data-show="true"]')
  await expect.poll(menu).not.toBeNull()
  const items = () => [...menu()!.querySelectorAll('.menu-group li')].map((li) => li.textContent!.trim())
  const all = [...menu()!.querySelectorAll('.tab-group li, h6')].map((el) => el.textContent!.trim())
  expect(items().length).toBeGreaterThan(10)
  expect(english([...all, ...items()])).toEqual([])
  // the menu filters by label, so the Latin hint is what makes these work
  for (const [typed, label] of [['h1', '标题 1'], ['table', '表格'], ['code', '代码块']]) {
    await userEvent.keyboard(typed)
    await expect.poll(() => (menu() ? items().map((t) => t.replace(/ \(.*/, '')) : [])).toEqual([label])
    for (const _ of typed) await userEvent.keyboard('{Backspace}')
    await expect.poll(() => items().length).toBeGreaterThan(10)
  }

  await userEvent.click(dom.querySelector('p')!)
  await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}')
  const toolbar = () => slot.querySelector<HTMLElement>('.milkdown-toolbar[data-show="true"]')
  await expect.poll(toolbar).not.toBeNull()
  const titles = [...toolbar()!.querySelectorAll('button')].map((b) => b.title)
  expect(titles.length).toBe(5)
  expect(english(titles)).toEqual([])
  toolbar()!
    .querySelector('[data-toolbar-item="link"]')!
    .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
  await expect.poll(() => slot.querySelector('.link-edit input')).not.toBeNull()
  expect(english([slot.querySelector<HTMLInputElement>('.link-edit input')!.placeholder])).toEqual([])
})
