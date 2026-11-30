import { describe, expect, test } from 'vitest'
import { commands, page, userEvent } from 'vitest/browser'
import { mountApp } from './mountApp'
import showcaseMd from './fixtures/showcase.md?raw'
import frontmatterMd from './fixtures/frontmatter.md?raw'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeout = 15_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(50)
  }
}

describe.skipIf(!import.meta.env.VITE_SHOTS)('screenshots', () => {
  test('app screenshots', async () => {
    // soft multi-color gradient standing in for Mica
    const setBackdrop = (mode: 'light' | 'dark') => {
      document.documentElement.style.background =
        mode === 'light'
          ? 'linear-gradient(135deg, #a9c9ff 0%, #d7b8e6 38%, #f2c9c2 68%, #bfe3d0 100%)'
          : 'linear-gradient(135deg, #1c2a44 0%, #38223a 45%, #452f2b 70%, #1e3330 100%)'
    }
    setBackdrop('light')

    await page.viewport(1200, 800)
    const { editor, store, files, workspace } = await mountApp({
      markdown: showcaseMd,
      name: 'showcase.md',
    })

    await waitFor(() =>
      (document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')?.textContent ?? '').includes('设计笔记'),
    )
    const { ui } = await import('../src/state/ui')
    const { applyTheme } = await import('../src/state/themes')
    const { confirmDialog } = await import('../src/ui/Dialog')
    await document.fonts.ready
    await sleep(400)

    await page.screenshot({ path: '../work/shots/light-doc.png' })

    // lists region: bullets, nested ring bullets, tasks, and ordered list together
    const scrollerEarly = document.querySelector('.mdr-scroll') as HTMLElement
    const ol = document.querySelector('.mdr-editor-slot:not([hidden]) .milkdown .ProseMirror > ol') as HTMLElement
    scrollerEarly.scrollTop = Math.max(0, ol.offsetTop - 320)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-lists.png' })
    scrollerEarly.scrollTop = 0
    await sleep(100)

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-doc.png' })

    applyTheme('light')
    setBackdrop('light')
    ui.set({ sidebarView: 'outline' })
    scrollerEarly.scrollTop = 260
    await sleep(250)
    await page.screenshot({ path: '../work/shots/light-outline.png' })
    scrollerEarly.scrollTop = 0

    // empty state: close all docs
    for (const d of [...store.snapshot().docs]) store.close(d.id)
    ui.set({ sidebarView: 'files', headings: [] })
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-empty.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(150)
    await page.screenshot({ path: '../work/shots/dark-empty.png' })

    // reopen the showcase doc
    applyTheme('light')
    setBackdrop('light')
    const reopened = await store.open('D:\\test\\showcase.md')
    if ('id' in reopened) await store.ready(reopened.id)
    await waitFor(() =>
      (document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')?.textContent ?? '').includes('设计笔记'),
    )
    await sleep(150)
    const scroller = document.querySelector('.mdr-scroll') as HTMLElement
    // content-visibility:auto leaves off-screen subtrees without layout boxes;
    // reveal everything so the table can be scrolled to (appearance unchanged)
    const reveal = document.createElement('style')
    reveal.textContent = '.milkdown .ProseMirror > * { content-visibility: visible !important }'
    document.head.appendChild(reveal)
    void scroller.offsetHeight
    const tableBlock = document.querySelector('.mdr-editor-slot:not([hidden]) .milkdown .milkdown-table-block') as HTMLElement
    scroller.scrollTop = Math.max(0, tableBlock.offsetTop - 60)
    await sleep(150)
    const pm = document.querySelector('.mdr-editor-slot:not([hidden]) .milkdown .ProseMirror') as HTMLElement
    const colLeft =
      pm.getBoundingClientRect().left + parseFloat(getComputedStyle(pm).paddingLeft)
    const textX = (el: Element | null | undefined) =>
      el ? Math.round(el.getBoundingClientRect().left - colLeft) : null
    const topItem = document.querySelector(
      '.milkdown .ProseMirror > ul > .milkdown-list-item-block .children',
    )
    const nestedItem = document.querySelector(
      '.milkdown .ProseMirror > ul > .milkdown-list-item-block .children ul .children',
    )
    const bulletSvg = document.querySelector(
      '.milkdown .ProseMirror .label-wrapper .label.bullet svg',
    )
    const rows = [...document.querySelectorAll('.mdr-editor-slot:not([hidden]) .milkdown-table-block tr')]
    await commands.writeFile(
      'work/metrics.json',
      JSON.stringify({
        topItemTextOffset: textX(topItem),
        nestedItemTextOffset: textX(nestedItem),
        bulletDotPx: bulletSvg ? +((bulletSvg.getBoundingClientRect().width * 0.25).toFixed(1)) : null,
        rowHeights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
        firstCellLeftPad: textX(document.querySelector('.mdr-editor-slot:not([hidden]) .milkdown-table-block td')),
      }),
    )
    await page.screenshot({ path: '../work/shots/light-scrolled.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(150)
    await page.screenshot({ path: '../work/shots/dark-scrolled.png' })

    // hover states: still scrolled to the middle (table region)
    applyTheme('light')
    setBackdrop('light')
    const sidebar = document.querySelector('.mdr-sidebar') as HTMLElement
    const pane = document.querySelector('.mdr-pane') as HTMLElement
    const strip = document.querySelector('.mdr-strip') as HTMLElement
    await userEvent.hover(sidebar)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-scroll-idle.png' })
    await userEvent.hover(pane)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-scroll-hover.png' })

    const closeBtn = document.querySelector('.mdr-cap.close') as HTMLElement
    await userEvent.hover(closeBtn)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-close-hover.png', element: strip })

    // inactive-window state: blur dims the strip glyphs
    await userEvent.unhover(closeBtn)
    window.dispatchEvent(new Event('blur'))
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-inactive-caption.png', element: strip })
    window.dispatchEvent(new Event('focus'))
    await sleep(100)

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(150)
    await page.screenshot({ path: '../work/shots/dark-close-hover.png', element: strip })

    applyTheme('light')
    setBackdrop('light')
    const toggle = document.querySelector('.mdr-sidebar-toggle') as HTMLElement
    await userEvent.hover(toggle)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-toggle-hover.png', element: sidebar })
    await userEvent.unhover(toggle)

    ui.set({ sidebarCollapsed: true })
    scroller.scrollTop = 0
    await sleep(300)
    await page.screenshot({ path: '../work/shots/light-collapsed.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(150)
    await page.screenshot({ path: '../work/shots/dark-collapsed.png' })

    applyTheme('light')
    setBackdrop('light')
    ui.set({ sidebarCollapsed: false })
    await sleep(200)

    // frontmatter block above the editor
    files.put('D:\\test\\frontmatter.md', frontmatterMd)
    const fmDoc = await store.open('D:\\test\\frontmatter.md')
    if ('id' in fmDoc) await store.ready(fmDoc.id)
    await waitFor(() => document.querySelector('.mdr-frontmatter') !== null)
    await sleep(200)
    await page.screenshot({ path: '../work/shots/light-frontmatter.png' })

    // dirty markers: dot in the title strip and in the opened list
    const view = editor.view()
    view.dispatch(view.state.tr.insertText('x', 1))
    await waitFor(() => store.current()?.dirty === true)
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-dirty.png' })

    // window-close prompt (rendered directly)
    const dlg = confirmDialog({
      title: '有 2 个文件还没保存',
      text: '关闭前要保存吗？',
      primary: '保存全部',
      secondary: '不保存',
    })
    await sleep(250)
    await page.screenshot({ path: '../work/shots/light-dialog.png' })
    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-dialog.png' })
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await dlg
    applyTheme('light')
    setBackdrop('light')
    await sleep(150)

    // source-mode document: editor hidden, plain textarea shown
    files.put('D:\\test\\unalignable.md', 'text [x]\n\n[x]: /url "title"\n\npara\n')
    const srcDoc = await store.open('D:\\test\\unalignable.md')
    if ('id' in srcDoc) await store.ready(srcDoc.id)
    await waitFor(() => store.current()?.mode !== 'pending')
    await sleep(200)
    if (store.current()?.mode === 'source') {
      await page.screenshot({ path: '../work/shots/light-source.png' })
    }

    // external-modification banner
    if ('id' in srcDoc) {
      files.mutate('D:\\test\\unalignable.md', 'changed elsewhere\n')
      files.emit('D:\\test\\unalignable.md', 'modified')
      await sleep(250)
      await page.screenshot({ path: '../work/shots/light-banner-external.png' })
    }

    // drop-target ring
    const shell = document.querySelector('.mdr-shell') as HTMLElement
    shell.classList.add('mdr-dropping')
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-dropping.png' })
    shell.classList.remove('mdr-dropping')

    // ---- workspace: file tree + quick open ----
    const { toggleQuickOpen } = await import('../src/state/ui')
    files.put('D:\\test\\tree\\alpha.md', '# alpha\n')
    files.put('D:\\test\\tree\\notes\\beta.md', '# beta\n')
    files.put('D:\\test\\tree\\notes\\deep\\gamma.md', '# gamma\n')
    if ('id' in srcDoc) store.close(srcDoc.id)

    // single-root: hint row plus a current file
    await workspace.openFolder('D:\\test\\tree', { single: true })
    const alphaDoc = await store.open('D:\\test\\tree\\alpha.md')
    if ('id' in alphaDoc) await store.ready(alphaDoc.id)
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-tree-note')].some((n) =>
        (n.textContent ?? '').includes('只显示这一层'),
      ),
    )
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-tree-single.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-tree-single.png' })

    // full root: expanded subdirectory plus current-file highlight
    applyTheme('light')
    setBackdrop('light')
    await sleep(150)
    await workspace.openFolder('D:\\test\\tree')
    workspace.toggle('D:\\test\\tree\\notes')
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-list .mdr-row .name')].some(
        (n) => n.textContent === 'beta.md',
      ),
    )
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-tree.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-tree.png' })

    // quick open overlay with query results
    toggleQuickOpen()
    await waitFor(() => document.querySelector('.mdr-quickopen-input') !== null)
    const qInput = document.querySelector('.mdr-quickopen-input') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(qInput, 'ga')
    qInput.dispatchEvent(new Event('input', { bubbles: true }))
    await waitFor(() =>
      [...document.querySelectorAll('.mdr-quickrow-name')].some(
        (n) => n.textContent === 'gamma.md',
      ),
    )
    await sleep(150)
    await page.screenshot({ path: '../work/shots/dark-quickopen.png' })

    applyTheme('light')
    setBackdrop('light')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/light-quickopen.png' })
    toggleQuickOpen()
    await sleep(150)

    // ---- themes: paper doc page + settings panel ----
    const { setSettings } = await import('../src/state/themes')
    const { toggleSettings } = await import('../src/state/ui')

    setSettings({ lightTheme: 'builtin:paper' })
    await sleep(200)
    await page.screenshot({ path: '../work/shots/paper-doc.png' })

    toggleSettings()
    await waitFor(() => document.querySelector('.mdr-settings') !== null)
    await sleep(200)
    await page.screenshot({ path: '../work/shots/light-settings.png' })

    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-settings.png' })

    // font size override set: slider value + 重置 button
    setSettings({ fontSize: 18 })
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-settings-override.png' })
    setSettings({ fontSize: null })

    toggleSettings()
    applyTheme('light')
    setBackdrop('light')
    setSettings({ lightTheme: 'builtin:apple-light' })
    await sleep(150)

    // ---- find bar over a document ----
    const { toggleFind } = await import('../src/state/ui')
    const { classifyImage, remoteImagePlaceholder } = await import('../src/lib/mediaUrl')
    files.put(
      'D:\\test\\finddoc.md',
      '查找示例\n\napple、APPLE、apples。\n\n代码块里也有 apple：\n\n```\nconst apple = 1\n```\n',
    )
    await store.open('D:\\test\\finddoc.md')
    const findId = store.snapshot().currentId
    if (findId !== null) await store.ready(findId)
    toggleFind()
    await waitFor(() => document.querySelector('.mdr-find-input') !== null)
    const fInput = document.querySelector('.mdr-find-input') as HTMLInputElement
    setter.call(fInput, 'apple')
    fInput.dispatchEvent(new Event('input', { bubbles: true }))
    await waitFor(() =>
      (document.querySelector('.mdr-find-count')?.textContent ?? '').endsWith('/5'),
    )
    await sleep(150)
    await page.screenshot({ path: '../work/shots/light-find.png' })
    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-find.png' })
    toggleFind()
    applyTheme('light')
    setBackdrop('light')
    await sleep(150)

    // ---- local image (asset url) + remote image placeholder ----
    editor.setResolver((docId, url) => {
      const t = classifyImage(docId !== null ? store.get(docId)?.path : null, url)
      if (t.kind === 'remote') return remoteImagePlaceholder(url)
      if (t.kind === 'local') return `asset://localhost/${t.path}`
      return url
    })
    files.put(
      'D:\\test\\imgdoc.md',
      '# 图片\n\n本地图片走 asset 协议：\n\n![本地图片](photo.png)\n\n网络图片不加载，显示占位图：\n\n![网络图片](https://example.com/screenshot.png)\n',
    )
    await store.open('D:\\test\\imgdoc.md')
    const imgId = store.snapshot().currentId
    if (imgId !== null) await store.ready(imgId)
    await waitFor(
      () =>
        [...document.querySelectorAll('.mdr-editor-slot:not([hidden]) img')].some(
          (i) => (i as HTMLImageElement).src.startsWith('data:image/svg'),
        ),
    )
    await sleep(200)
    await page.screenshot({ path: '../work/shots/light-images.png' })
    applyTheme('dark')
    setBackdrop('dark')
    await sleep(200)
    await page.screenshot({ path: '../work/shots/dark-images.png' })
    applyTheme('light')
    setBackdrop('light')

    expect(true).toBe(true)
  }, 60_000)
})
