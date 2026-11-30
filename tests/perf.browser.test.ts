import { afterAll, beforeAll, expect, test } from 'vitest'
import { commands, page } from 'vitest/browser'
import type { EditorView } from 'prosemirror-view'
import { buildBaseline, mergeForSave } from '../src/lib/sourceMap'
import { createEditor, type EditorHandle } from '../src/editor/createEditor'

const RUN = Boolean(import.meta.env.VITE_PERF)
const VARIANT = String(import.meta.env.VITE_PERF_VARIANT ?? 'base')
const STAGED = VARIANT === 'staged'
const USE_CV = VARIANT !== 'base'
const KB = 1024
const RUNS = 5
const LIMIT_SWITCH_MS = 100
const LIMIT_KEY_P95_MS = 50

const bytes = (s: string) => new TextEncoder().encode(s).length
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]
const round = (x: number) => Math.round(x * 10) / 10
const frames = () =>
  new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
const frameCommitted = () =>
  new Promise<number>((r) =>
    requestAnimationFrame(() => {
      layout()
      r(performance.now())
    }),
  )
const layout = () => void document.body.offsetHeight

const LANGS = ['ts', 'python', 'bash', 'json', 'rust']
const CODE: Record<string, string> = {
  ts: 'export function handler(input: string): number {\n  const parts = input.split(",")\n  return parts.length\n}',
  python: 'def handler(value):\n    items = [x for x in value if x]\n    return len(items)',
  bash: 'for f in *.md; do\n  echo "processing $f"\ndone',
  json: '{\n  "name": "example",\n  "enabled": true,\n  "items": [1, 2, 3]\n}',
  rust: 'fn handler(input: &str) -> usize {\n    input.split(\',\').count()\n}',
}

function codeHeavyDoc(targetBytes: number): { md: string; codeBlocks: number } {
  let md = '# 代码块多的测速样例\n\n'
  let n = 0
  while (bytes(md) < targetBytes) {
    const lang = LANGS[n % LANGS.length]
    const code = Array.from({ length: 5 }, (_, k) => `// 片段 ${n}-${k}\n${CODE[lang]}`).join('\n')
    md += `## 第 ${n} 节 section_${n}\n\n`
    md += `这一节说明 snake_case_name_${n} 的用法，混排 English words and 中文内容，并带有 **粗体**、*斜体* 和 \`inline_code\`。配置文件放在 ~/.config/tool_${n} 下面，其他程序按原始文本读取。\n\n`
    md += `- 第一项 item_${n}\n- 第二项带 [链接](https://example.com/${n})\n- [ ] 待办事项 ${n}\n\n`
    md += '```' + lang + '\n' + code + '\n```\n\n'
    if (n % 10 === 0) md += '| 名称 | 类型 | 说明 |\n|---|---|---|\n| a | string | 第一列 |\n| b | number | 第二列 |\n\n'
    n++
  }
  return { md, codeBlocks: n }
}

function proseDoc(targetBytes: number): string {
  let md = '# 正文为主的测速样例\n\n'
  let n = 0
  while (bytes(md) < targetBytes) {
    md += `## 第 ${n} 节\n\n`
    for (let k = 0; k < 4; k++) {
      md += `这是第 ${n} 节的第 ${k} 段，内容是中英文混排的普通正文 with some English words mixed in，用来模拟较长的说明文档。段落里有 **强调**、*斜体*、\`code\` 和 [链接](https://example.com/${n}/${k})，长度接近真实文档里的一个自然段。\n\n`
    }
    n++
  }
  return md
}

function midParagraphPos(view: EditorView): number {
  const doc = view.state.doc
  let offset = 0
  let found = -1
  doc.forEach((child, pos, index) => {
    if (found !== -1) return
    if (index >= Math.floor(doc.childCount / 2) && child.type.name === 'paragraph' && child.textContent.length > 0) {
      found = pos + 1
    }
    offset = pos
  })
  if (found === -1) throw new Error(`no paragraph found (last offset ${offset})`)
  return found
}

let editor: EditorHandle
const results: Record<string, unknown> = {}

beforeAll(async () => {
  await page.viewport(1280, 800)
  const root = document.createElement('div')
  root.style.width = '900px'
  root.style.margin = '0 auto'
  document.body.appendChild(root)
  if (!USE_CV) {
    const style = document.createElement('style')
    style.textContent = '.milkdown .ProseMirror > * { content-visibility: visible !important; }'
    document.head.appendChild(style)
  }
  editor = await createEditor(root)
  results.variant = VARIANT
})

