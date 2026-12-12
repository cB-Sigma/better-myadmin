import type { DesignerSnapshot } from '../../database/designer/backend'

/** The colours a diagram is drawn with: the page's own, read where it is exported. */
export interface DiagramTheme {
  bg: string
  fg: string
  muted: string
  border: string
  head: string
  font: string
}

/** Colours by name, for where the page has none to read. */
export const PLAIN_THEME: DiagramTheme = {
  bg: 'white',
  fg: 'black',
  muted: 'dimgray',
  border: 'silver',
  head: 'whitesmoke',
  font: 'sans-serif',
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const n = (v: number): string => String(Math.round(v * 10) / 10)

/** The extent of what is drawn, with a margin: the canvas itself is far larger than its tables. */
export function snapshotBounds(s: DesignerSnapshot): { x: number; y: number; width: number; height: number } {
  let x1 = Number.POSITIVE_INFINITY
  let y1 = Number.POSITIVE_INFINITY
  let x2 = 0
  let y2 = 0
  const take = (x: number, y: number) => {
    x1 = Math.min(x1, x)
    y1 = Math.min(y1, y)
    x2 = Math.max(x2, x)
    y2 = Math.max(y2, y)
  }
  for (const t of s.tables) {
    take(t.x, t.y)
    take(t.x + t.width, t.y + t.height)
  }
  for (const l of s.lines)
    for (const [a, b, c, d] of l.segments) {
      take(a, b)
      take(c, d)
    }
  if (s.tables.length === 0) return { x: 0, y: 0, width: 200, height: 100 }
  const m = 20
  return { x: Math.max(0, x1 - m), y: Math.max(0, y1 - m), width: x2 - x1 + 2 * m, height: y2 - y1 + 2 * m }
}

/** The diagram as a standalone SVG document: tables with their columns and the relation lines. */
export function snapshotSvg(s: DesignerSnapshot, theme: DiagramTheme = PLAIN_THEME): string {
  const b = snapshotBounds(s)
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(b.width)}" height="${n(b.height)}" viewBox="${n(b.x)} ${n(b.y)} ${n(b.width)} ${n(b.height)}" font-family="${esc(theme.font)}" font-size="12">`,
    `<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.width)}" height="${n(b.height)}" fill="${theme.bg}"/>`,
  ]
  out.push('<g class="relations" fill="none" stroke-width="1.5">')
  for (const l of s.lines) {
    const d = l.segments.map(([x1, y1, x2, y2]) => `M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}`).join('')
    out.push(`<path d="${d}" stroke="${esc(l.color)}"/>`)
    out.push(`<circle cx="${n(l.from[0])}" cy="${n(l.from[1])}" r="3" fill="${esc(l.color)}" stroke="none"/>`)
    out.push(`<circle cx="${n(l.to[0])}" cy="${n(l.to[1])}" r="3" fill="${esc(l.color)}" stroke="none"/>`)
  }
  out.push('</g>')
  for (const t of s.tables) {
    const title = t.owner === '' ? t.name : `${t.owner}.${t.name}`
    const head = t.head > 0 ? t.head : 22
    out.push(`<g class="table" data-table="${esc(t.key)}">`)
    out.push(
      `<rect x="${n(t.x)}" y="${n(t.y)}" width="${n(t.width)}" height="${n(t.height)}" fill="${theme.bg}" stroke="${theme.border}"/>`,
    )
    out.push(
      `<rect x="${n(t.x)}" y="${n(t.y)}" width="${n(t.width)}" height="${n(head)}" fill="${theme.head}" stroke="${theme.border}"/>`,
    )
    out.push(
      `<text x="${n(t.x + 8)}" y="${n(t.y + head / 2 + 4)}" font-weight="bold" fill="${theme.fg}">${esc(title)}</text>`,
    )
    for (const r of t.rows) {
      const y = t.y + r.top + r.height / 2 + 4
      out.push(
        `<text x="${n(t.x + 8)}" y="${n(y)}" fill="${theme.fg}"${r.key === true ? ' font-weight="bold"' : ''}>${esc(r.name)}<tspan fill="${theme.muted}" font-weight="normal"> : ${esc(r.type)}</tspan></text>`,
      )
    }
    out.push('</g>')
  }
  out.push('</svg>')
  return out.join('\n')
}
