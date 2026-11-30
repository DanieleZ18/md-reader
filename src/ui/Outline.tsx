import { useEffect, useState } from 'react'
import { ui, useUi } from '../state/ui'

const HEADING_SEL = ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6'

export function Outline() {
  const { headings } = useUi()
  const [active, setActive] = useState(-1)

  useEffect(() => {
    const scroller = document.querySelector('.mdr-scroll')
    const pm = document.querySelector('.mdr-editor-slot:not([hidden]) .ProseMirror')
    if (!scroller || !pm) return
    let raf = 0
    const update = () => {
      raf = 0
      const top = scroller.getBoundingClientRect().top
      const els = pm.querySelectorAll(HEADING_SEL)
      let idx = -1
      els.forEach((el, i) => {
        if (el.getBoundingClientRect().top - top <= 8) idx = i
      })
      setActive(idx)
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    update()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [headings])

  if (headings.length === 0) {
    return <div className="mdr-outline-empty">没有标题</div>
  }
  return (
    <div className="mdr-list">
      {headings.map((h, i) => (
        <div
          key={i}
          className={`mdr-outline-row${h.level >= 3 ? ' deep' : ''}${i === active ? ' active' : ''}`}
          style={{ paddingLeft: 8 + Math.max(0, h.level - 1) * 12 }}
          onClick={() => ui.editor()?.scrollToPos(h.pos)}
        >
          <span className="name">{h.text}</span>
        </div>
      ))}
    </div>
  )
}
