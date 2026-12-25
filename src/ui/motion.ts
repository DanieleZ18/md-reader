// Movement. Only transform and opacity move, which the compositor does on its
// own: the page is laid out once, and a busy page holds nothing up.
import { Component, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { cssMs, SPRING_MS, springAt, springCurve, type Move } from '../lib/spring'

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

/** animations are off in Windows, or the window is not on screen yet */
export const still = () =>
  reduced.matches || document.documentElement.classList.contains('mdr-booting')

const token = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** a duration and its curve, as base.css has them */
const timing = (name: string): KeyframeAnimationOptions => ({
  duration: cssMs(token(`--mdr-dur-${name}`)),
  easing: token(`--mdr-ease-${name}`) || 'linear',
})

let turn = 0

/**
 * Most of this runs while React changes the page, and an error there takes the
 * whole window away. A theme may set a curve that is none; then nothing moves.
 *
 * Chromium (seen in 159) keeps the style in which an element's last animation
 * ended and may take it up again with the next one. If something above the element
 * was inert at that moment, because the settings or a question were open, all that
 * is in it stays dead from then on: no click, no letter. After a change to its own
 * style it is worked out anew.
 */
function play(
  el: HTMLElement,
  frames: PropertyIndexedKeyframes,
  options: KeyframeAnimationOptions,
): Animation | undefined {
  try {
    if (!options.pseudoElement) el.style.setProperty('--mdr-turn', String(++turn))
    return el.animate(frames, options)
  } catch (e) {
    console.error('no animation:', e)
    return undefined
  }
}

/** the part of a way that is still ahead: 1 at its beginning, 0 when it is over */
const ahead = (a: Animation | undefined) => 1 - (a?.effect?.getComputedTiming().progress ?? 1)

/**
 * The + and the grip beside the block under the pointer were put there for the
 * layout of that moment. They come back with the next move of the pointer.
 */
export function hideBlockHandles(): void {
  for (const el of document.querySelectorAll<HTMLElement>('.milkdown-block-handle')) {
    el.dataset.show = 'false'
  }
}

/* ---------- the sidebar ---------- */

/**
 * The browser keeps the text in its place while things above it change their
 * height, but leaves that out once after something in the scroller has moved.
 * This uses the exception up, before a layout comes that matters: a narrower
 * window, larger letters.
 */
function keepAnchoring(flow: HTMLElement): void {
  for (const padding of ['1px', '']) {
    flow.style.paddingBottom = padding
    void flow.offsetHeight
  }
}

/** these go with the edge of the sheet, those with the middle of it, where the text is */
const EDGE = '.mdr-sidebar, .mdr-sheet-l, .mdr-edge'
const MIDDLE = '.mdr-doc-title, .mdr-banners, .mdr-flow'

const placeOf = (el: HTMLElement) => {
  const box = el.getBoundingClientRect()
  return el.matches(EDGE) ? box.left : box.left + box.width / 2
}

interface SlideProps {
  closed: boolean
  shell: RefObject<HTMLElement | null>
  /** the new layout is in force: in a narrow window the lines have broken anew */
  onLayout(): void
}

/**
 * Around a change of `closed`: the new layout is in force at once, and whatever
 * the sidebar pushes aside goes there from where it was seen last. Turned round
 * half-way it keeps its speed, as a thing with weight does.
 */
export class Slide extends Component<SlideProps> {
  private move: Move = { from: 0, to: 0, speed: 0 }
  private playing: Animation[] = []

  private parts = () => [
    ...(this.props.shell.current?.querySelectorAll<HTMLElement>(`${EDGE}, ${MIDDLE}`) ?? []),
  ]

  getSnapshotBeforeUpdate(prev: SlideProps): Map<HTMLElement, number> | null {
    if (prev.closed === this.props.closed) return null
    return new Map(this.parts().map((el) => [el, placeOf(el)]))
  }

  componentDidUpdate(_prev: unknown, _state: unknown, before: Map<HTMLElement, number> | null) {
    if (!before) return
    hideBlockHandles()
    this.props.onLayout()
    const [first] = this.playing
    const running = first?.playState === 'running'
    const now = running
      ? springAt(this.move, Number(first.currentTime ?? 0))
      : { at: this.props.closed ? 0 : 1, speed: 0 }
    this.playing.forEach((a) => a.cancel())
    this.playing = []
    if (still()) return
    this.move = { from: now.at, to: this.props.closed ? 1 : 0, speed: now.speed }
    // against the direction it was going it needs a little longer
    const ms = SPRING_MS + (running ? 60 : 0)
    const easing = springCurve(this.move, ms)
    const ways = this.parts().map((el) => {
      const was = before.get(el)
      return [el, was === undefined ? 0 : was - placeOf(el)] as const
    })
    this.playing = ways.flatMap(([el, way]) => {
      const run = way === 0 ? undefined : play(el, { translate: [`${way}px`, '0px'] }, { duration: ms, easing })
      if (run && el.matches('.mdr-flow')) run.onfinish = () => keepAnchoring(el)
      return run ?? []
    })
  }

  componentWillUnmount() {
    this.playing.forEach((a) => a.cancel())
  }

  render() {
    return null
  }
}

/* ---------- the mark of what is chosen ---------- */

/**
 * The mark slides over from what was chosen before. It is the ::before of the
 * chosen element, which `selector` finds in the box; the box is positioned.
 */
export function useGlide(box: RefObject<HTMLElement | null>, selector: string): void {
  const last = useRef<{ el: HTMLElement; x: number; y: number } | null>(null)
  const run = useRef<{ x: number; y: number; animation?: Animation } | null>(null)
  useLayoutEffect(() => {
    const host = box.current
    const el = host?.querySelector<HTMLElement>(selector) ?? null
    const was = last.current
    last.current = el && { el, x: el.offsetLeft, y: el.offsetTop }
    if (!host || !el || !was || was.el === el || still()) return
    // still on its way: from there, not from where it was going
    const left = ahead(run.current?.animation)
    const x = was.x + (run.current?.x ?? 0) * left - el.offsetLeft
    const y = was.y + (run.current?.y ?? 0) * left - el.offsetTop
    // from outside the view it would only flash by
    if (Math.abs(y) > host.clientHeight) return
    const animation = play(
      el,
      { translate: [`${x}px ${y}px`, '0px 0px'] },
      { ...timing('snappy'), pseudoElement: '::before' },
    )
    run.current = { x, y, animation }
  })
}

/* ---------- what makes room ---------- */

/**
 * When something is put in above them or taken away, these parts go to their new
 * place instead of being there. What is left of an earlier push goes into the
 * next: two at a time would add up as well, but not on the compositor. If it is
 * the window that has changed they are simply where they are.
 */
export function useRoom(parts: () => (Element | null | undefined)[]): void {
  const known = useRef(new Map<Element, { top: number; way: number; run?: Animation }>())
  const width = useRef(window.innerWidth)
  useLayoutEffect(() => {
    const resized = width.current !== window.innerWidth
    width.current = window.innerWidth
    const before = known.current
    known.current = new Map()
    for (const el of parts()) {
      if (!(el instanceof HTMLElement)) continue
      const top = el.offsetTop
      const was = before.get(el)
      if (!was || was.top === top || resized || still()) {
        known.current.set(el, was ? { ...was, top } : { top, way: 0 })
        continue
      }
      const way = was.top - top + was.way * ahead(was.run)
      was.run?.cancel()
      const run = play(el, { translate: [`0px ${way}px`, '0px 0px'] }, timing('snappy'))
      known.current.set(el, { top, way, run })
    }
  })
}

/**
 * Another text comes into the view, or another part of the same one: from below
 * if it lies further down. It can be read from the first frame. What moves is the
 * box around the scroller: moved with it, places measured in it are right, and
 * the browser goes on keeping the text in its place while blocks above it get
 * their real height. It stops doing that for a scroller that moves itself.
 */
export function arrive(within: ParentNode | null, from: 1 | -1 = 1): void {
  const view = within?.querySelector<HTMLElement>('.mdr-view')
  if (!view || still()) return
  // the compositor takes one at a time
  view.getAnimations().forEach((a) => a.cancel())
  play(view, { opacity: [0.35, 1] }, { duration: 130, easing: 'ease-out' })
  play(view, { translate: [`0px ${from * 14}px`, '0px 0px'] }, timing('snappy'))
}

/* ---------- what comes and goes ---------- */

/**
 * Whatever closes is gone at once for React, for the keyboard and for the next
 * thing the user does. Its picture stays behind and fades, out of everyone's way.
 */
export function useFadeOut(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current
    const parent = el?.parentElement
    if (!el || !parent) return
    return () => {
      if (still() || !el.isConnected) return
      const scrolled = [...el.querySelectorAll('*')]
        .filter((e) => e.scrollTop > 0)
        .map((e) => [e, e.scrollTop] as const)
      queueMicrotask(() => {
        // StrictMode runs effects twice on something that stays where it is
        if (el.parentNode) return
        el.classList.add('mdr-leaving')
        el.inert = true
        ;(parent.isConnected ? parent : document.body).append(el)
        for (const [e, top] of scrolled) e.scrollTop = top
        const fade = play(el, { opacity: [1, 0] }, { ...timing('exit'), fill: 'forwards' })
        if (fade) fade.onfinish = fade.oncancel = () => el.remove()
        else el.remove()
      })
    }
  }, [ref])
}

