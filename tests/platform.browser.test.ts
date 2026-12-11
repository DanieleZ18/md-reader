import { afterEach, describe, expect, test } from 'vitest'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { emit } from '@tauri-apps/api/event'
import { tauriFiles } from '../src/platform/files'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond: () => boolean, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timed out')
    await sleep(20)
  }
}

afterEach(() => clearMocks())

describe('tauri file adapter', () => {
  test('a file forwarded before the listener is live is still delivered', async () => {
    // the backend keeps forwarded paths in a queue; the event only says
    // "look at the queue"
    const queue: string[] = ['C:\\first.md']
    mockIPC(
      (cmd) => {
        if (cmd === 'take_startup_paths') return queue.splice(0)
        return null
      },
      { shouldMockEvents: true },
    )
    // boot takes the paths the app was started with
    expect(await tauriFiles.takeStartupPaths()).toEqual(['C:\\first.md'])
    // a second launch forwards a file while the app is still booting: its
    // notification finds no listener
    queue.push('C:\\second.md')
    await emit('open-paths')

    const got: string[][] = []
    const stop = tauriFiles.onOpenPaths((ps) => got.push(ps))
    await waitFor(() => got.length === 1)
    expect(got[0]).toEqual(['C:\\second.md'])

    // later launches arrive through the notification
    queue.push('C:\\third.md')
    await emit('open-paths')
    await waitFor(() => got.length === 2)
    expect(got[1]).toEqual(['C:\\third.md'])
    stop()
  })

  test('readFile takes content and stamp from one reply', async () => {
    // reply layout: f64 mtime in ms, u64 size (both little-endian), then the bytes
    const body = new TextEncoder().encode('hello')
    const reply = new Uint8Array(16 + body.length)
    const view = new DataView(reply.buffer)
    view.setFloat64(0, 1764892800123.5, true)
    view.setBigUint64(8, BigInt(body.length), true)
    reply.set(body, 16)
    const calls: string[] = []
    mockIPC((cmd) => {
      calls.push(cmd)
      return cmd === 'read_file' ? reply.buffer : null
    })
    const r = await tauriFiles.readFile('C:\\a.md')
    expect(new TextDecoder().decode(r.bytes)).toBe('hello')
    expect(r.mtimeMs).toBe(1764892800123.5)
    expect(r.size).toBe(5)
    expect(calls).toEqual(['read_file'])
  })
})
