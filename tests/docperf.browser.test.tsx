import { afterAll, expect, test } from 'vitest'
import { commands, page } from 'vitest/browser'
import { mountApp } from './mountApp'
import { splitBlocks } from '../src/lib/sourceMap'
import showcaseMd from './fixtures/showcase.md?raw'

const RUN = Boolean(import.meta.env.VITE_PERF)
const RUNS = 5
const KB = 1024
const bytes = (s: string) => new TextEncoder().encode(s).length
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]
const round = (x: number) => Math.round(x * 10) / 10
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const layout = () => void document.body.offsetHeight
const frameCommitted = () =>
  new Promise<number>((r) =>
    requestAnimationFrame(() => {
      layout()
      r(performance.now())
    }),
  )

const LANGS = ['ts', 'python', 'bash', 'json', 'rust']
const CODE: Record<string, string> = {
  ts: 'export function handler(input: string): number {\n  const parts = input.split(",")\n  return parts.length\n}',
  python: 'def handler(value):\n    items = [x for x in value if x]\n    return len(items)',
  bash: 'for f in *.md; do\n  echo "processing $f"\ndone',
  json: '{\n  "name": "example",\n  "enabled": true,\n  "items": [1, 2, 3]\n}',
  rust: 'fn handler(input: &str) -> usize {\n    input.split(\',\').count()\n}',
}

function codeHeavyDoc(targetBytes: number): string {
  let md = '# 代码块多的测速样例\n\n'
  for (let n = 0; bytes(md) < targetBytes; n++) {
    const lang = LANGS[n % LANGS.length]
    const code = Array.from({ length: 5 }, (_, k) => `// 片段 ${n}-${k}\n${CODE[lang]}`).join('\n')
    md += `## 第 ${n} 节 section_${n}\n\n`
    md += `这一节说明 snake_case_name_${n} 的用法，混排 English words and 中文内容，并带有 **粗体**、*斜体* 和 \`inline_code\`。配置文件放在 ~/.config/tool_${n} 下面，其他程序按原始文本读取。\n\n`
    md += `- 第一项 item_${n}\n- 第二项带 [链接](https://example.com/${n})\n- [ ] 待办事项 ${n}\n\n`
    md += '```' + lang + '\n' + code + '\n```\n\n'
    if (n % 10 === 0) md += '| 名称 | 类型 | 说明 |\n|---|---|---|\n| a | string | 第一列 |\n| b | number | 第二列 |\n\n'
  }
  return md
}

function proseDoc(targetBytes: number): string {
  let md = '# 正文为主的测速样例\n\n'
  for (let n = 0; bytes(md) < targetBytes; n++) {
    md += `## 第 ${n} 节\n\n`
    for (let k = 0; k < 4; k++) {
      md += `这是第 ${n} 节的第 ${k} 段，内容是中英文混排的普通正文 with some English words mixed in，用来模拟较长的说明文档。段落里有 **强调**、*斜体*、\`code\` 和 [链接](https://example.com/${n}/${k})，长度接近真实文档里的一个自然段。\n\n`
    }
  }
  return md
}

function watchLongTasks() {
  const tasks: { start: number; duration: number }[] = []
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) tasks.push({ start: e.startTime, duration: e.duration })
  })
  obs.observe({ type: 'longtask', buffered: false })
  return () => {
    obs.disconnect()
    return {
      count: tasks.length,
      max: round(tasks.length ? Math.max(...tasks.map((t) => t.duration)) : 0),
      blocking: round(tasks.reduce((s, t) => s + Math.max(0, t.duration - 50), 0)),
    }
  }
}

function midParagraphPos(view: ReturnType<Awaited<ReturnType<typeof mountApp>>['editor']['view']>): number {
  const doc = view.state.doc
  let found = -1
  doc.forEach((child, pos, index) => {
    if (found !== -1) return
    if (index >= Math.floor(doc.childCount / 2) && child.type.name === 'paragraph' && child.textContent.length > 0) found = pos + 1
  })
  if (found === -1) throw new Error('no paragraph found')
  return found
}

const results: Record<string, unknown> = {}

afterAll(async () => {
  await commands.writeFile('work/docperf.json', JSON.stringify(results, null, 2))
})

test.skipIf(!RUN)('document store: open, type, save', { timeout: 600_000 }, async () => {
  await page.viewport(1000, 700)
  const { editor, store, files } = await mountApp()
  const samples: [string, string][] = [
    ['showcase', showcaseMd],
    ['prose-200k', proseDoc(200 * KB)],
    ['code-heavy-200k', codeHeavyDoc(200 * KB)],
  ]

  for (const [label, md] of samples) {
    const open = []
    let lastId = ''
    let lastPath = ''
    for (let i = 0; i < RUNS; i++) {
      const path = `D:\\perf\\${label}-${i}.md`
      files.put(path, md)
      await sleep(200)
      const stop = watchLongTasks()
      const t0 = performance.now()
      const r = await store.open(path)
      if (!('id' in r)) throw new Error(`open failed: ${JSON.stringify(r)}`)
      const t1 = await frameCommitted()
      await store.ready(r.id)
      const t2 = performance.now()
      await sleep(300)
      const lt = stop()
      open.push({ painted: round(t1 - t0), editable: round(t2 - t0), mode: store.get(r.id)!.mode, longTasks: lt })
      if (i < RUNS - 1) store.close(r.id)
      lastId = r.id
      lastPath = path
    }

    const view = editor.view()
    const start = midParagraphPos(view)
    editor.scrollToPos(start)
    await sleep(300)
    const keySync: number[] = []
    const keyFrame: number[] = []
    const stopTyping = watchLongTasks()
    for (let k = 0; k < 100; k++) {
      const t0 = performance.now()
      view.dispatch(view.state.tr.insertText('a', start + k))
      layout()
      const t1 = performance.now()
      await new Promise<void>((r) => requestAnimationFrame(() => r()))
      keySync.push(t1 - t0)
      keyFrame.push(performance.now() - t0)
    }
    const typingLong = stopTyping()
    const dirtyAfterTyping = store.get(lastId)!.dirty

    await sleep(300)
    const before = files.text(lastPath)
    const stopSave = watchLongTasks()
    const s0 = performance.now()
    const saved = await store.save(lastId)
    const s1 = performance.now()
    await sleep(200)
    const saveLong = stopSave()
    const after = files.text(lastPath)
    const a = splitBlocks(before).blocks.map((b) => b.text)
    const b = splitBlocks(after).blocks.map((b) => b.text)
    const changedBlocks = a.length === b.length ? a.filter((t, i) => t !== b[i]).length : -1

    results[label] = {
      bytes: bytes(md),
      open: {
        runs: open,
        medianPainted: round(median(open.map((o) => o.painted))),
        medianEditable: round(median(open.map((o) => o.editable))),
        medianLongTaskMax: round(median(open.map((o) => o.longTasks.max))),
        medianBlocking: round(median(open.map((o) => o.longTasks.blocking))),
      },
      typing: {
        p95SyncLayout: round(p95(keySync)),
        p95ToNextFrame: round(p95(keyFrame)),
        maxToNextFrame: round(Math.max(...keyFrame)),
        longTasks: typingLong,
        dirtyAfterTyping,
      },
      save: {
        ok: saved,
        ms: round(s1 - s0),
        longTasks: saveLong,
        changedBlocks,
        dirtyAfterSave: store.get(lastId)!.dirty,
      },
    }
    console.log(`@@DOCPERF@@ ${label} ${JSON.stringify(results[label])}`)
    store.close(lastId)
    await sleep(300)
  }
  expect(Object.keys(results).length).toBe(3)
})
