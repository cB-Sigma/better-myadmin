/**
 * What the text of a stored CREATE statement says and no PRAGMA reports: CHECK constraints, the
 * expression of a generated column, AUTOINCREMENT, whether a reference is deferred, when a trigger
 * fires and the condition of a partial index. The text is read by its tokens and parentheses, not
 * parsed as expressions: an expression is the text between its parentheses.
 */
import { type Significant, lexSqlite, significant } from './lexer.ts'
import { unquoteSqliteName } from './quote.ts'

export interface ParsedCheck {
  name: string | null
  /** The condition, without the parentheses around it. */
  expression: string
}

export interface ParsedForeignKey {
  name: string | null
  columns: string[]
  table: string
  /** null: the parent's primary key. */
  targetColumns: string[] | null
  /** DEFERRABLE INITIALLY DEFERRED: checked when the transaction ends. */
  deferred: boolean
}

export interface ParsedColumn {
  name: string
  /** The declared type as written, pieces joined by one space; '' when there is none. */
  type: string
  primaryKey: boolean
  autoincrement: boolean
  notNull: boolean
  unique: boolean
  collation: string | null
  generated: { expression: string; stored: boolean } | null
}

export interface ParsedTable {
  schema: string | null
  name: string
  temporary: boolean
  columns: ParsedColumn[]
  /** Column and table constraints, in the order they are written. */
  checks: ParsedCheck[]
  foreignKeys: ParsedForeignKey[]
  /** The columns of a table-level PRIMARY KEY; null when there is none. */
  primaryKey: string[] | null
  autoincrement: boolean
  withoutRowid: boolean
  strict: boolean
}

const isName = (s: Significant | undefined): s is Significant =>
  s !== undefined &&
  (s.token.kind === 'word' ||
    s.token.kind === 'quoted' ||
    s.token.kind === 'bracketed' ||
    s.token.kind === 'backtick' ||
    s.token.kind === 'string')
const is = (s: Significant | undefined, text: string) => s !== undefined && s.token.text === text

/** A cursor over the tokens of one piece of a definition. */
class Cursor {
  at = 0
  readonly sig: readonly Significant[]
  readonly sql: string
  // no parameter properties: the package is read as it is by a Node that only strips types
  constructor(sig: readonly Significant[], sql: string) {
    this.sig = sig
    this.sql = sql
  }
  peek(n = 0): Significant | undefined {
    return this.sig[this.at + n]
  }
  word(n = 0): string {
    return this.sig[this.at + n]?.word ?? ''
  }
  take(...words: string[]): boolean {
    if (!words.every((w, i) => this.word(i) === w)) return false
    this.at += words.length
    return true
  }
  /** The text inside the parentheses that open here, and past them; null when none open here. */
  group(): string | null {
    const open = this.peek()
    if (open === undefined || open.token.text !== '(') return null
    let i = this.at + 1
    while (
      i < this.sig.length &&
      !((this.sig[i] as Significant).depth === open.depth && is(this.sig[i], ')'))
    )
      i++
    const close = this.sig[i]
    const text = this.sql.slice(open.token.end, close === undefined ? this.sql.length : close.token.start)
    this.at = i + 1
    return text.trim()
  }
  /** The names of a parenthesised list (`(a, "b" DESC)`): the first name of each item. */
  names(): string[] | null {
    const open = this.peek()
    if (open === undefined || open.token.text !== '(') return null
    const out: string[] = []
    let i = this.at + 1
    let first = true
    for (; i < this.sig.length; i++) {
      const s = this.sig[i] as Significant
      if (s.depth === open.depth && is(s, ')')) break
      if (s.depth !== open.depth + 1) continue
      if (is(s, ',')) first = true
      else if (first && isName(s)) {
        out.push(unquoteSqliteName(s.token.text))
        first = false
      }
    }
    this.at = i + 1
    return out
  }
  done(): boolean {
    return this.at >= this.sig.length
  }
}

function conflictClause(c: Cursor): void {
  if (c.take('on', 'conflict')) c.at++
}

function references(c: Cursor): Omit<ParsedForeignKey, 'name' | 'columns'> | null {
  if (!c.take('references')) return null
  const table = c.peek()
  if (!isName(table)) return null
  c.at++
  const targetColumns = c.names()
  let deferred = false
  for (;;) {
    if (c.take('on')) {
      // ON DELETE|UPDATE followed by SET NULL, SET DEFAULT, CASCADE, RESTRICT or NO ACTION
      c.at++
      if (c.take('set') || c.take('no')) c.at++
      else c.at++
    } else if (c.take('match')) c.at++
    else if (c.take('not', 'deferrable') || c.take('deferrable')) {
      const not = c.word(-2) === 'not'
      if (c.take('initially')) {
        if (c.take('deferred')) deferred = !not
        else c.at++
      }
    } else break
  }
  return { table: unquoteSqliteName(table.token.text), targetColumns, deferred }
}

