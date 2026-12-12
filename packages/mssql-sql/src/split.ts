/**
 * Cuts a script into the batches a client sends one at a time, the way sqlcmd does. `GO` is not
 * T-SQL: it is the client's word for "send what was typed", alone on a line, optionally followed
 * by how many times to run the batch and by a `--` comment. A `GO` line inside a string, a quoted
 * or bracketed name or a block comment is text of the batch.
 *
 * Checked against what sqlcmd sends (test/differential.test.ts), down to its odd corner: a `GO`
 * that follows one block comment which began at the start of a line is a separator too. The
 * differences, each on purpose:
 * - sqlcmd does not nest block comments and the server does: a `GO` line inside a nested comment
 *   is a separator for sqlcmd and text of the batch here, which is how the server reads it;
 * - sqlcmd stops at a `GO` line it cannot read (`GO x`, `GO 1 2`, `GO +2`, `GO` and a block comment); here
 *   the line stays in the batch and the server reports it;
 * - sqlcmd's own commands (`:r`, `:setvar`, `!!`, `EXIT`, `QUIT`, …) and `$(variables)` are not
 *   read: they are of that program, not of the language.
 */
import { type Token, TsqlLexer, isTrivia } from './lexer.ts'

export interface Batch {
  /** The batch from its first token to its last, comments included; `script.slice(start, end)`. */
  text: string
  start: number
  end: number
  /** 1-based line of `start` in the script: a line the server reports counts from here. */
  line: number
  /** How many times the batch runs: 1, or the count of `GO n` (0: it is not run). */
  repeat: number
  /** What ended it: a `GO` line, or the end of the script. */
  terminator: 'go' | 'eof'
  /** Offset after the `GO` line's last character (its line break not included), or the script's length. */
  terminatorEnd: number
  /** A string, comment or quoted name in the batch is not closed. */
  unterminated?: true
}

/** The largest count `GO n` takes, as sqlcmd (a 32-bit integer). */
const MAX_REPEAT = 2147483647

/**
 * If `tokens[i]` is the `GO` of a separator line, the count and the index of the line's last token.
 * The caller has checked that only whitespace precedes it on its line.
 */
function goLine(tokens: readonly Token[], i: number): { repeat: number; last: number } | null {
  const go = tokens[i] as Token
  if (go.kind !== 'word' || go.text.toLowerCase() !== 'go') return null
  let repeat = 1
  let counted = false
  let last = i
  for (let j = i + 1; j < tokens.length; j++) {
    const t = tokens[j] as Token
    if (t.kind === 'whitespace') {
      const nl = t.text.search(/[\r\n]/)
      if (nl >= 0) return { repeat, last }
      last = j
      continue
    }
    if (t.kind === 'lineComment') return { repeat, last: j }
    // the count follows white space; `GO2` is a name
    if (
      t.kind === 'number' &&
      !counted &&
      /^[0-9]+$/.test(t.text) &&
      (tokens[j - 1] as Token).kind === 'whitespace'
    ) {
      const n = Number(t.text)
      if (n > MAX_REPEAT) return null
      repeat = n
      counted = true
      last = j
      continue
    }
    return null
  }
  return { repeat, last }
}

/** Every batch of the script in order. A batch of white space alone is left out; one of comments alone is kept only by `keepComments`. */
export function splitBatches(script: string, options: { keepComments?: boolean } = {}): Batch[] {
  const lexer = new TsqlLexer(script)
  const tokens: Token[] = []
  for (let t = lexer.next(); t !== null; t = lexer.next()) tokens.push(t)

  const out: Batch[] = []
  let first: Token | null = null
  let last: Token | null = null
  let body = false
  let unterminated = false
  const emit = (terminator: Batch['terminator'], repeat: number, terminatorEnd: number) => {
    if (first !== null && last !== null && (body || options.keepComments === true)) {
      const batch: Batch = {
        text: script.slice(first.start, last.end),
        start: first.start,
        end: last.end,
        line: first.line,
        repeat,
        terminator,
        terminatorEnd,
      }
      if (unterminated) batch.unterminated = true
      out.push(batch)
    }
    first = null
    last = null
    body = false
    unterminated = false
  }

  /**
   * Where a `GO` may stand: `fresh` after nothing but white space since the last line break (or the
   * start), `comment` after one block comment that began at the start of a line (sqlcmd takes a
   * `GO` there too), false anywhere else.
   */
  let lineStart: 'fresh' | 'comment' | false = 'fresh'
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token
    if (t.kind === 'whitespace') {
      if (/[\r\n]/.test(t.text)) lineStart = 'fresh'
      continue
    }
    if (lineStart !== false) {
      const go = goLine(tokens, i)
      if (go !== null) {
        const end = (tokens[go.last] as Token).end
        emit('go', go.repeat, end)
        i = go.last
        // the rest of the line is the separator's; the next token starts a line
        continue
      }
    }
    const before = t.start === 0 ? '\n' : script.charAt(t.start - 1)
    lineStart =
      t.kind === 'blockComment' && lineStart === 'fresh' && (before === '\n' || before === '\r')
        ? 'comment'
        : false
    if (t.unterminated) unterminated = true
    first ??= t
    last = t
    if (!isTrivia(t)) body = true
  }
  emit('eof', 1, script.length)
  return out
}
