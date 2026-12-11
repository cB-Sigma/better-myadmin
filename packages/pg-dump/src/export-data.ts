/**
 * The rows of one table or of one query as a file: CSV or COPY's text format, written by the server
 * itself (`COPY (…) TO STDOUT`), so every value is the server's own text and nothing is held in
 * memory.
 */
import { quoteIdent, quoteLiteral, quoteQualified, split } from '@bettermyadmin/pg-sql'
import type { DumpConnection } from './conn.ts'

export type DataSource =
  | {
      table: { schema: string; name: string }
      /** default: every column, in the table's order */
      columns?: string[]
      /** a condition, written after WHERE */
      where?: string
    }
  | {
      /** one statement that returns rows (SELECT, VALUES, TABLE, WITH, or DML with RETURNING) */
      query: string
    }

export interface DataFormat {
  /** `csv` (default) or `text`: tab-separated, with COPY's backslash escapes and \N for null */
  format?: 'csv' | 'text'
  /** a first line with the column names (default true for csv, false for text) */
  header?: boolean
  /** one character; default `,` for csv and a tab for text */
  delimiter?: string
  /** what stands for null; default nothing (csv) and `\N` (text) */
  nullString?: string
  /** csv: the quoting character (default `"`) */
  quote?: string
  /** csv: the character before a quote inside a value (default: the quoting character) */
  escape?: string
  /** csv: quote every value that is not null */
  forceQuote?: boolean
  /** the encoding of the output (default UTF8) */
  encoding?: string
}

/** The statement that produces the file. */
export function exportStatement(source: DataSource, format: DataFormat = {}): string {
  const inner = exportQuery(source)
  const kind = format.format ?? 'csv'
  const options = [`FORMAT ${kind}`]
  if (format.header ?? kind === 'csv') options.push('HEADER true')
  if (format.delimiter !== undefined) options.push(`DELIMITER ${quoteLiteral(format.delimiter)}`)
  if (format.nullString !== undefined) options.push(`NULL ${quoteLiteral(format.nullString)}`)
  if (kind === 'csv') {
    if (format.quote !== undefined) options.push(`QUOTE ${quoteLiteral(format.quote)}`)
    if (format.escape !== undefined) options.push(`ESCAPE ${quoteLiteral(format.escape)}`)
    if (format.forceQuote) options.push('FORCE_QUOTE *')
  }
  if (format.encoding !== undefined) options.push(`ENCODING ${quoteLiteral(format.encoding)}`)
  // a comment at the end of the query must not swallow the closing parenthesis
  return `COPY (${inner}\n) TO STDOUT WITH (${options.join(', ')})`
}

/**
 * The query whose rows an export writes: the one statement of a query source, or the SELECT of a
 * table's columns. It may end in a comment: whatever encloses it ends it with a line break first.
 */
export function exportQuery(source: DataSource): string {
  if ('query' in source) {
    const statements = split(source.query)
    if (statements.length !== 1) throw new Error('an export takes exactly one statement')
    return (statements[0] as (typeof statements)[number]).text
  }
  const list = source.columns?.length ? source.columns.map(quoteIdent).join(', ') : '*'
  const where = source.where ? ` WHERE ${source.where}` : ''
  return `SELECT ${list} FROM ${quoteQualified(source.table.schema, source.table.name)}${where}`
}

/** The file's bytes as the server sends them. */
export function exportData(
  conn: DumpConnection,
  source: DataSource,
  format: DataFormat = {},
): AsyncIterable<Uint8Array> {
  return conn.copyOut(exportStatement(source, format))
}
