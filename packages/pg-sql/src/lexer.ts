/**
 * A lexer for PostgreSQL's SQL, following the rules of the server's scanner
 * (src/backend/parser/scan.l) and, for the layer above SQL, of psql's (src/fe_utils/psqlscan.l):
 * backslash commands, `:variable` references and the data lines of `COPY … FROM stdin`.
 *
 * The tokens cover the whole input, whitespace and comments included, so a token's `start`/`end`
 * are offsets into the text (UTF-16 code units, as JavaScript strings are indexed).
 */
import { type KeywordCategory, keywordCategory } from './keyword.ts'

export type TokenKind =
  | 'whitespace'
  | 'lineComment'
  | 'blockComment'
  /** an unquoted name that is not a keyword */
  | 'identifier'
  | 'keyword'
  /** "name" or U&"name" */
  | 'quotedIdentifier'
  /** '…', E'…', B'…', X'…', N'…', U&'…', with any continuation lines */
  | 'string'
  /** $$…$$ or $tag$…$tag$ */
  | 'dollarString'
  | 'number'
  /** $1 */
  | 'parameter'
  | 'operator'
  /** , ( ) [ ] . ; : */
  | 'punctuation'
  /** a psql backslash command with its arguments */
  | 'psqlCommand'
  /** :name, :'name', :"name" or :{?name} */
  | 'psqlVariable'
  /** the lines after COPY … FROM stdin; up to and including the \. line */
  | 'copyData'
  /** a character that cannot start a token */
  | 'error'

export interface Token {
  kind: TokenKind
  /** offset of the first character */
  start: number
  /** offset after the last character */
  end: number
  /** 1-based line of `start` */
  line: number
  /** 1-based column of `start`, in UTF-16 code units */
  column: number
  text: string
  /** for `keyword` tokens */
  category?: KeywordCategory
  /** a comment, string, quoted identifier or COPY data block that runs to the end of the input */
  unterminated?: true
}

export interface LexOptions {
  /**
   * `standard_conforming_strings`. On (the default; PostgreSQL 19 no longer allows off), a backslash
   * in a plain '…' string is an ordinary character. Off, it escapes the next character as in E'…'.
   */
  standardConformingStrings?: boolean
  /**
   * Recognise psql's layer: backslash commands, :variables and COPY data blocks. Default true. A
   * backslash outside a string is not valid SQL, so this only matters for `:name` (an array slice
   * bound such as `a[1:n]` reads as a variable, as it does in psql) and for COPY data.
   */
  psql?: boolean
}

const OP_CHARS = '~!@#^&|`?+-*/%<>='
/** an operator that contains one of these may end in + or - */
const OP_KEEPS_SIGN = '~!@#^&|`?%'
const WHITESPACE = ' \t\n\r\f\v'
/** psql commands whose argument is the rest of the line, backslashes included */
const WHOLE_LINE_COMMANDS = new Set(['!', 'copy', 'h', 'help'])

const isDigit = (c: string) => c >= '0' && c <= '9'
const isIdentStart = (c: string) =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c > '\x7f'
const isIdentCont = (c: string) => isIdentStart(c) || isDigit(c) || c === '$'
const isHex = (c: string) => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
const isNewline = (c: string) => c === '\n' || c === '\r'

/** Tokens of `text`, in order, covering every character. */
export function lex(text: string, options: LexOptions = {}): Token[] {
  const lexer = new PgLexer(text, options)
  const out: Token[] = []
  for (let t = lexer.next(); t !== null; t = lexer.next()) out.push(t)
  return out
}

export class PgLexer {
  readonly text: string
  private pos = 0
  private line = 1
  private lineStart = 0
  private readonly backslashEscapes: boolean
  private readonly psql: boolean
  // COPY … FROM stdin tracking, per statement
  private depth = 0
  private atStatementStart = true
  private isCopy = false
  private sawFrom = false
  private fromStdin = false
  private copyDataPending = false
  private copyInGroup = false

  constructor(text: string, options: LexOptions = {}) {
    this.text = text
    this.backslashEscapes = options.standardConformingStrings === false
    this.psql = options.psql !== false
  }

