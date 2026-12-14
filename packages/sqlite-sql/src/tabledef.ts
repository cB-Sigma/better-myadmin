/**
 * A stored CREATE TABLE statement as the pieces a changed table is written from: every column and
 * every table constraint with its text exactly as written, and beside it what the text says. A
 * piece nothing changes is written back as it was (its spelling, its comments inside, clauses this
 * reader does not know); a piece that changes has only the changed clause rewritten.
 *
 * Like table.ts, the text is read by its tokens and parentheses, not parsed as expressions.
 */
import { type Significant, lexSqlite, significant } from './lexer.ts'
import { quoteSqliteName, unquoteSqliteName } from './quote.ts'

/** What a reference does to the referencing rows, as SQLite's words in upper case. */
export type ReferenceAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT'
export const REFERENCE_ACTIONS: readonly ReferenceAction[] = [
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
]

export interface ReferenceClause {
  table: string
  /** null: the parent's primary key. */
  columns: string[] | null
  onUpdate: ReferenceAction
  onDelete: ReferenceAction
  /** '': checked with each statement; 'deferrable': may be deferred; 'deferred': checked at commit. */
  deferrable: '' | 'deferrable' | 'deferred'
  /** The name after MATCH, which SQLite reads and ignores. */
  match: string | null
}

export type ColumnClause = {
  /** The name of `CONSTRAINT name` before the clause. */
  name: string | null
  /** The clause as written, with its `CONSTRAINT name`. */
  text: string
} & (
  | { kind: 'primary'; descending: boolean; autoincrement: boolean }
  | { kind: 'notnull' | 'null' | 'unique' | 'other' }
  | { kind: 'check'; expression: string }
  /** The value as written: a constant, or an expression in its parentheses. */
  | { kind: 'default'; value: string }
  | { kind: 'collate'; collation: string }
  | { kind: 'references'; references: ReferenceClause }
  | { kind: 'generated'; expression: string; stored: boolean }
)

export interface TableColumn {
  name: string
  /** The declared type as written; '' when there is none. */
  type: string
  clauses: ColumnClause[]
  /** The whole definition as written. */
  text: string
}

export interface TableConstraint {
  name: string | null
  type: 'primary' | 'unique' | 'check' | 'foreign' | 'other'
  /** The constraint as written, with its `CONSTRAINT name`. */
  text: string
  /** The constraint without `CONSTRAINT name`. */
  body: string
  /** The columns of a key or of a reference: the first name of each term. */
  columns: string[]
  /** The condition of a CHECK. */
  expression: string | null
  references: ReferenceClause | null
  /** A table-level PRIMARY KEY (col AUTOINCREMENT). */
  autoincrement: boolean
}

export interface TableDefinition {
  schema: string | null
  name: string
  temporary: boolean
  columns: TableColumn[]
  constraints: TableConstraint[]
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
  get done(): boolean {
    return this.at >= this.sig.length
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
  name(): string | null {
    const n = this.peek()
    if (!isName(n)) return null
    this.at++
    return unquoteSqliteName(n.token.text)
  }
  /** The index of the parenthesis that closes the one opening here. */
  #close(): number {
    const open = this.peek() as Significant
    let i = this.at + 1
    while (
      i < this.sig.length &&
      !((this.sig[i] as Significant).depth === open.depth && is(this.sig[i], ')'))
    )
      i++
    return i
  }
  /** The text inside the parentheses that open here, and past them; null when none open here. */
  group(): string | null {
    const open = this.peek()
    if (open === undefined || open.token.text !== '(') return null
    const i = this.#close()
    const close = this.sig[i]
    const text = this.sql.slice(open.token.end, close === undefined ? this.sql.length : close.token.start)
    this.at = i + 1
    return text.trim()
  }
  /** The names of a parenthesised list (`(a, "b" DESC)`): the first name of each item. */
  names(): string[] | null {
    const open = this.peek()
    if (open === undefined || open.token.text !== '(') return null
    const end = this.#close()
    const out: string[] = []
    let first = true
    for (let i = this.at + 1; i < end; i++) {
      const s = this.sig[i] as Significant
      if (s.depth !== open.depth + 1) continue
      if (is(s, ',')) first = true
      else if (first) {
        if (isName(s)) out.push(unquoteSqliteName(s.token.text))
        first = false
      }
    }
    this.at = end + 1
    return out
  }
  /** The text of the tokens from index `from` up to the cursor. */
  since(from: number): string {
    const a = this.sig[from]
    const b = this.sig[Math.min(this.at, this.sig.length) - 1]
    return a === undefined || b === undefined || this.at <= from
      ? ''
      : this.sql.slice(a.token.start, b.token.end)
  }
}

