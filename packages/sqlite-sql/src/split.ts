/**
 * A script cut into its statements, and whether a text is a complete set of statements, both by
 * the rules of SQLite's `sqlite3_complete` (complete.c, public domain): a statement ends at a
 * semicolon outside strings, names and comments, except that a CREATE TRIGGER ends at the
 * semicolon after the END that follows a semicolon, because the statements of its body end with
 * semicolons too.
 */
import { type Token, isSqliteTrivia, lexSqlite } from './lexer.ts'

export interface Statement {
  /** The statement without its closing semicolon. */
  text: string
  /** Offsets in the script, in UTF-16 code units: `script.slice(start, end) === text`. */
  start: number
  end: number
}

const SEMI = 0
const WS = 1
const OTHER = 2
const EXPLAIN = 3
const CREATE = 4
const TEMP = 5
const TRIGGER = 6
const END = 7

/**
 * States: 0 nothing seen, 1 between statements, 2 in a statement, 3 after EXPLAIN, 4 after CREATE,
 * 5 in a trigger, 6 after a semicolon in a trigger, 7 after the END that followed it.
 */
const TRANSITIONS: readonly (readonly number[])[] = [
  /*           SEMI WS OTHER EXPLAIN CREATE TEMP TRIGGER END */
  /* 0 */ [1, 0, 2, 3, 4, 2, 2, 2],
  /* 1 */ [1, 1, 2, 3, 4, 2, 2, 2],
  /* 2 */ [1, 2, 2, 2, 2, 2, 2, 2],
  /* 3 */ [1, 3, 3, 2, 4, 2, 2, 2],
  /* 4 */ [1, 4, 2, 2, 2, 4, 5, 2],
  /* 5 */ [6, 5, 5, 5, 5, 5, 5, 5],
  /* 6 */ [6, 6, 5, 5, 5, 5, 5, 7],
  /* 7 */ [1, 7, 5, 5, 5, 5, 5, 5],
]

const WORDS: Readonly<Record<string, number>> = {
  create: CREATE,
  trigger: TRIGGER,
  temp: TEMP,
  temporary: TEMP,
  end: END,
  explain: EXPLAIN,
}

function classOf(t: Token): number {
  if (isSqliteTrivia(t)) return WS
  if (t.kind === 'punctuation' && t.text === ';') return SEMI
  if (t.kind === 'word') return WORDS[t.text.toLowerCase()] ?? OTHER
  return OTHER
}

/** The statements of a script in order; a piece that holds only whitespace and comments is left out. */
export function splitStatements(script: string): Statement[] {
  const out: Statement[] = []
  let state = 1
  /** Where the piece being read starts (its first token that is not whitespace), and where its last word ends. */
  let start = -1
  let end = -1
  let content = false
  const emit = () => {
    if (content) out.push({ text: script.slice(start, end), start, end })
    start = -1
    content = false
  }
  for (const t of lexSqlite(script)) {
    const cls = classOf(t)
    const next = (TRANSITIONS[state] as readonly number[])[cls] as number
    if (cls === SEMI && next === 1) {
      emit()
    } else if (t.kind !== 'whitespace') {
      if (start < 0) start = t.start
      if (cls !== WS) {
        content = true
        end = t.end
      }
    }
    state = next
  }
  emit()
  return out
}

/**
 * Whether the text ends where a statement ends: what `sqlite3_complete` answers, and what the
 * sqlite3 shell asks before it runs what was typed. An empty text is not complete.
 */
export function isComplete(script: string): boolean {
  let state = 0
  for (const t of lexSqlite(script)) {
    // what is not closed is not complete; the parser, unlike this check, ends a comment with the input
    if (t.unterminated === true) return false
    if (t.kind === 'blockComment' && (t.text.length < 4 || !t.text.endsWith('*/'))) return false
    state = (TRANSITIONS[state] as readonly number[])[classOf(t)] as number
  }
  return state === 1
}
