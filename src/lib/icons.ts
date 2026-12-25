// One hand for all icons, in the window and in the editor: a 16 px grid, one line
// of even weight, round ends. Only the window buttons use the glyphs of Windows.

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`
/** a point, as large as the line is wide and a little more */
const point = (x: number, y: number) => circle(x, y, 0.3)
const frame =
  'M2.25 4.25a1.5 1.5 0 0 1 1.5-1.5h8.5a1.5 1.5 0 0 1 1.5 1.5v7.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5z'
const heading = 'M2.25 3.75v8.5M7.75 3.75v8.5M2.25 8h5.5'

export const icons = {
  sidebar:
    'M4.25 2.75h7.5a2.5 2.5 0 0 1 2.5 2.5v5.5a2.5 2.5 0 0 1-2.5 2.5h-7.5a2.5 2.5 0 0 1-2.5-2.5v-5.5a2.5 2.5 0 0 1 2.5-2.5zM6.25 2.75v10.5',
  file: 'M8.9 1.75H4.75a1.5 1.5 0 0 0-1.5 1.5v9.5a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V5.6zM8.75 1.9v2.6a1.25 1.25 0 0 0 1.25 1.25h2.6',
  folder:
    'M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.5c.4 0 .78.16 1.06.44l.88.87c.28.28.66.44 1.06.44h4a1.5 1.5 0 0 1 1.5 1.5v5.75a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5z',
  chevron: 'M6.25 4.25 10 8l-3.75 3.75',
  plus: 'M8 3.25v9.5M3.25 8h9.5',
  up: 'M4.25 9.75 8 6l3.75 3.75',
  down: 'M4.25 6.25 8 10l3.75-3.75',
  close: 'm4.5 4.5 7 7M11.5 4.5l-7 7',
  search: `${circle(7, 7, 4.5)}M10.4 10.4l3.35 3.35`,
  sliders: `M1.75 5h5.5M11.25 5h3M1.75 11h3M8.75 11h5.5${circle(9.25, 5, 2)}${circle(6.75, 11, 2)}`,
  notice: `${circle(8, 8, 6.25)}M8 4.75v4M8 11.2v.05`,
  check: 'm3.5 8.5 3 3 6-6.75',

  // the selected text
  bold: 'M4.75 3.25h3.9a2.3 2.3 0 0 1 0 4.6h-3.9zM4.75 7.85h4.5a2.45 2.45 0 0 1 0 4.9h-4.5z',
  italic: 'M6.75 3.25h4.5M4.75 12.75h4.5M9.5 3.25l-3 9.5',
  strike: 'M11 4.4c-.6-.75-1.65-1.15-3-1.15-1.75 0-2.95.85-2.95 2.2 0 .65.3 1.15.85 1.5M4.8 11.45c.6.85 1.75 1.3 3.2 1.3 1.9 0 3.15-.9 3.15-2.35 0-.5-.15-.95-.45-1.3M2.5 8h11',
  code: 'M5.25 4.5 1.75 8l3.5 3.5M10.75 4.5l3.5 3.5-3.5 3.5',
  link: 'm6.6 9.4 2.8-2.8M7.25 4.9l1.4-1.4a2.72 2.72 0 0 1 3.85 3.85l-1.4 1.4M8.75 11.1l-1.4 1.4A2.72 2.72 0 0 1 3.5 8.65l1.4-1.4',
  edit: 'M3 13l.6-2.75 6.9-6.9a1.52 1.52 0 0 1 2.15 2.15l-6.9 6.9zM9.35 4.5l2.15 2.15',
  trash:
    'M2.75 4.5h10.5M6 4.5V3.4a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9v1.1M4 4.5l.55 7.6a1.25 1.25 0 0 0 1.25 1.15h4.4a1.25 1.25 0 0 0 1.25-1.15L12 4.5M6.75 7.25v3.25M9.25 7.25v3.25',
  copy: 'M5.75 5.25V4a1.5 1.5 0 0 1 1.5-1.5H12A1.5 1.5 0 0 1 13.5 4v4.75a1.5 1.5 0 0 1-1.5 1.5h-1.25M4 5.75h4.75a1.5 1.5 0 0 1 1.5 1.5V12a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V7.25A1.5 1.5 0 0 1 4 5.75z',

  // blocks
  grip: `${point(6, 4)}${point(10, 4)}${point(6, 8)}${point(10, 8)}${point(6, 12)}${point(10, 12)}`,
  text: 'M3.5 5.25v-1.5h9v1.5M8 3.75v8.5M6.25 12.25h3.5',
  h1: `${heading}M11 6.6l1.6-1v6.65`,
  h2: `${heading}M10.6 7.3a1.55 1.55 0 1 1 2.8.9l-2.95 4.05h3.3`,
  h3: `${heading}M10.6 5.6h2.9l-1.75 2.55a2.05 2.05 0 1 1-1.4 3.45`,
  h4: `${heading}M13 12.25V5.6l-2.8 4.55h3.75`,
  h5: `${heading}M13.4 5.6h-2.35l-.35 2.95a2.05 2.05 0 1 1-.25 3.1`,
  h6: `${heading}M12.9 5.6c-1.6.9-2.55 2.6-2.55 4.6${circle(12.1, 10.4, 1.8)}`,
  quote: 'M3 3.75v8.5M6.25 4.5h6.75M6.25 8h6.75M6.25 11.5h4',
  divider:
    'M2 8h12M3.5 2.75v1.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-1.5M3.5 13.25v-1.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1.5',
  bullets: `${point(3, 4.25)}${point(3, 8)}${point(3, 11.75)}M6.25 4.25h7.25M6.25 8h7.25M6.25 11.75h7.25`,
  numbers: 'M6.75 4.25h6.75M6.75 8h6.75M6.75 11.75h6.75M2.4 3.5l1-.65V6M2.3 10.6a.95.95 0 1 1 1.65.75L2.3 13.1h1.9',
  tasks: 'M3 2.75h2.25a.75.75 0 0 1 .75.75v2.25a.75.75 0 0 1-.75.75H3a.75.75 0 0 1-.75-.75V3.5A.75.75 0 0 1 3 2.75zM2.25 11.4l1.35 1.35L6 9.9M8.75 4.6h4.75M8.75 11.4h4.75',
  codeBlock: `${frame}M6.4 6.1 4.6 8l1.8 1.9M9.6 6.1 11.4 8l-1.8 1.9`,
  table: `${frame}M2.25 6.5h11.5M6.5 6.5v6.75`,
  alignLeft: 'M2.5 4h11M2.5 8h6.5M2.5 12h9',
  alignCenter: 'M2.5 4h11M4.75 8h6.5M3.5 12h9',
  alignRight: 'M2.5 4h11M7 8h6.5M4.5 12h9',
} as const

export type IconName = keyof typeof icons

/**
 * The same as markup, for the menus of the editor. They fill their pictures by
 * rules of their own, so the line says itself what it is.
 */
export const iconSvg = (name: IconName) =>
  `<svg viewBox="0 0 16 16" width="16" height="16"><path d="${icons[name]}" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>`
