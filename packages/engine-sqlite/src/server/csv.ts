/**
 * CSV as RFC 4180 has it, with the switches PostgreSQL's COPY takes (delimiter, quote, escape,
 * the text of NULL): read as a stream of records, written a record at a time. A field that is
 * quoted is never NULL, so `""` is the empty string and an empty unquoted field is NULL when the
 * NULL text is empty (the default), as COPY … CSV reads it.
 */

export interface CsvDialect {
  delimiter: string
  quote: string
  escape: string
  nullString: string
}

export const DEFAULT_DIALECT: CsvDialect = { delimiter: ',', quote: '"', escape: '"', nullString: '' }

/** One character, or the option is refused by the caller. */
export const isOneCharacter = (s: string): boolean => [...s].length === 1

/**
 * Records of the text as it arrives in pieces. A record ends at a line break outside quotes (LF,
 * CRLF or CR); a final line without one is a record too, an empty last line is none.
 */
export async function* readCsv(
  pieces: AsyncIterable<string>,
  dialect: CsvDialect,
): AsyncGenerator<(string | null)[]> {
  const { delimiter, quote, escape: esc, nullString } = dialect
  let record: (string | null)[] = []
  let field = ''
  let quoted = false
  // inside quotes; after a closing quote; after an escape character inside quotes; after CR
  let inQuotes = false
  let afterQuote = false
  let afterEscape = false
  let afterCr = false
  let started = false
  const end = () => {
    record.push(!quoted && field === nullString ? null : field)
    field = ''
    quoted = false
    afterQuote = false
  }
  for await (const piece of pieces) {
    for (const ch of piece) {
      if (afterCr) {
        afterCr = false
        if (ch === '\n') continue
      }
      if (inQuotes) {
        if (afterEscape) {
          afterEscape = false
          if (ch === quote || ch === esc) {
            field += ch
            continue
          }
          // the escape character was the closing quote (escape and quote are one character)
          if (esc === quote) {
            inQuotes = false
            afterQuote = true
          } else {
            field += esc
            field += ch
            continue
          }
        } else if (ch === esc && esc !== quote) {
          afterEscape = true
          continue
        } else if (ch === quote) {
          if (esc === quote) afterEscape = true
          else {
            inQuotes = false
            afterQuote = true
          }
          continue
        } else {
          field += ch
          continue
        }
      }
      started = true
      if (ch === delimiter) end()
      else if (ch === '\n' || ch === '\r') {
        end()
        yield record
        record = []
        started = false
        if (ch === '\r') afterCr = true
      } else if (ch === quote && field === '' && !quoted && !afterQuote) {
        inQuotes = true
        quoted = true
      } else if (afterQuote) {
        throw new CsvError(`A character follows the closing quote of a field: "${ch}"`)
      } else field += ch
    }
  }
  // a doubled-quote escape still pending at the end of the input closes the field
  if (inQuotes && afterEscape && esc === quote) inQuotes = false
  if (inQuotes) throw new CsvError('The input ends inside a quoted field')
  if (started || record.length > 0 || field !== '' || quoted) {
    end()
    yield record
  }
}

export class CsvError extends Error {}

/** Text pieces of byte pieces, as UTF-8 (a byte order mark at the start is dropped). */
export async function* utf8Pieces(input: AsyncIterable<Uint8Array>, onBytes?: (n: number) => void) {
  const decoder = new TextDecoder('utf-8')
  let first = true
  for await (const chunk of input) {
    onBytes?.(chunk.byteLength)
    let text = decoder.decode(chunk, { stream: true })
    if (first && text.length > 0) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      first = false
    }
    if (text !== '') yield text
  }
  const rest = decoder.decode()
  if (rest !== '') yield rest
}

/** One field as written: quoted when it has to be (or always), NULL as the NULL text. */
export function csvField(value: string | null, dialect: CsvDialect, forceQuote: boolean): string {
  const { delimiter, quote, escape: esc, nullString } = dialect
  if (value === null) return nullString
  const must =
    forceQuote ||
    value === nullString ||
    value.includes(delimiter) ||
    value.includes(quote) ||
    value.includes('\n') ||
    value.includes('\r') ||
    (esc !== quote && value.includes(esc))
  if (!must) return value
  let body = ''
  for (const ch of value) {
    if (ch === quote || (esc !== quote && ch === esc)) body += esc
    body += ch
  }
  return `${quote}${body}${quote}`
}

export const csvRecord = (values: readonly (string | null)[], dialect: CsvDialect, forceQuote: boolean) =>
  `${values.map((v) => csvField(v, dialect, forceQuote)).join(dialect.delimiter)}\n`
