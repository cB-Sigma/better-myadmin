/**
 * Reading the start of a delimited file for the import page's preview: enough of CSV to show the
 * first rows as the server will read them (a quote character around values, doubled or escaped
 * inside them, line breaks inside quotes). The import itself is the server's.
 */
export interface CsvDialect {
  delimiter: string
  /** '' for a format without quoting (tab-separated text). */
  quote: string
  escape: string
}

export function parseDelimited(text: string, d: CsvDialect, maxRows: number): string[][] {
  const rows: string[][] = []
  const delimiter = d.delimiter === '' ? ',' : d.delimiter
  let row: string[] = []
  let value = ''
  let quoted = false
  let any = false
  const endRow = () => {
    row.push(value)
    rows.push(row)
    row = []
    value = ''
    any = false
  }
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i] as string
    if (quoted) {
      if (d.escape !== '' && d.escape !== d.quote && c === d.escape && i + 1 < text.length) {
        value += text[++i]
      } else if (c === d.quote) {
        if (text[i + 1] === d.quote) {
          value += d.quote
          i++
        } else quoted = false
      } else value += c
      continue
    }
    if (d.quote !== '' && c === d.quote) {
      quoted = true
      any = true
    } else if (c === delimiter) {
      row.push(value)
      value = ''
      any = true
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      if (any || value !== '' || row.length > 0) endRow()
    } else value += c
  }
  if (rows.length < maxRows && (any || value !== '' || row.length > 0)) endRow()
  return rows
}

/**
 * The fields the columns of a file go to, to start with: by the header's names where the file has
 * a header and a name matches a field (case-insensitive), else by position.
 */
export function guessMapping(
  header: readonly string[] | null,
  columns: number,
  fields: readonly string[],
): string[] {
  const out: string[] = []
  const lower = new Map(fields.map((f) => [f.toLowerCase(), f]))
  for (let i = 0; i < columns; i++) {
    const byName = header !== null ? lower.get((header[i] ?? '').trim().toLowerCase()) : undefined
    out.push(byName ?? (header === null ? (fields[i] ?? '') : ''))
  }
  return out
}

/**
 * What is wrong with a mapping, or null. A column of the file with no field ('') is left out of
 * the import; at least one column has to go somewhere, and a field takes one column.
 */
export function mappingProblem(mapping: readonly string[]): 'unmapped' | 'duplicate' | null {
  const used = mapping.filter((m) => m !== '')
  if (used.length === 0) return 'unmapped'
  if (new Set(used).size !== used.length) return 'duplicate'
  return null
}

/**
 * The mapping as the server takes it: the field of each column of the file, null for a column
 * that is left out. Undefined when the columns are the container's fields in their order, which
 * is what the server assumes without it.
 */
export function importFields(
  mapping: readonly string[],
  fields: readonly string[],
): (string | null)[] | undefined {
  const same = mapping.length === fields.length && mapping.every((m, i) => m === fields[i])
  return same ? undefined : mapping.map((m) => (m === '' ? null : m))
}

/** Bytes as a person reads them. */
export function byteSize(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`
}
