/**
 * SQLite's SQL as tokens, cut where SQLite's own tokenizer cuts (tokenize.c): enough to find where
 * strings, names and comments end, which is what splitting a script and reading a statement's
 * leading words need. Every character of the input is in exactly one token, so the tokens joined
 * are the input.
 */

export type TokenKind =
  /** space, tab, line feed, form feed, carriage return, and a byte order mark */
  | 'whitespace'
  /** `-- …` to the end of the line */
  | 'lineComment'
  /** `/* … *​/`; they do not nest, and one that is not closed runs to the end of the input */
  | 'blockComment'
  /** `'…'`, with `''` for a quote */
  | 'string'
  /** `"…"`: a name (a string where no such name exists and the connection allows it) */
  | 'quoted'
  /** `[…]`: a name; no way to write `]` in it */
  | 'bracketed'
  /** `` `…` ``: a name */
  | 'backtick'
  /** `x'…'` */
  | 'blob'
  | 'number'
  /** a keyword or a bare name */
  | 'word'
  /** `?`, `?12`, `:name`, `@name`, `$name` */
  | 'variable'
  | 'punctuation'

export interface Token {
  kind: TokenKind
  text: string
  /** Offsets in UTF-16 code units. */
  start: number
  end: number
  /** The input ended inside the string, name or comment (a block comment excepted: SQLite reads it as closed). */
  unterminated?: true
}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === '﻿'
const isDigit = (c: string) => c >= '0' && c <= '9'
const isWordStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c > '\x7f'
const isWordPart = (c: string) => isWordStart(c) || isDigit(c) || c === '$'

const OPERATORS = ['->>', '||', '<<', '>>', '<=', '>=', '==', '!=', '<>', '->']

/** The end of a token that starts with `quote` at `start` and doubles it to write it. */
function quotedEnd(text: string, start: number, quote: string): { end: number; closed: boolean } {
  let i = start + 1
  for (;;) {
    const at = text.indexOf(quote, i)
    if (at < 0) return { end: text.length, closed: false }
    if (text[at + 1] === quote) i = at + 2
    else return { end: at + 1, closed: true }
  }
}

export function lexSqlite(text: string): Token[] {
  const out: Token[] = []
  let pos = 0
  while (pos < text.length) {
    const start = pos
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
      const nl = text.indexOf('\n', start + 2)
      end = nl < 0 ? text.length : nl
    } else if (c === '/' && d === '*') {
      kind = 'blockComment'
      // the closing pair starts no earlier than the third character: `/*/` is not closed
      const close = text.indexOf('*/', start + 2)
      end = close < 0 ? text.length : close + 2
    } else if (c === "'" || c === '"' || c === '`') {
      kind = c === "'" ? 'string' : c === '"' ? 'quoted' : 'backtick'
      const q = quotedEnd(text, start, c)
      end = q.end
      unterminated = !q.closed
    } else if (c === '[') {
      kind = 'bracketed'
      const close = text.indexOf(']', start + 1)
      end = close < 0 ? text.length : close + 1
      unterminated = close < 0
    } else if ((c === 'x' || c === 'X') && d === "'") {
      kind = 'blob'
      const q = quotedEnd(text, start + 1, "'")
      end = q.end
      unterminated = !q.closed
    } else if (isDigit(c) || (c === '.' && isDigit(d))) {
      kind = 'number'
      while (end < text.length) {
        const ch = text[end] as string
        const prev = text[end - 1] as string
        if (isWordPart(ch) || ch === '.') end++
        else if (
          (ch === '+' || ch === '-') &&
          (prev === 'e' || prev === 'E') &&
          !/^0[xX]/.test(text.slice(start, end))
        )
          end++
        else break
      }
    } else if (isWordStart(c)) {
      kind = 'word'
      while (end < text.length && isWordPart(text[end] as string)) end++
    } else if (c === '?') {
      kind = 'variable'
      while (end < text.length && isDigit(text[end] as string)) end++
    } else if ((c === ':' || c === '@' || c === '$') && (isWordStart(d) || isDigit(d))) {
      kind = 'variable'
      while (end < text.length && isWordPart(text[end] as string)) end++
    } else {
      const op = OPERATORS.find((o) => text.startsWith(o, start))
      if (op !== undefined) end = start + op.length
    }
    out.push({
      kind,
      text: text.slice(start, end),
      start,
      end,
      ...(unterminated ? { unterminated: true } : {}),
    })
    pos = end
  }
  return out
}

/** Whitespace and comments: what SQLite's parser never sees. */
export const isSqliteTrivia = (t: Token): boolean =>
  t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment'

/** A token with its nesting in parentheses. */
export interface Significant {
  token: Token
  depth: number
  /** A bare word in lower case; '' for everything else (a quoted name is never a keyword). */
  word: string
}

/** The tokens the parser sees, each with its depth in parentheses and, for a bare word, the word. */
export function significant(tokens: readonly Token[]): Significant[] {
  const out: Significant[] = []
  let depth = 0
  for (const token of tokens) {
    if (isSqliteTrivia(token)) continue
    if (token.kind === 'punctuation' && token.text === ')') depth = Math.max(0, depth - 1)
    out.push({ token, depth, word: token.kind === 'word' ? token.text.toLowerCase() : '' })
    if (token.kind === 'punctuation' && token.text === '(') depth++
  }
  return out
}
