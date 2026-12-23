// Matches inside a text area. It paints its selection only while it has the
// keyboard, and highlights do not reach its text. So a copy of the text tells
// where a match is, and the marks are backgrounds that scroll with the text.

interface Span {
  from: number
  to: number
}

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * The boxes of each match, one per line it is on, measured from the corner of
 * the whole text. Where lines do not wrap, all matches must be on one line:
 * then only this line is copied, however long the text is.
 */
export function boxesIn(area: HTMLTextAreaElement, matches: Span[]): Box[][] {
  const text = area.value
  if (matches.length === 0) return []
  const style = getComputedStyle(area)
  let start = 0
  let end = text.length
  let line = 0
  if (style.whiteSpace === 'pre') {
    for (let i = text.indexOf('\n'); i !== -1 && i < matches[0].from; i = text.indexOf('\n', i + 1)) {
      start = i + 1
      line++
    }
    const next = text.indexOf('\n', start)
    if (next !== -1) end = next
  }
  const copy = document.createElement('div')
  copy.className = area.className
  Object.assign(copy.style, {
    position: 'fixed',
    visibility: 'hidden',
    width: `${area.clientWidth}px`,
    maxWidth: 'none',
    height: 'auto',
    margin: '0',
    // a scroll bar would make it higher
    overflow: 'hidden',
    whiteSpace: style.whiteSpace,
    overflowWrap: style.overflowWrap,
  })
  copy.textContent = text.slice(start, end) || ' '
  area.after(copy)
  const corner = copy.getBoundingClientRect()
  const above =
    line * (corner.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom))
  const range = document.createRange()
  const boxes = matches.map((m) => {
    // a match from before an edit may lie behind the end
    range.setStart(copy.firstChild!, Math.min(m.from, end) - start)
    range.setEnd(copy.firstChild!, Math.min(m.to, end) - start)
    return [...range.getClientRects()].map((r) => ({
      left: r.left - corner.left,
      top: r.top - corner.top + above,
      width: r.width,
      height: r.height,
    }))
  })
  copy.remove()
  return boxes
}

export function markMatches(area: HTMLTextAreaElement, matches: Span[], current: Span | undefined) {
  const marks = boxesIn(area, matches).flatMap((boxes, i) => {
    const color = `var(--mdr-find${matches[i] === current ? '-current' : ''})`
    return boxes.map((b) => ({ ...b, image: `linear-gradient(${color}, ${color})` }))
  })
  area.style.backgroundImage = marks.map((b) => b.image).join(', ')
  area.style.backgroundPosition = marks.map((b) => `${b.left}px ${b.top}px`).join(', ')
  area.style.backgroundSize = marks.map((b) => `${b.width}px ${b.height}px`).join(', ')
}

/** the first and last character of the lines that can be seen in an area without wrapping */
export function shownLines(area: HTMLTextAreaElement): Span {
  const text = area.value
  const lines = text.split('\n')
  // the padding counts along, which makes a line or two of difference
  const height = area.scrollHeight / lines.length
  const first = Math.floor(area.scrollTop / height)
  const last = Math.ceil((area.scrollTop + area.clientHeight) / height)
  const before = (n: number) => lines.slice(0, n).reduce((sum, l) => sum + l.length + 1, 0)
  return { from: before(first), to: before(last) }
}