  next(): Token | null {
    const { text } = this
    if (this.pos >= text.length) return null
    const start = this.pos
    const line = this.line
    const column = start - this.lineStart + 1
    let unterminated = false
    let category: KeywordCategory | undefined
    let kind: TokenKind
    let end: number
    const c = text[start]!
    const c1 = text[start + 1] ?? ''

    if (this.copyDataPending && (start === 0 || isNewline(text[start - 1]!))) {
      // the data starts on the line after the one that ends the COPY statement
      this.copyDataPending = false
      const data = this.copyDataEnd(start)
      kind = 'copyData'
      end = data.end
      unterminated = !data.terminated
    } else if (WHITESPACE.includes(c)) {
      kind = 'whitespace'
      end = start + 1
      if (this.copyDataPending) {
        // stop after the line break so the data block starts its own token
        while (end < text.length && WHITESPACE.includes(text[end]!) && !isNewline(text[end - 1]!)) end++
        if (isNewline(text[end - 1]!) && text[end - 1] === '\r' && text[end] === '\n') end++
      } else {
        while (end < text.length && WHITESPACE.includes(text[end]!)) end++
      }
    } else if (c === '-' && c1 === '-') {
      kind = 'lineComment'
      end = this.lineEnd(start)
    } else if (c === '/' && c1 === '*') {
      kind = 'blockComment'
      const close = this.blockCommentEnd(start)
      end = close < 0 ? text.length : close
      unterminated = close < 0
    } else if (c === '\\' && this.psql) {
      kind = 'psqlCommand'
      end = this.psqlCommandEnd(start)
    } else if (c === "'") {
      kind = 'string'
      ;({ end, unterminated } = this.quoted(start, "'", this.backslashEscapes, true))
    } else if (c === '"') {
      kind = 'quotedIdentifier'
      ;({ end, unterminated } = this.quoted(start, '"', false, false))
    } else if (isIdentStart(c)) {
      const lower = c.toLowerCase()
      if (c1 === "'" && (lower === 'e' || lower === 'b' || lower === 'x' || lower === 'n')) {
        kind = 'string'
        ;({ end, unterminated } = this.quoted(
          start + 1,
          "'",
          lower === 'e' || (lower === 'n' && this.backslashEscapes),
          true,
        ))
      } else if (lower === 'u' && c1 === '&' && (text[start + 2] === "'" || text[start + 2] === '"')) {
        const quote = text[start + 2]!
        kind = quote === "'" ? 'string' : 'quotedIdentifier'
        ;({ end, unterminated } = this.quoted(start + 2, quote, false, quote === "'"))
      } else {
        end = start + 1
        while (end < text.length && isIdentCont(text[end]!)) end++
        category = keywordCategory(text.slice(start, end))
        kind = category === undefined ? 'identifier' : 'keyword'
      }
    } else if (c === '$') {
      if (isDigit(c1)) {
        kind = 'parameter'
        end = start + 2
        while (end < text.length && isDigit(text[end]!)) end++
      } else {
        const delimiterEnd = this.dollarDelimiterEnd(start)
        if (delimiterEnd < 0) {
          kind = 'error'
          end = start + 1
        } else {
          kind = 'dollarString'
          const delimiter = text.slice(start, delimiterEnd)
          const close = text.indexOf(delimiter, delimiterEnd)
          end = close < 0 ? text.length : close + delimiter.length
          unterminated = close < 0
        }
      }
    } else if (isDigit(c) || (c === '.' && isDigit(c1))) {
      kind = 'number'
      end = this.numberEnd(start)
    } else if (OP_CHARS.includes(c)) {
      kind = 'operator'
      end = this.operatorEnd(start)
    } else if (c === ':') {
      const variableEnd = this.psql ? this.psqlVariableEnd(start) : -1
      if (c1 === ':' || c1 === '=') {
        kind = 'operator'
        end = start + 2
      } else if (variableEnd > 0) {
        kind = 'psqlVariable'
        end = variableEnd
      } else {
        kind = 'punctuation'
        end = start + 1
      }
    } else if (c === '.') {
      kind = c1 === '.' ? 'operator' : 'punctuation'
      end = c1 === '.' ? start + 2 : start + 1
    } else if (',()[];'.includes(c)) {
      kind = 'punctuation'
      end = start + 1
    } else {
      kind = 'error'
      end = start + 1
    }

    const token: Token = { kind, start, end, line, column, text: text.slice(start, end) }
    if (category !== undefined) token.category = category
    if (unterminated) token.unterminated = true
    this.advance(end)
    this.track(token)
    return token
  }