afterAll(async () => {
  await commands.writeFile(`work/perf-results-${VARIANT}.json`, JSON.stringify(results, null, 2))
  editor?.destroy()
})

interface Timing { sync: number; painted: number; ready: number }

async function timed(action: () => void, id: string): Promise<Timing> {
  const t0 = performance.now()
  action()
  const t1 = performance.now()
  const t2 = await frameCommitted()
  await editor.ready(id)
  const t3 = performance.now()
  return { sync: t1 - t0, painted: t2 - t0, ready: t3 - t0 }
}

async function waitForSlots(n: number, timeout = 15_000) {
  const t0 = Date.now()
  while (document.querySelectorAll('.mdr-editor-slot').length < n) {
    if (Date.now() - t0 > timeout) throw new Error(`waitForSlots(${n}) timed out`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

const summarize = (ts: Timing[]) => ({
  runs: ts.map((t) => ({ sync: round(t.sync), painted: round(t.painted), ready: round(t.ready) })),
  medianSync: round(median(ts.map((t) => t.sync))),
  medianPainted: round(median(ts.map((t) => t.painted))),
  medianReady: round(median(ts.map((t) => t.ready))),
})

async function measureDoc(label: string, md: string) {
  const small = '# 小文件\n\n一段文字。\n'
  editor.open('small', small)
  await frames()

  const firstOpen: Timing[] = []
  for (let i = 0; i < RUNS; i++) {
    firstOpen.push(await timed(() => editor.open(`${label}-${i}`, md, STAGED ? undefined : { staged: false }), `${label}-${i}`))
    editor.switchTo('small')
    await frames()
  }

  // spec's 100 ms first-open target measures time to the staged first
  // paint; the full non-staged open above is recorded without a gate
  const firstOpenStaged: Timing[] = []
  for (let i = 0; i < RUNS; i++) {
    firstOpenStaged.push(await timed(() => editor.open(`${label}-staged-${i}`, md), `${label}-staged-${i}`))
    editor.switchTo('small')
    await frames()
  }

    const id = `${label}-0`

  // mounted switch-back: open two docs back-to-back so both stay mounted on
  // their own slots (sw-a is newest and can't be evicted by sw-b's open)
  await waitForSlots(4)
  editor.open('sw-a', '# a\n\na\n', { staged: false })
  await frames()
  editor.open('sw-b', md, { staged: false })
  await frames()
  const swBSlot = document.querySelector('.mdr-editor-slot:not([hidden])')!
  const switchBack: Timing[] = []
  for (let i = 0; i < RUNS; i++) {
    editor.switchTo('sw-a')
    await frames()
    switchBack.push(await timed(() => editor.switchTo('sw-b'), 'sw-b'))
  }

  // hidden >5s: the slot's CodeMirror instances get torn down, so the
  // first frame back paints <pre> placeholders and CM rebuilds post-frame
  const hiddenBack: Timing[] = []
  let hiddenCms = -1
  for (let i = 0; i < RUNS; i++) {
    editor.switchTo('sw-a')
    await new Promise((r) => setTimeout(r, 6000))
    hiddenCms = swBSlot.querySelectorAll('.cm-editor').length
    hiddenBack.push(await timed(() => editor.switchTo('sw-b'), 'sw-b'))
  }
  editor.close('sw-a')
  editor.close('sw-b')

  // evicted switch-back: fill all slots with other docs, then one timed
  // switchTo forces the remount (slow) path. One run per doc.
  await waitForSlots(4)
  const evictedBack: Timing[] = []
  for (let i = 0; i < RUNS; i++) {
    const victim = `${label}-${i}`
    for (let k = 0; k < 4; k++) {
      editor.open(`evict-${i}-${k}`, `# 挤出 ${i}-${k}\n\n填充文档。\n`)
      await frames()
    }
    evictedBack.push(await timed(() => editor.switchTo(victim), victim))
    await frames()
  }
  for (let i = 0; i < RUNS; i++) for (let k = 0; k < 4; k++) editor.close(`evict-${i}-${k}`)

  editor.switchTo(id)
  await frames()
  const visiblePm = '.mdr-editor-slot:not([hidden]) .ProseMirror'
  const domNodes = document.querySelectorAll(`${visiblePm} *`).length
  const codeMirrors = document.querySelectorAll(`${visiblePm} .cm-editor`).length

  const view = editor.view()
  const start = midParagraphPos(view)
  editor.scrollToPos(start)
  await frames()
  const keySync: number[] = []
  const keyPainted: number[] = []
  for (let k = 0; k < 100; k++) {
    const t0 = performance.now()
    view.dispatch(view.state.tr.insertText('a', start + k))
    layout()
    const t1 = performance.now()
    await new Promise<void>((r) => requestAnimationFrame(() => r()))
    const t2 = performance.now()
    keySync.push(t1 - t0)
    keyPainted.push(t2 - t0)
  }

  const s0 = performance.now()
  const current = editor.getMarkdown()
  const s1 = performance.now()
  const loaded = editor.getLoadedMarkdown(id)
  const s2 = performance.now()
  const base = buildBaseline(md, loaded)
  const s3 = performance.now()
  const merged = base ? mergeForSave(base, current, '\n') : null
  const s4 = performance.now()
  const modified = editor.isModified(id)
  const s5 = performance.now()

  for (let i = 0; i < RUNS; i++) {
    editor.close(`${label}-${i}`)
    editor.close(`${label}-staged-${i}`)
  }
  editor.close('small')

  const out = {
    bytes: bytes(md),
    domNodes,
    codeMirrors,
    firstOpen: summarize(firstOpen),
    firstOpenStaged: summarize(firstOpenStaged),
    switchBack: summarize(switchBack),
    switchBackHidden: summarize(hiddenBack),
    codeMirrorsAfterHidden: hiddenCms,
    switchBackEvicted: summarize(evictedBack),
    key: {
      medianSyncLayout: round(median(keySync)),
      p95SyncLayout: round(p95(keySync)),
      maxSyncLayout: round(Math.max(...keySync)),
      medianToNextFrame: round(median(keyPainted)),
      p95ToNextFrame: round(p95(keyPainted)),
    },
    offTypingPath: {
      getMarkdown: round(s1 - s0),
      getLoadedMarkdown: round(s2 - s1),
      buildBaseline: round(s3 - s2),
      mergeForSave: round(s4 - s3),
      isModified: round(s5 - s4),
      aligned: base !== null,
      mergedContainsTyping: merged !== null && merged.includes('a'.repeat(100)),
      modified,
    },
  }
  results[label] = out
  console.log(`@@PERF@@ ${label} ${JSON.stringify(out)}`)
  return out
}

test.skipIf(!RUN)('reference: code-heavy 20KB', { timeout: 300_000 }, async () => {
  const { md, codeBlocks } = codeHeavyDoc(20 * KB)
  results['code-heavy-20k-input'] = { bytes: bytes(md), codeBlocks }
  await measureDoc('code-heavy-20k', md)
})

test.skipIf(!RUN)('speed gate: code-heavy 200KB', { timeout: 300_000 }, async () => {
  const { md, codeBlocks } = codeHeavyDoc(200 * KB)
  results['code-heavy-input'] = { bytes: bytes(md), codeBlocks }
  const r = await measureDoc('code-heavy', md)

  // memory: MAX_SLOTS slots each holding a 200KB doc
  const ids = ['mem-0', 'mem-1', 'mem-2', 'mem-3']
  for (const mid of ids) {
    editor.open(mid, md, { staged: false })
    await frames()
  }
  await waitForSlots(4)
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
  results.memory4Slots = {
    slots: document.querySelectorAll('.mdr-editor-slot').length,
    domNodes: document.querySelectorAll('.mdr-editor-slot *').length,
    usedJSHeapMB: mem ? round(mem.usedJSHeapSize / 1024 / 1024) : -1,
  }
  console.log(`@@PERF@@ memory4Slots ${JSON.stringify(results.memory4Slots)}`)
  for (const mid of ids) editor.close(mid)

  expect(r.firstOpenStaged.medianPainted).toBeLessThanOrEqual(LIMIT_SWITCH_MS)
  expect(r.switchBack.medianPainted).toBeLessThanOrEqual(LIMIT_SWITCH_MS)
  expect(r.key.p95ToNextFrame).toBeLessThanOrEqual(LIMIT_KEY_P95_MS)
})

test.skipIf(!RUN)('speed gate: prose 200KB', { timeout: 300_000 }, async () => {
  const r = await measureDoc('prose', proseDoc(200 * KB))
  expect(r.firstOpenStaged.medianPainted).toBeLessThanOrEqual(LIMIT_SWITCH_MS)
  expect(r.switchBack.medianPainted).toBeLessThanOrEqual(LIMIT_SWITCH_MS)
  expect(r.key.p95ToNextFrame).toBeLessThanOrEqual(LIMIT_KEY_P95_MS)
})
