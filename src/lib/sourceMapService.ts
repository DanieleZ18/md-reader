import { buildBaseline, prepareSave, type Baseline } from './sourceMap'
import type { Eol } from './markdownFile'
import SourceMapWorker from './sourceMap.worker.ts?worker'

export interface SourceMapService {
  buildBaseline(sourceBody: string, normalizedMd: string): Promise<Baseline | null>
  prepareSave(baseline: Baseline, currentMd: string, eol: Eol): Promise<ReturnType<typeof prepareSave>>
}

export const localSourceMap: SourceMapService = {
  buildBaseline: (sourceBody, normalizedMd) =>
    Promise.resolve(buildBaseline(sourceBody, normalizedMd)),
  prepareSave: (baseline, currentMd, eol) => Promise.resolve(prepareSave(baseline, currentMd, eol)),
}

export function workerSourceMap(): SourceMapService & {
  stats(): { worker: number; fallback: number }
} {
  let worker: Worker | null = null
  let nextId = 0
  let workerCount = 0
  let fallbackCount = 0
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  const ensure = (): Worker => {
    if (!worker) {
      worker = new SourceMapWorker()
      worker.onmessage = (e: MessageEvent) => {
        const { id, result, error } = e.data as { id: number; result: unknown; error?: string }
        const p = pending.get(id)
        if (!p) return
        pending.delete(id)
        if (error) p.reject(new Error(error))
        else p.resolve(result)
      }
      worker.onerror = (e: ErrorEvent) => {
        const err = new Error(e.message || 'source-map worker failed')
        for (const p of pending.values()) p.reject(err)
        pending.clear()
        worker = null
      }
    }
    return worker
  }
  const call = <T>(op: string, args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      try {
        ensure().postMessage({ id, op, args })
      } catch (e) {
        pending.delete(id)
        reject(e)
      }
    })
  const run = <T>(op: 'buildBaseline' | 'prepareSave', args: unknown[]): Promise<T> =>
    call<T>(op, args).then(
      (v) => {
        workerCount++
        return v
      },
      () => {
        fallbackCount++
        return (localSourceMap[op] as (...a: unknown[]) => Promise<T>)(...args)
      },
    )
  return {
    buildBaseline: (sourceBody, normalizedMd) =>
      run('buildBaseline', [sourceBody, normalizedMd]),
    prepareSave: (baseline, currentMd, eol) => run('prepareSave', [baseline, currentMd, eol]),
    stats: () => ({ worker: workerCount, fallback: fallbackCount }),
  }
}