function conflictClause(c: Cursor): void {
  if (c.take('on', 'conflict')) c.at++
}

function action(c: Cursor): ReferenceAction {
  if (c.take('set', 'null')) return 'SET NULL'
  if (c.take('set', 'default')) return 'SET DEFAULT'
  if (c.take('cascade')) return 'CASCADE'
  if (c.take('restrict')) return 'RESTRICT'
  if (!c.take('no', 'action')) c.at++
  return 'NO ACTION'
}

function references(c: Cursor): ReferenceClause | null {
  if (!c.take('references')) return null
  const table = c.name()
  if (table === null) return null
  const out: ReferenceClause = {
    table,
    columns: c.names(),
    onUpdate: 'NO ACTION',
    onDelete: 'NO ACTION',
    deferrable: '',
    match: null,
  }
  for (;;) {
    if (c.take('on', 'delete')) out.onDelete = action(c)
    else if (c.take('on', 'update')) out.onUpdate = action(c)
    else if (c.take('match')) out.match = c.name()
    else if (c.take('not', 'deferrable')) {
      if (c.take('initially')) c.at++
    } else if (c.take('deferrable')) {
      out.deferrable = 'deferrable'
      if (c.take('initially')) {
        if (c.take('deferred')) out.deferrable = 'deferred'
        else c.at++
      }
    } else break
  }
  return out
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

function column(c: Cursor): TableColumn | null {
  const first = c.peek()
  const name = c.name()
  if (name === null || first === undefined) return null
  const typeFrom = c.at
  while (!c.done && !(c.peek()?.depth === first.depth && COLUMN_CONSTRAINT.has(c.word()))) c.at++
  const type = c.since(typeFrom).trim()
  const clauses: ColumnClause[] = []
  while (!c.done) {
    const from = c.at
    let constraint: string | null = null
    if (c.take('constraint')) constraint = c.name()
    let clause: ColumnClause | null = null
    const made = (rest: object): ColumnClause =>
      ({ name: constraint, text: c.since(from), ...rest }) as ColumnClause
    if (c.take('primary', 'key')) {
      const descending = c.take('desc')
      if (!descending) c.take('asc')
      conflictClause(c)
      const autoincrement = c.take('autoincrement')
      clause = made({ kind: 'primary', descending, autoincrement })
    } else if (c.take('not', 'null')) {
      conflictClause(c)
      clause = made({ kind: 'notnull' })
    } else if (c.take('null')) {
      conflictClause(c)
      clause = made({ kind: 'null' })
    } else if (c.take('unique')) {
      conflictClause(c)
      clause = made({ kind: 'unique' })
    } else if (c.take('check')) {
      const expression = c.group() ?? ''
      clause = made({ kind: 'check', expression })
    } else if (c.take('default')) {
      const valueFrom = c.at
      if (c.group() === null) {
        if (is(c.peek(), '+') || is(c.peek(), '-')) c.at++
        c.at++
      }
      clause = made({ kind: 'default', value: c.since(valueFrom) })
    } else if (c.take('collate')) {
      const collation = c.name() ?? ''
      clause = made({ kind: 'collate', collation })
    } else if (c.word() === 'references') {
      const r = references(c)
      if (r === null) c.at++
      clause = made(r === null ? { kind: 'other' } : { kind: 'references', references: r })
    } else if (c.take('generated', 'always', 'as') || c.take('as')) {
      const expression = c.group() ?? ''
      const stored = c.take('stored')
      if (!stored) c.take('virtual')
      clause = made({ kind: 'generated', expression, stored })
    } else {
      // words this reader does not know: kept with what follows up to the next clause
      c.at = from + 1
      while (!c.done && !(c.peek()?.depth === first.depth && COLUMN_CONSTRAINT.has(c.word()))) c.at++
      clause = { name: null, text: c.since(from), kind: 'other' }
    }
    clauses.push(clause)
  }
  return { name, type, clauses, text: c.since(0) }
}

function tableConstraint(c: Cursor): TableConstraint {
  let name: string | null = null
  if (c.take('constraint')) name = c.name()
  const bodyFrom = c.at
  const out: TableConstraint = {
    name,
    type: 'other',
    text: '',
    body: '',
    columns: [],
    expression: null,
    references: null,
    autoincrement: false,
  }
  if (c.take('primary', 'key')) {
    out.type = 'primary'
    const open = c.peek()
    const inside = open === undefined ? [] : c.sig.slice(c.at).filter((s) => s.depth === open.depth + 1)
    out.autoincrement = inside.some((s) => s.word === 'autoincrement')
    out.columns = c.names() ?? []
  } else if (c.take('unique')) {
    out.type = 'unique'
    out.columns = c.names() ?? []
  } else if (c.take('check')) {
    out.type = 'check'
    out.expression = c.group() ?? ''
  } else if (c.take('foreign', 'key')) {
    out.columns = c.names() ?? []
    out.references = references(c)
    if (out.references !== null) out.type = 'foreign'
  }
  c.at = c.sig.length
  out.text = c.since(0)
  out.body = c.since(bodyFrom)
  return out
}

const TABLE_CONSTRAINT = new Set(['constraint', 'primary', 'unique', 'check', 'foreign'])

/**
 * The definition of a table from its CREATE TABLE statement; null when the text is not one, or is
 * a CREATE TABLE … AS, or a virtual table.
 */
export function readTableDefinition(sql: string): TableDefinition | null {
  const sig = significant(lexSqlite(sql))
  const c = new Cursor(sig, sql)
  if (!c.take('create')) return null
  const temporary = c.take('temp') || c.take('temporary')
  if (!c.take('table')) return null
  c.take('if', 'not', 'exists')
  let name = c.name()
  if (name === null) return null
  let schema: string | null = null
  if (is(c.peek(), '.')) {
    c.at++
    schema = name
    name = c.name()
    if (name === null) return null
  }
  const open = c.peek()
  if (open === undefined || open.token.text !== '(' || open.depth !== 0) return null
  const table: TableDefinition = {
    schema,
    name,
    temporary,
    columns: [],
    constraints: [],
    withoutRowid: false,
    strict: false,
  }
  let i = c.at + 1
  let from = i
  let bad = false
  const piece = (to: number) => {
    const part = new Cursor(sig.slice(from, to), sql)
    if (part.done) {
      bad = true
      return
    }
    // a column may be named like a constraint keyword only when quoted: a bare word starts a constraint
    if (part.peek()?.token.kind === 'word' && TABLE_CONSTRAINT.has(part.word()))
      table.constraints.push(tableConstraint(part))
    else {
      const col = column(part)
      if (col === null) bad = true
      else table.columns.push(col)
    }
  }
  let closed = false
  for (; i < sig.length; i++) {
    const s = sig[i] as Significant
    if (s.depth === 0 && is(s, ')')) {
      closed = true
      break
    }
    if (s.depth === 1 && is(s, ',')) {
      piece(i)
      from = i + 1
    }
  }
  piece(i)
  if (bad || !closed || table.columns.length === 0) return null
  const options = sig.slice(i + 1).map((s) => s.word)
  table.strict = options.includes('strict')
  table.withoutRowid = options.some((w, k) => w === 'without' && options[k + 1] === 'rowid')
  return table
}

/** The words of a reference after the columns it is on: `REFERENCES "t" ("a") ON DELETE CASCADE`. */
export function writeReference(r: ReferenceClause): string {
  const words = [`REFERENCES ${quoteSqliteName(r.table)}`]
  if (r.columns !== null && r.columns.length > 0) words.push(`(${r.columns.map(quoteSqliteName).join(', ')})`)
  if (r.match !== null) words.push(`MATCH ${r.match}`)
  if (r.onUpdate !== 'NO ACTION') words.push(`ON UPDATE ${r.onUpdate}`)
  if (r.onDelete !== 'NO ACTION') words.push(`ON DELETE ${r.onDelete}`)
  if (r.deferrable === 'deferrable') words.push('DEFERRABLE')
  if (r.deferrable === 'deferred') words.push('DEFERRABLE INITIALLY DEFERRED')
  return words.join(' ')
}

/**
 * A CREATE TABLE statement from pieces: the qualified name as it is to be written, the text of
 * each column and table constraint, and the table options.
 */
export function writeCreateTable(
  qualified: string,
  pieces: readonly string[],
  options: { withoutRowid: boolean; strict: boolean },
): string {
  const tail = [options.withoutRowid ? 'WITHOUT ROWID' : '', options.strict ? 'STRICT' : ''].filter(
    (w) => w !== '',
  )
  return `CREATE TABLE ${qualified} (\n  ${pieces.join(',\n  ')}\n)${tail.length > 0 ? ` ${tail.join(', ')}` : ''}`
}

/** A constraint of a table as an object of its own: one written for the table, or a reference written with a column. */
export interface ConstraintEntry {
  /** The name it was given, or the one made for it (`given` false): a constraint needs none in SQLite. */
  name: string
  given: boolean
  type: TableConstraint['type']
  /** The constraint as a table constraint, without `CONSTRAINT name`. */
  definition: string
  columns: string[]
  references: ReferenceClause | null
  expression: string | null
  /** Where it is written: the index of the table constraint, or of the column and its clause. */
  at: { constraint: number } | { column: number; clause: number }
}

/**
 * The constraints of a definition that are objects of their own, each under a name: its own, or
 * one made from the table and its columns (`orders_customer_id_fkey`), told apart by a number.
 * The made names depend only on the definition, so they are the same wherever it is read.
 */
export function constraintEntries(def: TableDefinition): ConstraintEntry[] {
  const found: (Omit<ConstraintEntry, 'name' | 'given'> & { own: string | null })[] = []
  def.columns.forEach((col, column) => {
    col.clauses.forEach((cl, clause) => {
      if (cl.kind !== 'references') return
      const start = cl.text.search(/references/i)
      found.push({
        own: cl.name,
        type: 'foreign',
        definition: `FOREIGN KEY (${quoteSqliteName(col.name)}) ${cl.text.slice(Math.max(0, start))}`,
        columns: [col.name],
        references: cl.references,
        expression: null,
        at: { column, clause },
      })
    })
  })
  def.constraints.forEach((con, constraint) => {
    found.push({
      own: con.name,
      type: con.type,
      definition: con.body,
      columns: con.columns,
      references: con.references,
      expression: con.expression,
      at: { constraint },
    })
  })
  const taken = new Set(found.filter((f) => f.own !== null).map((f) => (f.own as string).toLowerCase()))
  const SUFFIX = { primary: 'pkey', unique: 'key', check: 'check', foreign: 'fkey', other: 'constraint' }
  return found.map(({ own, ...rest }) => {
    if (own !== null) return { name: own, given: true, ...rest }
    const stem = [def.name, ...(rest.type === 'primary' ? [] : rest.columns), SUFFIX[rest.type]].join('_')
    let name = stem
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}${n}`
    taken.add(name.toLowerCase())
    return { name, given: false, ...rest }
  })
}

/**
 * A stored CREATE statement (table, index, trigger, view) with the name it creates written as
 * `qualified`: SQLite stores the statement without its schema, and what recreates an object in an
 * attached schema has to name it. Null when the text is not such a statement.
 */
export function withCreatedName(sql: string, qualified: string): string | null {
  const sig = significant(lexSqlite(sql))
  let i = 0
  if (sig[i]?.word !== 'create') return null
  i++
  if (sig[i]?.word === 'temp' || sig[i]?.word === 'temporary' || sig[i]?.word === 'unique') i++
  if (sig[i]?.word === 'virtual') i++
  if (!['table', 'index', 'trigger', 'view'].includes(sig[i]?.word ?? '')) return null
  i++
  if (sig[i]?.word === 'if' && sig[i + 1]?.word === 'not' && sig[i + 2]?.word === 'exists') i += 3
  const first = sig[i]
  if (!isName(first)) return null
  let last = first
  if (is(sig[i + 1], '.') && isName(sig[i + 2])) last = sig[i + 2] as Significant
  return `${sql.slice(0, first.token.start)}${qualified}${sql.slice(last.token.end)}`
}

/**
 * A stored CREATE statement with the schema it is to be made in written before its name, the name
 * itself as it was spelt: SQLite then stores the statement as it was stored before.
 */
export function withCreatedSchema(sql: string, schema: string): string | null {
  const sig = significant(lexSqlite(sql))
  let i = 0
  if (sig[i]?.word !== 'create') return null
  i++
  if (sig[i]?.word === 'temp' || sig[i]?.word === 'temporary' || sig[i]?.word === 'unique') i++
  if (!['table', 'index', 'trigger', 'view'].includes(sig[i]?.word ?? '')) return null
  i++
  if (sig[i]?.word === 'if' && sig[i + 1]?.word === 'not' && sig[i + 2]?.word === 'exists') i += 3
  const first = sig[i]
  if (!isName(first)) return null
  let last = first
  if (is(sig[i + 1], '.') && isName(sig[i + 2])) last = sig[i + 2] as Significant
  return `${sql.slice(0, first.token.start)}${schema}.${sql.slice(last.token.start)}`
}

/** The table a stored CREATE INDEX or CREATE TRIGGER names after ON, with that name written as `name`. */
export function withOnTable(sql: string, name: string): string | null {
  const sig = significant(lexSqlite(sql))
  const on = sig.findIndex((s) => s.depth === 0 && s.word === 'on')
  const table = sig[on + 1]
  if (on === -1 || !isName(table)) return null
  return `${sql.slice(0, table.token.start)}${name}${sql.slice(table.token.end)}`
}
