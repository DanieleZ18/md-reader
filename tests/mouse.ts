import { cdp } from 'vitest/browser'

type MouseEventType = 'mouseMoved' | 'mousePressed' | 'mouseReleased'

/** a real event of the mouse, at a place in the frame of the test */
export async function mouseAt(type: MouseEventType, x: number, y: number, more: object = {}) {
  const frame = window.frameElement as HTMLElement
  const box = frame.getBoundingClientRect()
  const scale = box.width / frame.clientWidth
  await (cdp() as unknown as { send(method: string, params: object): Promise<unknown> }).send('Input.dispatchMouseEvent', {
    type,
    x: box.left + x * scale,
    y: box.top + y * scale,
    button: type === 'mouseMoved' && !('buttons' in more) ? 'none' : 'left',
    clickCount: type === 'mouseMoved' ? 0 : 1,
    ...more,
  })
}

export async function pressAt(x: number, y: number) {
  await mouseAt('mouseMoved', x, y)
  await mouseAt('mousePressed', x, y)
  await mouseAt('mouseReleased', x, y)
}
