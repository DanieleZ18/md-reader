import { buildBaseline, prepareSave } from './sourceMap'

type Msg = { id: number; op: string; args: unknown[] }

self.onmessage = (e: MessageEvent<Msg>) => {
  const { id, op, args } = e.data
  try {
    const result =
      op === 'buildBaseline'
        ? buildBaseline(...(args as Parameters<typeof buildBaseline>))
        : prepareSave(...(args as Parameters<typeof prepareSave>))
    self.postMessage({ id, result })
  } catch (err) {
    self.postMessage({ id, error: String(err instanceof Error ? err.message : err) })
  }
}
