/**
 * Records as delimited text, both ways, for the bulk path of the SQL Server engine: CSV (RFC 4180,
 * with a choice of delimiter, quote and escape) and tab-separated text with backslash escapes, the
 * two formats PostgreSQL's COPY reads and writes, so a file moves between the engines unchanged.
 *
 * NULL: in CSV, a field equal to `nullString` that is not quoted (by default the empty field; a
 * quoted `""` is the empty string); in text, a field equal to `nullString` as written (`\N`).
 */

export interface DelimitedFormat {
  format: 'csv' | 'text'
  header: boolean
  delimiter: string
  nullString: string
  /** CSV only. */
  quote: string
  /** CSV only: the character before a quote that is part of a value. */
  escape: string
  /** CSV only, writing: quote every value that is not NULL. */
  forceQuote: boolean
}

export const delimitedDefaults = (format: 'csv' | 'text'): DelimitedFormat =>
  format === 'csv'
    ? { format, header: true, delimiter: ',', nullString: '', quote: '"', escape: '"', forceQuote: false }
    : {
        format,
        header: false,
        delimiter: '\t',
        nullString: '\\N',
        quote: '"',
        escape: '"',
        forceQuote: false,
      }

/** One record as a line of the format, its line break included. */
export function writeRecord(f: DelimitedFormat, values: readonly (string | null)[]): string {
  return `${values.map((v) => (f.format === 'csv' ? csvField(f, v) : textField(f, v))).join(f.delimiter)}\n`
}

function csvField(f: DelimitedFormat, v: string | null): string {
  if (v === null) return f.nullString
  const needs =
    f.forceQuote ||
    v === f.nullString ||
    v.includes(f.delimiter) ||
    v.includes(f.quote) ||
    v.includes('\n') ||
    v.includes('\r') ||
    (f.escape !== f.quote && v.includes(f.escape))
  if (!needs) return v
  let out = ''
  for (const ch of v) out += ch === f.quote || (ch === f.escape && f.escape !== f.quote) ? f.escape + ch : ch
  return f.quote + out + f.quote
}

function textField(f: DelimitedFormat, v: string | null): string {
  if (v === null) return f.nullString
  let out = ''
  for (const ch of v) {
    if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === f.delimiter) out += ch === '\t' ? '\\t' : `\\${ch}`
    else out += ch
  }
  return out
}

/** A malformed input: what is wrong and on which line (1-based). */
export class DelimitedError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message)
  }
}

/** The records of text that arrives in pieces; the header line, if the format has one, is skipped. */
export async function* readRecords(
  f: DelimitedFormat,
  input: AsyncIterable<string>,
): AsyncGenerator<(string | null)[], void, void> {
  const read = f.format === 'csv' ? csvRecords(f, input) : textRecords(f, input)
  let first = true
  for await (const r of read) {
    if (first && f.header) {
      first = false
      continue
    }
    first = false
    yield r
  }
}

async function* csvRecords(
  f: DelimitedFormat,
  input: AsyncIterable<string>,
): AsyncGenerator<(string | null)[]> {
  let record: (string | null)[] = []
  let field = ''
  let quoted = false
  /** Inside quotes. */
  let inQuotes = false
  /** The escape character was read inside quotes (and it is not also the quote). */
  let escaped = false
  /** A quote was read inside quotes, where the escape is the quote: the end, or a doubled quote. */
  let quoteSeen = false
  /** Something of the record was read. */
  let started = false
  let line = 1
  let lastWasCr = false
  const endField = () => {
    record.push(!quoted && field === f.nullString ? null : field)
    field = ''
    quoted = false
  }
  for await (const piece of input) {
    const out: (string | null)[][] = []
    for (const ch of piece) {
      if (lastWasCr) {
        lastWasCr = false
        if (ch === '\n') continue
      }
      if (inQuotes) {
        if (escaped) {
          field += ch
          escaped = false
          continue
        }
        if (quoteSeen) {
          quoteSeen = false
          if (ch === f.quote) {
            field += ch
            continue
          }
          inQuotes = false
          // fall through: the character after the closing quote
        } else if (ch === f.quote) {
          if (f.escape === f.quote) quoteSeen = true
          else inQuotes = false
          continue
        } else if (ch === f.escape) {
          escaped = true
          continue
        } else {
          if (ch === '\n') line++
          field += ch
          continue
        }
      }
      if (ch === f.delimiter) {
        endField()
        started = true
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r') lastWasCr = true
        if (started || field !== '' || quoted) {
          endField()
          out.push(record)
        }
        record = []
        started = false
        line++
      } else if (ch === f.quote && field === '' && !quoted) {
        inQuotes = true
        quoted = true
        started = true
      } else {
        if (quoted) throw new DelimitedError('A quoted value is followed by more text', line)
        field += ch
        started = true
      }
    }
    yield* out
  }
  if (quoteSeen) inQuotes = false
  if (inQuotes) throw new DelimitedError('A quoted value is not closed', line)
  if (started || field !== '' || quoted) {
    endField()
    yield record
  }
}

const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' }

/** A line of the text format as its values: a backslash escapes the character after it, the delimiter included. */
function textLine(f: DelimitedFormat, raw: string): (string | null)[] {
  const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  const out: (string | null)[] = []
  let value = ''
  let source = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[++i] as string
      value += ESCAPES[next] ?? next
      source += ch + next
    } else if (ch === f.delimiter) {
      out.push(source === f.nullString ? null : value)
      value = ''
      source = ''
    } else {
      value += ch
      source += ch
    }
  }
  out.push(source === f.nullString ? null : value)
  return out
}

async function* textRecords(
  f: DelimitedFormat,
  input: AsyncIterable<string>,
): AsyncGenerator<(string | null)[]> {
  let rest = ''
  for await (const piece of input) {
    rest += piece
    const lines = rest.split('\n')
    rest = lines.pop() ?? ''
    for (const l of lines) {
      // PostgreSQL ends the data with a line \.
      if (l === '\\.' || l === '\\.\r') return
      yield textLine(f, l)
    }
  }
  if (rest !== '' && rest !== '\\.') yield textLine(f, rest)
}
