import { afterAll, expect, test } from 'vitest'
import { commands, page } from 'vitest/browser'
import { mountApp } from './mountApp'
import { ui } from '../src/state/ui'

const RUN = Boolean(import.meta.env.VITE_PERF)
const RUNS = 5
const WINDOW_MS = 450
const bytes = (s: string) => new TextEncoder().encode(s).length
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const round = (x: number) => Math.round(x * 10) / 10
const frame = () => new Promise<number>((r) => requestAnimationFrame((t) => r(t)))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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

async function measureToggle(collapsed: boolean) {
  await frame()
  await frame()
  const longTasks: number[] = []
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) longTasks.push(e.duration)
  })
  obs.observe({ type: 'longtask', buffered: false })
  const t0 = performance.now()
  ui.set({ sidebarCollapsed: collapsed })
  const stamps: number[] = [t0]
  const widths: [number, number][] = []
  const sidebar = document.querySelector('.mdr-sidebar') as HTMLElement
  while (performance.now() - t0 < WINDOW_MS) {
    const t = await frame()
    stamps.push(t)
    widths.push([t - t0, sidebar.getBoundingClientRect().width])
  }
  obs.disconnect()
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i])
  const target = collapsed ? 0 : 248
  const settled = widths.find(([, w]) => Math.abs(w - target) < 0.5)
  const distinctWidths = new Set(widths.map(([, w]) => Math.round(w))).size
  return { maxGap: Math.max(...gaps), over20: gaps.filter((g) => g > 20).length, frames: gaps.length, longTaskMax: longTasks.length ? Math.max(...longTasks) : 0, settledAtMs: settled ? Math.round(settled[0]) : null, distinctWidths }
}

const results: Record<string, unknown> = {}

afterAll(async () => {
  await commands.writeFile('work/sidebar-anim.json', JSON.stringify(results, null, 2))
})

test.skipIf(!RUN)('sidebar toggle frame gaps', { timeout: 300_000 }, async () => {
  await page.viewport(1000, 700)
  const md = codeHeavyDoc(200 * 1024)
  await mountApp({ markdown: md, name: 'big.md' })
  const scroller = document.querySelector('.mdr-scroll') as HTMLElement
  scroller.scrollTop = scroller.scrollHeight / 2
  await sleep(300)

  for (const [label, collapsed] of [['collapse', true], ['expand', false]] as const) {
    const runs = []
    for (let i = 0; i < RUNS; i++) {
      if (ui.get().sidebarCollapsed === collapsed) {
        ui.set({ sidebarCollapsed: !collapsed })
        await sleep(WINDOW_MS)
      }
      runs.push(await measureToggle(collapsed))
      await sleep(150)
    }
    results[label] = {
      runs: runs.map((r) => ({ ...r, maxGap: round(r.maxGap), longTaskMax: round(r.longTaskMax) })),
      medianMaxGap: round(median(runs.map((r) => r.maxGap))),
      medianOver20: median(runs.map((r) => r.over20)),
      medianLongTaskMax: round(median(runs.map((r) => r.longTaskMax))),
    }
  }
  results.bytes = bytes(md)
  results.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
  console.log(`@@ANIM@@ ${JSON.stringify(results)}`)
  expect(results.collapse).toBeDefined()
})
