/**
 * Splits a script into the statements a client would send one at a time, the way psql does:
 * semicolons inside strings, dollar quotes, comments, parentheses and `BEGIN ATOMIC … END` function
 * bodies do not end a statement; backslash commands and the data lines of `COPY … FROM stdin` are
 * returned as items of their own. pg_dump's plain output is such a script.
 */
import {
  type LexOptions,
  PgLexer,
  type Token,
  psqlCommandArguments,
  psqlCommandName,
  sendsBuffer,
} from './lexer.ts'

export interface SqlStatement {
  kind: 'sql'
  /** The statement without its terminator, from its first token (a leading comment included). */
  text: string
  /** offset of the first token, comments included */
  start: number
  /** offset of the first token that is not a comment */
  bodyStart: number
  /** offset after the last token that is not a comment; the terminator is not included */
  end: number
  /** 1-based position of `bodyStart` */
  line: number
  column: number
  /** `;`, a psql command that sends the statement (`\g`, `\gset`, `\;` …), or the end of the input */
  terminator: ';' | 'psql' | 'eof'
  /** the command, when `terminator` is 'psql' */
  terminatorCommand?: string
  /** offset after the terminator */
  terminatorEnd: number
  /** Set when a string, comment or quoted identifier in the statement is not closed. */
  unterminated?: true
}

export interface PsqlCommand {
  kind: 'psql'
  /** `connect` for `\connect db` */
  name: string
  /** the rest of the command, trimmed */
  args: string
  text: string
  start: number
  end: number
  line: number
  column: number
}

export interface CopyData {
  kind: 'copyData'
  /** the data lines, without the `\.` line */
  text: string
  start: number
  /** offset after the `\.` marker, or the end of the input */
  end: number
  line: number
  column: number
  /** false when the input ends before a `\.` line */
  terminated: boolean
}

export type ScriptItem = SqlStatement | PsqlCommand | CopyData

const isTrivia = (t: Token) =>
  t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment'

/** Every item of the script in order: statements, psql commands and COPY data blocks. */
export function splitScript(text: string, options: LexOptions = {}): ScriptItem[] {
  const lexer = new PgLexer(text, options)
  const items: ScriptItem[] = []

  // the statement being collected
  let start = -1
  let body: Token | null = null
  let end = -1
  let unterminated = false
  /** source ranges of the statement, when psql commands interrupt it */
  let holes: Array<[number, number]> = []
  let parens = 0
  let words: string[] = []
  let previousWord = ''
  let routineBody = 0

  const reset = () => {
    start = -1
    body = null
    end = -1
    unterminated = false
    holes = []
    parens = 0
    words = []
    previousWord = ''
    routineBody = 0
  }
  const emit = (terminator: SqlStatement['terminator'], terminatorEnd: number, command?: string) => {
    if (body !== null) {
      let sql = ''
      let from = start
      for (const [holeStart, holeEnd] of holes) {
        if (holeStart >= end) break
        sql += text.slice(from, holeStart)
        from = holeEnd
      }
      sql += text.slice(from, end)
      const statement: SqlStatement = {
        kind: 'sql',
        text: sql,
        start,
        bodyStart: body.start,
        end,
        line: body.line,
        column: body.column,
        terminator,
        terminatorEnd,
      }
      if (command !== undefined) statement.terminatorCommand = command
      if (unterminated) statement.unterminated = true
      items.push(statement)
    }
    reset()
  }

  for (let t = lexer.next(); t !== null; t = lexer.next()) {
    if (t.kind === 'whitespace') continue
    if (t.kind === 'copyData') {
      // a comment before the data does not start the next statement
      if (body === null) reset()
      const terminated = t.unterminated !== true
      const data = terminated ? t.text.slice(0, t.text.length - 2) : t.text
      items.push({
        kind: 'copyData',
        text: data,
        start: t.start,
        end: t.end,
        line: t.line,
        column: t.column,
        terminated,
      })
      continue
    }
    if (t.kind === 'psqlCommand') {
      const name = psqlCommandName(t.text)
      if (body !== null && (sendsBuffer(name) || name === ';')) {
        emit('psql', t.end, t.text)
        continue
      }
      if (name === 'r' || name === 'reset' || body === null) reset()
      else holes.push([t.start, t.end])
      // \\ only separates commands on a line and \; with nothing typed sends nothing
      if (name !== '\\' && name !== ';') {
        items.push({
          kind: 'psql',
          name,
          args: psqlCommandArguments(t.text),
          text: t.text,
          start: t.start,
          end: t.end,
          line: t.line,
          column: t.column,
        })
      }
      continue
    }
    if (t.unterminated) unterminated = true
    if (isTrivia(t)) {
      if (start < 0) start = t.start
      continue
    }
    if (t.kind === 'punctuation') {
      if (t.text === '(') parens++
      else if (t.text === ')') parens = Math.max(0, parens - 1)
      else if (t.text === ';' && parens === 0 && routineBody === 0) {
        emit(';', t.end)
        continue
      }
    }
    if (start < 0) start = t.start
    if (body === null) body = t
    end = t.end

    // BEGIN ATOMIC … END in CREATE FUNCTION / PROCEDURE holds whole statements
    if (t.kind === 'keyword' || t.kind === 'identifier') {
      const word = t.text.toLowerCase()
      if (words.length < 4) words.push(word)
      if (routineBody > 0) {
        if (word === 'case') routineBody++
        else if (word === 'end') routineBody--
      } else if (word === 'atomic' && previousWord === 'begin' && parens === 0 && createsRoutine(words)) {
        routineBody = 1
      }
      previousWord = word
    } else previousWord = ''
  }
  emit('eof', text.length)
  return items
}

function createsRoutine(words: string[]): boolean {
  if (words[0] !== 'create') return false
  const kind = words[1] === 'or' && words[2] === 'replace' ? words[3] : words[1]
  return kind === 'function' || kind === 'procedure'
}

/** The SQL statements of the script, in order (psql commands and COPY data left out). */
export function split(text: string, options: LexOptions = {}): SqlStatement[] {
  return splitScript(text, options).filter((item): item is SqlStatement => item.kind === 'sql')
}
