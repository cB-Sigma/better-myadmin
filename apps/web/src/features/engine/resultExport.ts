import { type Cell, type ColumnMeta, isBinaryCell, isTaggedCell } from '@bettermyadmin/engine-api'
import { cellToJson } from '../../lib/engine/grid.ts'

/**
 * A query result as a file or as clipboard text, made in the browser from the rows the page holds
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice). Values are the
 * server's text; binary values are written as hex (`\x…`), structured ones as JSON.
 */

const hexOf = (b64: string): string => {
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    return ''
  }
  let out = '\\x'
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0')
  return out
}

/** One cell as text; null stays null (the formats write it their own way). */
export function cellExportText(cell: Cell): string | null {
  if (cell === null) return null
  if (typeof cell === 'string') return cell
  if (isBinaryCell(cell)) return hexOf(cell.b64)
  if (isTaggedCell(cell)) return cell.v
  return JSON.stringify(cellToJson(cell))
}

const csvField = (text: string | null): string => {
  // NULL is an empty unquoted field, the empty string a quoted one: the two stay apart (as COPY CSV)
  if (text === null) return ''
  if (text === '' || /[",\r\n]/.test(text) || /^\s|\s$/.test(text)) return `"${text.replaceAll('"', '""')}"`
  return text
}

/** RFC 4180 with a header line and CRLF line ends. */
export function resultCsv(
  columns: readonly Pick<ColumnMeta, 'name'>[],
  rows: readonly (readonly Cell[])[],
): string {
  const lines = [columns.map((c) => csvField(c.name)).join(',')]
  for (const row of rows)
    lines.push(columns.map((_, i) => csvField(cellExportText(row[i] ?? null))).join(','))
  return `${lines.join('\r\n')}\r\n`
}

/**
 * An array of objects, one per row. Two columns of one name would overwrite each other in an
 * object, so the later ones get a number (`id`, `id_2`). Scalars stay the server's text: a number
 * is not re-read by the browser, which would lose digits.
 */
export function resultJson(
  columns: readonly Pick<ColumnMeta, 'name'>[],
  rows: readonly (readonly Cell[])[],
): string {
  const seen = new Map<string, number>()
  const names = columns.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1
    seen.set(c.name, n)
    return n === 1 ? c.name : `${c.name}_${n}`
  })
  const out = rows.map((row) =>
    Object.fromEntries(names.map((name, i) => [name, exportJsonValue(row[i] ?? null)])),
  )
  return `${JSON.stringify(out, null, 2)}\n`
}

function exportJsonValue(cell: Cell): unknown {
  if (cell === null || typeof cell === 'string') return cell
  if (isBinaryCell(cell)) return hexOf(cell.b64)
  if (isTaggedCell(cell)) return cell.v
  return cellToJson(cell)
}

const tsvField = (text: string | null): string =>
  text === null ? 'NULL' : text.replace(/[\t\r\n]/g, (c) => (c === '\t' ? '\\t' : c === '\r' ? '\\r' : '\\n'))

/** Tab-separated lines for the clipboard (what a spreadsheet pastes into cells). */
export function resultTsv(
  columns: readonly Pick<ColumnMeta, 'name'>[],
  rows: readonly (readonly Cell[])[],
  header = true,
): string {
  const lines = header ? [columns.map((c) => tsvField(c.name)).join('\t')] : []
  for (const row of rows)
    lines.push(columns.map((_, i) => tsvField(cellExportText(row[i] ?? null))).join('\t'))
  return lines.join('\n')
}

/** Hands a text to the browser as a file to save. */
export function saveTextFile(name: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Text to the clipboard; false when the browser refuses (no permission, an insecure origin). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.append(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}