const COLUMN_CONSTRAINT = new Set([
  'constraint',
  'primary',
  'not',
  'null',
  'unique',
  'check',
  'default',
  'collate',
  'references',
  'generated',
  'as',
])

function column(c: Cursor, table: ParsedTable): void {
  const name = c.peek()
  if (!isName(name)) return
  c.at++
  const typeFrom = c.at
  while (!c.done() && !(c.peek()?.depth === name.depth && COLUMN_CONSTRAINT.has(c.word()))) c.at++
  const type = c.sig
    .slice(typeFrom, c.at)
    .map((s) => s.token.text)
    .join(' ')
    .replace(/ ?([(),]) ?/g, '$1')
    .replace(/,/g, ', ')
  const col: ParsedColumn = {
    name: unquoteSqliteName(name.token.text),
    type,
    primaryKey: false,
    autoincrement: false,
    notNull: false,
    unique: false,
    collation: null,
    generated: null,
  }
  table.columns.push(col)
  let constraint: string | null = null
  while (!c.done()) {
    if (c.take('constraint')) {
      const n = c.peek()
      constraint = isName(n) ? unquoteSqliteName(n.token.text) : null
      c.at++
      continue
    }
    if (c.take('primary', 'key')) {
      col.primaryKey = true
      if (!c.take('asc')) c.take('desc')
      conflictClause(c)
      if (c.take('autoincrement')) {
        col.autoincrement = true
        table.autoincrement = true
      }
    } else if (c.take('not', 'null')) {
      col.notNull = true
      conflictClause(c)
    } else if (c.take('null')) conflictClause(c)
    else if (c.take('unique')) {
      col.unique = true
      conflictClause(c)
    } else if (c.take('check')) {
      const expression = c.group()
      if (expression !== null) table.checks.push({ name: constraint, expression })
    } else if (c.take('default')) {
      if (c.group() === null) {
        if (is(c.peek(), '+') || is(c.peek(), '-')) c.at++
        c.at++
      }
    } else if (c.take('collate')) {
      const n = c.peek()
      col.collation = isName(n) ? unquoteSqliteName(n.token.text) : null
      c.at++
    } else if (c.word() === 'references') {
      const fk = references(c)
      if (fk !== null) table.foreignKeys.push({ name: constraint, columns: [col.name], ...fk })
    } else if (c.take('generated', 'always', 'as') || c.take('as')) {
      const expression = c.group()
      const stored = c.take('stored')
      if (!stored) c.take('virtual')
      if (expression !== null) col.generated = { expression, stored }
    } else {
      c.at++
      continue
    }
    constraint = null
  }
}

function tableConstraint(c: Cursor, table: ParsedTable): void {
  let name: string | null = null
  if (c.take('constraint')) {
    const n = c.peek()
    name = isName(n) ? unquoteSqliteName(n.token.text) : null
    c.at++
  }
  if (c.take('primary', 'key')) {
    const open = c.peek()
    const inside = open === undefined ? [] : c.sig.slice(c.at).filter((s) => s.depth === open.depth + 1)
    if (inside.some((s) => s.word === 'autoincrement')) table.autoincrement = true
    table.primaryKey = c.names()
  } else if (c.take('unique')) c.names()
  else if (c.take('check')) {
    const expression = c.group()
    if (expression !== null) table.checks.push({ name, expression })
  } else if (c.take('foreign', 'key')) {
    const columns = c.names() ?? []
    const fk = references(c)
    if (fk !== null) table.foreignKeys.push({ name, columns, ...fk })
  }
}

const TABLE_CONSTRAINT = new Set(['constraint', 'primary', 'unique', 'check', 'foreign'])

/**
 * The definition of a table from its CREATE TABLE statement; null when the text is not one, or is
 * a CREATE TABLE … AS, or a virtual table.
 */
