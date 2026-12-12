/**
 * T-SQL as tokens: enough to find where strings, comments and bracketed names end, which is what
 * cutting a script into batches and reading a batch's leading words need. Every character of the
 * input is in exactly one token, so the tokens joined are the input.
 */

export type TokenKind =
  | 'whitespace'
  | 'lineComment'
  /** `/* … *​/`; T-SQL nests them */
  | 'blockComment'
  /** `'…'` or `N'…'`, with `''` for a quote */
  | 'string'
  /** `"…"`: an identifier under QUOTED_IDENTIFIER ON (the default), a string under OFF */
  | 'quoted'
  /** `[…]`, with `]]` for a closing bracket */
  | 'bracketed'
  /** a keyword, a name, a variable (`@x`, `@@ROWCOUNT`) or a temporary name (`#t`) */
  | 'word'
  | 'number'
  | 'punctuation'

export interface Token {
  kind: TokenKind
  text: string
  /** Offsets in UTF-16 code units. */
  start: number
  end: number
  /** 1-based position of `start`. */
  line: number
  column: number
  /** The input ended inside the string, comment or name. */
  unterminated?: true
}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v'
const isDigit = (c: string) => c >= '0' && c <= '9'
const isWordStart = (c: string) =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '@' || c === '#' || c > '\x7f'
const isWordPart = (c: string) => isWordStart(c) || isDigit(c) || c === '$'

export class TsqlLexer {
  private pos = 0
  private line = 1
  private column = 1

  constructor(private readonly text: string) {}

  next(): Token | null {
    const text = this.text
    const start = this.pos
    if (start >= text.length) return null
    const c = text[start] as string
    const d = text[start + 1] ?? ''
    let end = start + 1
    let kind: TokenKind = 'punctuation'
    let unterminated = false

    if (isSpace(c)) {
      kind = 'whitespace'
      while (end < text.length && isSpace(text[end] as string)) end++
    } else if (c === '-' && d === '-') {
      kind = 'lineComment'
      while (end < text.length && text[end] !== '\n') end++
    } else if (c === '/' && d === '*') {
      kind = 'blockComment'
      let depth = 1
      end = start + 2
      while (end < text.length && depth > 0) {
        if (text[end] === '/' && text[end + 1] === '*') {
          depth++
          end += 2
        } else if (text[end] === '*' && text[end + 1] === '/') {
          depth--
          end += 2
        } else end++
      }
      unterminated = depth > 0
    } else if (c === "'" || ((c === 'N' || c === 'n') && d === "'")) {
      kind = 'string'
      ;[end, unterminated] = this.closed(c === "'" ? start + 1 : start + 2, "'")
    } else if (c === '"') {
      kind = 'quoted'
      ;[end, unterminated] = this.closed(start + 1, '"')
    } else if (c === '[') {
      kind = 'bracketed'
      ;[end, unterminated] = this.closed(start + 1, ']')
    } else if (isDigit(c) || (c === '.' && isDigit(d)) || (c === '$' && (isDigit(d) || d === '.'))) {
      kind = 'number'
      if (c === '0' && (d === 'x' || d === 'X')) {
        end = start + 2
        while (end < text.length && /[0-9a-fA-F]/.test(text[end] as string)) end++
      } else {
        while (end < text.length && (isDigit(text[end] as string) || text[end] === '.')) end++
        if (/[eE]/.test(text[end] ?? '')) {
          const sign = text[end + 1] === '+' || text[end + 1] === '-' ? 1 : 0
          if (isDigit(text[end + 1 + sign] ?? '')) {
            end += 2 + sign
            while (end < text.length && isDigit(text[end] as string)) end++
          }
        }
      }
    } else if (isWordStart(c) || c === '$') {
      kind = 'word'
      while (end < text.length && isWordPart(text[end] as string)) end++
    }

    const token: Token = {
      kind,
      text: text.slice(start, end),
      start,
      end,
      line: this.line,
      column: this.column,
    }
    if (unterminated) token.unterminated = true
    for (let i = start; i < end; i++) {
      if (text[i] === '\n') {
        this.line++
        this.column = 1
      } else this.column++
    }
    this.pos = end
    return token
  }

  /** The offset after the closing `quote` of a token whose content starts at `from`; the quote doubled is content. */
  private closed(from: number, quote: string): [number, boolean] {
    const text = this.text
    let i = from
    while (i < text.length) {
      if (text[i] === quote) {
        if (text[i + 1] === quote) i += 2
        else return [i + 1, false]
      } else i++
    }
    return [text.length, true]
  }
}

/** Every token of the text, in order. */
export function lexTsql(text: string): Token[] {
  const lexer = new TsqlLexer(text)
  const out: Token[] = []
  for (let t = lexer.next(); t !== null; t = lexer.next()) out.push(t)
  return out
}

/** Whitespace and comments: what a statement's words are read without. */
export const isTrivia = (t: Token): boolean =>
  t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment'