/**
 * Another look goes out over the window from where it was chosen. The old
 * picture is cut away where the new one is: both let the window material
 * through, and one on top of the other would be a third colour.
 */
export function spread(change: () => Promise<void>, from: Element): void {
  if (still()) {
    void change()
    return
  }
  const root = document.documentElement
  // the ground under the old picture, see base.css
  root.dataset.mdrWas = root.dataset.mdrMode
  const box = from.getBoundingClientRect()
  const x = box.left + box.width / 2
  const y = box.top + box.height / 2
  const [w, h] = [window.innerWidth, window.innerHeight]
  const far = Math.hypot(Math.max(x, w - x), Math.max(y, h - y))
  // polygons: the compositor does not go through the stages of a path()
  const circle = (r: number) =>
    Array.from({ length: 91 }, (_, i) => {
      const angle = (i * Math.PI) / 45
      return `${x + r * Math.cos(angle)}px ${y + r * Math.sin(angle)}px`
    })
  const inside = (r: number) => `polygon(${circle(r)})`
  // a little into the other, or the seam would be seen
  const outside = (r: number) =>
    `polygon(evenodd, 0 0, ${w}px 0, ${w}px ${h}px, 0 ${h}px, 0 0, ${circle(Math.max(0, r - 1))}, 0 0)`
  const open = (picture: 'old' | 'new', clip: (r: number) => string) =>
    play(
      root,
      { clipPath: [clip(0), clip(far)] },
      { ...timing('spread'), fill: 'forwards', pseudoElement: `::view-transition-${picture}(root)` },
    )
  // the window stands still until the change is made, so not for long
  const transition = document.startViewTransition(() =>
    Promise.race([change(), new Promise<void>((r) => setTimeout(r, 300))]),
  )

  // As long as it runs the browser gives the pointer to the root element and to
  // nothing else. Nobody waits for a picture: it is over with the first press,
  // which then goes to what it was meant for. (Not to a slider, which listens to
  // the browser only; that one has to be pressed again.)
  const skip = (e: Event) => {
    transition.skipTransition()
    if (!(e instanceof PointerEvent) || e.button !== 0 || e.target !== root) return
    let down: Element | null = null
    const pass = (m: MouseEvent) => {
      if (m.target !== root) return
      m.preventDefault()
      let to = document.elementFromPoint(m.clientX, m.clientY)
      if (m.type === 'mousedown') down = to
      // let go beside it, a click belongs to what holds both places
      else while (to && !to.contains(down)) to = to.parentElement
      to?.dispatchEvent(new MouseEvent(m.type, m))
    }
    // these come when it is over already
    window.addEventListener('mousedown', pass, { capture: true, once: true })
    window.addEventListener('click', pass, { capture: true, once: true })
  }
  const listening = new AbortController()
  window.addEventListener('pointerdown', skip, { capture: true, signal: listening.signal })
  window.addEventListener('wheel', skip, { capture: true, passive: true, signal: listening.signal })

  const playing: (Animation | undefined)[] = []
  transition.ready.then(
    () => playing.push(open('old', outside), open('new', inside)),
    // something else came before it was on screen
    () => {},
  )
  const over = () => {
    listening.abort()
    // held at their end, they would be there for the next change as well
    playing.forEach((a) => a?.cancel())
  }
  transition.finished.then(over, over)
}

/** true for `ms` longer than `on`, so that what goes can be seen going */
export function useLinger(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(on)
  useEffect(() => {
    if (on) {
      setHeld(true)
      return
    }
    const timer = setTimeout(() => setHeld(false), ms)
    return () => clearTimeout(timer)
  }, [on, ms])
  return on || held
}