export function parseCreateTable(sql: string): ParsedTable | null {
  const sig = significant(lexSqlite(sql))
  const c = new Cursor(sig, sql)
  if (!c.take('create')) return null
  const temporary = c.take('temp') || c.take('temporary')
  if (!c.take('table')) return null
  c.take('if', 'not', 'exists')
  const first = c.peek()
  if (!isName(first)) return null
  c.at++
  let schema: string | null = null
  let name = unquoteSqliteName(first.token.text)
  if (is(c.peek(), '.')) {
    const second = c.peek(1)
    if (!isName(second)) return null
    schema = name
    name = unquoteSqliteName(second.token.text)
    c.at += 2
  }
  const open = c.peek()
  if (open === undefined || open.token.text !== '(' || open.depth !== 0) return null
  const table: ParsedTable = {
    schema,
    name,
    temporary,
    columns: [],
    checks: [],
    foreignKeys: [],
    primaryKey: null,
    autoincrement: false,
    withoutRowid: false,
    strict: false,
  }
  // the items between the outer parentheses, cut at its commas
  let i = c.at + 1
  let from = i
  const piece = (to: number) => {
    const part = new Cursor(sig.slice(from, to), sql)
    if (part.done()) return
    if (part.peek()?.token.kind === 'word' && TABLE_CONSTRAINT.has(part.word())) tableConstraint(part, table)
    else column(part, table)
  }
  for (; i < sig.length; i++) {
    const s = sig[i] as Significant
    if (s.depth === 0 && is(s, ')')) break
    if (s.depth === 1 && is(s, ',')) {
      piece(i)
      from = i + 1
    }
  }
  piece(i)
  const options = sig.slice(i + 1).map((s) => s.word)
  table.strict = options.includes('strict')
  table.withoutRowid = options.some((w, k) => w === 'without' && options[k + 1] === 'rowid')
  return table
}

export interface ParsedTrigger {
  name: string
  /** 'before' when the statement names no time. */
  timing: 'before' | 'after' | 'instead of'
  event: 'insert' | 'update' | 'delete'
  /** UPDATE OF these columns; null for any column and for the other events. */
  columns: string[] | null
  table: string
}

/** When a trigger fires, from its CREATE TRIGGER statement; null when the text is not one. */
export function parseTriggerHead(sql: string): ParsedTrigger | null {
  const c = new Cursor(significant(lexSqlite(sql)), sql)
  if (!c.take('create')) return null
  if (!c.take('temp')) c.take('temporary')
  if (!c.take('trigger')) return null
  c.take('if', 'not', 'exists')
  let nameToken = c.peek()
  if (!isName(nameToken)) return null
  c.at++
  if (is(c.peek(), '.')) {
    nameToken = c.peek(1)
    if (!isName(nameToken)) return null
    c.at += 2
  }
  let timing: ParsedTrigger['timing'] = 'before'
  if (c.take('after')) timing = 'after'
  else if (c.take('instead', 'of')) timing = 'instead of'
  else c.take('before')
  const event = c.word()
  if (event !== 'insert' && event !== 'update' && event !== 'delete') return null
  c.at++
  let columns: string[] | null = null
  if (event === 'update' && c.take('of')) {
    columns = []
    while (isName(c.peek()) && c.word() !== 'on') {
      columns.push(unquoteSqliteName((c.peek() as Significant).token.text))
      c.at++
      if (is(c.peek(), ',')) c.at++
    }
  }
  if (!c.take('on')) return null
  let table = c.peek()
  if (!isName(table)) return null
  if (is(c.peek(1), '.')) table = c.peek(2)
  if (!isName(table)) return null
  return {
    name: unquoteSqliteName(nameToken.token.text),
    timing,
    event,
    columns,
    table: unquoteSqliteName(table.token.text),
  }
}

/** The condition of a partial index, from its CREATE INDEX statement; null when it has none. */
export function indexCondition(sql: string): string | null {
  const sig = significant(lexSqlite(sql))
  if (sig[0]?.word !== 'create') return null
  const where = sig.find((s) => s.depth === 0 && s.word === 'where')
  return where === undefined ? null : sql.slice(where.token.end).replace(/;\s*$/, '').trim()
}

/**
 * The terms of an index as written in its CREATE INDEX statement, one per indexed column or
 * expression (`lower(email)`, `a COLLATE NOCASE DESC`); null when the text is not one.
 */
export function indexTerms(sql: string): string[] | null {
  const sig = significant(lexSqlite(sql))
  if (sig[0]?.word !== 'create') return null
  const on = sig.findIndex((s) => s.depth === 0 && s.word === 'on')
  if (on === -1) return null
  const open = sig.findIndex((s, i) => i > on && s.depth === 0 && is(s, '('))
  if (open === -1) return null
  const terms: string[] = []
  let start = sig[open]?.token.end ?? 0
  for (let i = open + 1; i < sig.length; i++) {
    const s = sig[i] as Significant
    if (s.depth === 1 && is(s, ',')) {
      terms.push(sql.slice(start, s.token.start).trim())
      start = s.token.end
    } else if (s.depth === 0 && is(s, ')')) {
      terms.push(sql.slice(start, s.token.start).trim())
      return terms
    }
  }
  return null
}
