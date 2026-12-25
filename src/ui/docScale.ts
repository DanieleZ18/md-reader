import { docScale } from '../lib/docScale'
import { themes } from '../state/themes'

/**
 * Keeps --mdr-scale in sync with the width of the window. The room beside the
 * open sidebar counts, whether it is open or not: text that changed its size
 * with the sidebar would have to be laid out anew, all of it, just as things
 * begin to move. ResizeObserver (rAF-throttled) covers the window; a synchronous
 * themes subscription covers theme and doc-width changes so the first frame
 * after applyEntry already has the right scale. Only writes when the
 * quantized value changes.
 */
export function installDocScale(shell: HTMLElement): () => void {
  const scroller = shell.querySelector<HTMLElement>('.mdr-scroll')!
  const sidebar = shell.querySelector<HTMLElement>('.mdr-sidebar')!
  let raf = 0
  let last = Number.NaN

  const apply = () => {
    const dw = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--mdr-doc-width'),
    )
    const next = themes.get().settings.scaleWithWindow
      ? docScale(shell.clientWidth - sidebar.offsetWidth, Number.isFinite(dw) ? dw : 720)
      : 1
    if (next === last) return
    const prev = last
    last = next
    // the scroller holding the current document — in the test harness every
    // editor mounts into the first .mdr-scroll, so it may not be this one;
    // correcting the wrong scroller is a no-op either way
    const visiblePm = document.querySelector(
      '.mdr-editor-slot:not([hidden]) .ProseMirror',
    )
    const target = scroller.contains(visiblePm)
      ? scroller
      : ((visiblePm?.closest('.mdr-scroll') as HTMLElement | null) ?? scroller)
    // keep the block at the top of the viewport where it was: CSS-var reflow
    // is not covered reliably by native scroll anchoring, and per-child rects
    // are unreliable under content-visibility — elementFromPoint returns the
    // actually-rendered block, walked up to a direct child of the editor.
    // Probes can land in an inter-block margin — walk down a few offsets.
    const rect = target.getBoundingClientRect()
    const x = rect.left + target.clientWidth / 2
    let anchor: Element | null = null
    let off = 0
    for (const dy of [2, 14, 26, 40, 56]) {
      const hit = scroller.ownerDocument.elementFromPoint(x, rect.top + dy)
      const owner = hit?.closest('.ProseMirror')
      if (hit && owner && hit !== owner && target.contains(owner)) {
        let el: Element = hit
        while (el.parentElement !== owner) el = el.parentElement!
        anchor = el
        off = anchor.getBoundingClientRect().top - rect.top
        break
      }
    }
    const ta = target.querySelector('textarea.mdr-source')
    const taRatio = ta && prev > 0 ? next / prev : null
    document.documentElement.style.setProperty('--mdr-scale', String(next))
    if (anchor) {
      const drift = anchor.getBoundingClientRect().top - rect.top - off
      if (drift !== 0) target.scrollTop += drift
    } else if (prev > 0 && !ta) {
      target.scrollTop *= next / prev
    }
    if (ta instanceof HTMLTextAreaElement && taRatio !== null) {
      ta.scrollTop *= taRatio
    }
  }

  const schedule = () => {
    if (raf !== 0) return
    raf = requestAnimationFrame(() => {
      raf = 0
      apply()
    })
  }

  const ro = new ResizeObserver(schedule)
  ro.observe(shell)
  const unsub = themes.subscribe(apply)
  apply()

  return () => {
    ro.disconnect()
    unsub()
    if (raf !== 0) cancelAnimationFrame(raf)
  }
}