  /** Moves the position to `end`, counting the lines in between. */
  private advance(end: number): void {
    const { text } = this
    for (let i = this.pos; i < end; i++) {
      const ch = text[i]
      if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) {
        this.line++
        this.lineStart = i + 1
      }
    }
    this.pos = end
  }

  /** Follows a statement far enough to know when COPY … FROM stdin data begins. */
  private track(t: Token): void {
    if (!this.psql) return
    if (t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment') return
    if (t.kind === 'copyData') return
    if (t.kind === 'psqlCommand') {
      // \g and its relatives send the statement; any other command leaves it as it is
      const name = psqlCommandName(t.text)
      if (sendsBuffer(name)) {
        this.statementSent()
      } else if (name === ';') {
        // sent together with what follows: the data comes after the whole group
        if (this.isCopy && this.fromStdin) this.copyInGroup = true
        this.resetStatement()
      }
      // \copy table from stdin reads its data from the lines that follow, as COPY does
      else if (name === 'copy' && /^[^(]*\sfrom\s+(stdin|stdout)\b/i.test(t.text)) this.copyDataPending = true
      return
    }
    if (t.kind === 'punctuation') {
      if (t.text === '(' || t.text === '[') this.depth++
      else if (t.text === ')' || t.text === ']') this.depth = Math.max(0, this.depth - 1)
      else if (t.text === ';' && this.depth === 0) {
        this.statementSent()
        return
      }
    }
    if (this.atStatementStart) {
      this.atStatementStart = false
      this.isCopy = t.kind === 'keyword' && t.text.toLowerCase() === 'copy'
      return
    }
    if (!this.isCopy || this.depth > 0) return
    if (t.kind === 'keyword') {
      const word = t.text.toLowerCase()
      // the grammar takes STDOUT here as well
      if (this.sawFrom && !this.fromStdin) this.fromStdin = word === 'stdin' || word === 'stdout'
      this.sawFrom = word === 'from'
    } else this.sawFrom = false
  }

  private statementSent(): void {
    if ((this.isCopy && this.fromStdin) || this.copyInGroup) this.copyDataPending = true
    this.copyInGroup = false
    this.resetStatement()
  }

  private resetStatement(): void {
    this.depth = 0
    this.atStatementStart = true
    this.isCopy = false
    this.sawFrom = false
    this.fromStdin = false
  }

  private lineEnd(from: number): number {
    const { text } = this
    let i = from
    while (i < text.length && !isNewline(text[i]!)) i++
    return i
  }

  /** The offset after the comment that starts at `from`, or -1 when it is not closed. */
  private blockCommentEnd(from: number): number {
    const { text } = this
    let depth = 0
    let i = from
    while (i < text.length) {
      if (text[i] === '/' && text[i + 1] === '*') {
        depth++
        i += 2
      } else if (text[i] === '*' && text[i + 1] === '/') {
        depth--
        i += 2
        if (depth === 0) return i
      } else i++
    }
    return -1
  }

  /**
   * A quoted token whose opening quote is at `open`. The quote character doubled stands for itself;
   * with `escapes`, a backslash takes the next character. With `continues`, a following string on
   * a later line (only whitespace and -- comments between) is part of the same constant.
   */
  private quoted(
    open: number,
    quote: string,
    escapes: boolean,
    continues: boolean,
  ): { end: number; unterminated: boolean } {
    const { text } = this
    let i = open + 1
    for (;;) {
      if (i >= text.length) return { end: text.length, unterminated: true }
      const ch = text[i]!
      if (escapes && ch === '\\') {
        i += 2
        continue
      }
      if (ch !== quote) {
        i++
        continue
      }
      if (text[i + 1] === quote) {
        i += 2
        continue
      }
      i++
      if (!continues) return { end: i, unterminated: false }
      const next = this.continuationQuote(i)
      if (next < 0) return { end: i, unterminated: false }
      i = next + 1
    }
  }

  /** The offset of the quote that continues a string ending at `from`, or -1. */
  private continuationQuote(from: number): number {
    const { text } = this
    let i = from
    let sawNewline = false
    for (;;) {
      const ch = text[i]
      if (ch === undefined) return -1
      if (isNewline(ch)) {
        sawNewline = true
        i++
      } else if (WHITESPACE.includes(ch)) i++
      else if (ch === '-' && text[i + 1] === '-') {
        // a comment may sit between the parts, but it has to be followed by a line break
        i = this.lineEnd(i)
        if (i >= text.length) return -1
      } else break
    }
    return sawNewline && text[i] === "'" ? i : -1
  }

  /** The offset after `$tag$` at `from`, or -1 when no dollar-quote delimiter starts there. */
  private dollarDelimiterEnd(from: number): number {
    const { text } = this
    let i = from + 1
    if (text[i] === '$') return i + 1
    if (i >= text.length || !isIdentStart(text[i]!)) return -1
    i++
    while (i < text.length && (isIdentStart(text[i]!) || isDigit(text[i]!))) i++
    return text[i] === '$' ? i + 1 : -1
  }

  private numberEnd(from: number): number {
    const { text } = this
    const digits = (i: number, accept: (c: string) => boolean): number => {
      // digit ( _? digit )*
      let j = i
      for (;;) {
        if (j < text.length && accept(text[j]!)) j++
        else if (text[j] === '_' && j > i && j + 1 < text.length && accept(text[j + 1]!)) j += 2
        else return j
      }
    }
    if (text[from] === '0') {
      const radix = (text[from + 1] ?? '').toLowerCase()
      const accept =
        radix === 'x'
          ? isHex
          : radix === 'o'
            ? (c: string) => c >= '0' && c <= '7'
            : radix === 'b'
              ? (c: string) => c === '0' || c === '1'
              : null
      if (accept !== null) {
        // 0x1F, 0o17, 0b101 and 0x_1F
        const first = text[from + 2] === '_' ? from + 3 : from + 2
        if (first < text.length && accept(text[first]!)) return digits(first, accept)
      }
    }
    let i = from
    if (text[i] !== '.') i = digits(i, isDigit)
    // "1..10" is the integer 1 followed by the .. operator
    if (text[i] === '.' && text[i + 1] !== '.') {
      i++
      i = digits(i, isDigit)
    }
    const e = text[i]
    if (e === 'e' || e === 'E') {
      let j = i + 1
      if (text[j] === '+' || text[j] === '-') j++
      if (j < text.length && isDigit(text[j]!)) i = digits(j, isDigit)
    }
    return i
  }

  private operatorEnd(from: number): number {
    const { text } = this
    let end = from
    while (end < text.length && OP_CHARS.includes(text[end]!)) {
      // a comment start ends the operator
      if (end > from && text[end] === '/' && text[end + 1] === '*') break
      if (end > from && text[end] === '-' && text[end + 1] === '-') break
      end++
    }
    let length = end - from
    const last = () => text[from + length - 1]
    if (length > 1 && (last() === '+' || last() === '-')) {
      let keeps = false
      for (let i = from; i < from + length - 1; i++) if (OP_KEEPS_SIGN.includes(text[i]!)) keeps = true
      if (!keeps) {
        do length--
        while (length > 1 && (last() === '+' || last() === '-'))
      }
    }
    return from + length
  }

  private psqlVariableEnd(from: number): number {
    const { text } = this
    const isVariableChar = (c: string) => isIdentStart(c) || isDigit(c)
    let i = from + 1
    const first = text[i]
    if (first === undefined) return -1
    if (first === "'" || first === '"') {
      i++
      const nameStart = i
      while (i < text.length && isVariableChar(text[i]!)) i++
      return i > nameStart && text[i] === first ? i + 1 : -1
    }
    if (first === '{' && text[i + 1] === '?') {
      i += 2
      const nameStart = i
      while (i < text.length && isVariableChar(text[i]!)) i++
      return i > nameStart && text[i] === '}' ? i + 1 : -1
    }
    if (!isVariableChar(first)) return -1
    while (i < text.length && isVariableChar(text[i]!)) i++
    return i
  }

  /** A backslash command runs to the next unquoted backslash or the end of the line. */
  private psqlCommandEnd(from: number): number {
    const { text } = this
    let i = from + 1
    // \\ separates commands on one line and \; separates statements sent together
    if (text[i] === '\\' || text[i] === ';') return i + 1
    const nameStart = i
    while (i < text.length && !WHITESPACE.includes(text[i]!) && text[i] !== '\\') i++
    if (WHOLE_LINE_COMMANDS.has(text.slice(nameStart, i))) return this.lineEnd(i)
    for (;;) {
      const ch = text[i]
      if (ch === undefined || isNewline(ch) || ch === '\\') break
      if (ch === "'" || ch === '"' || ch === '`') {
        // a quoted argument may hold backslashes; it cannot span lines
        i++
        while (i < text.length && text[i] !== ch && !isNewline(text[i]!)) {
          if (text[i] === '\\' && ch === "'" && i + 1 < text.length && !isNewline(text[i + 1]!)) i++
          i++
        }
        if (text[i] === ch) i++
      } else i++
    }
    // trailing blanks belong to the whitespace that follows
    while (i > nameStart && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--
    return i
  }

  /** The end of the COPY data that starts at `from`: after the line holding only \. */
  private copyDataEnd(from: number): { end: number; terminated: boolean } {
    const { text } = this
    let i = from
    while (i < text.length) {
      const stop = this.lineEnd(i)
      if (stop - i === 2 && text[i] === '\\' && text[i + 1] === '.') return { end: stop, terminated: true }
      i = stop
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2
      else if (i < text.length) i++
    }
    return { end: text.length, terminated: false }
  }
}

/** The name of a backslash command: `gset` for `\gset prefix_`, `;` for `\;`. */
export function psqlCommandName(command: string): string {
  const m = /^\\(\\|;|[^\s\\]*)/.exec(command)
  return m?.[1] ?? ''
}

/** The text after the command name, trimmed. */
export function psqlCommandArguments(command: string): string {
  return command.slice(1 + psqlCommandName(command).length).trim()
}

const SENDING_COMMANDS = new Set([
  'g',
  'gx',
  'gset',
  'gexec',
  'gdesc',
  'crosstabview',
  'watch',
  'parse',
  'sendpipeline',
])

/** Whether the command sends the statement typed so far, as a semicolon does. */
export function sendsBuffer(name: string): boolean {
  return SENDING_COMMANDS.has(name)
}
