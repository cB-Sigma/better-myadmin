/**
 * The rows of a table as text: which columns are written, the COPY statements of both directions,
 * the order tables are loaded in, and INSERT statements made from COPY's text format.
 */
import { type Column, type DbObject, type Snapshot, type TableObject, topoSort } from '@bettermyadmin/pg-ddl'
import { quoteIdent, quoteLiteral, quoteQualified } from '@bettermyadmin/pg-sql'

export interface TableData {
  table: TableObject
  /** `schema.name`, quoted where needed */
  name: string
  /** the columns rows are written for: every column that is not generated */
  columns: Column[]
  /** a column is GENERATED ALWAYS AS IDENTITY: INSERT needs OVERRIDING SYSTEM VALUE */
  overriding: boolean
  where: string | null
}

export function tableData(table: TableObject, where: string | null = null): TableData {
  const columns = table.columns.filter((c) => c.generated === '')
  return {
    table,
    name: quoteQualified(table.schema ?? 'public', table.name),
    columns,
    overriding: columns.some((c) => c.identity?.generation === 'a'),
    where,
  }
}

/** Tables that hold rows of their own: not partitioned tables (their partitions do) nor foreign ones. */
export const holdsRows = (o: DbObject): o is TableObject => o.kind === 'table' && o.relkind === 'r'

const columnList = (columns: Column[]) => columns.map((c) => quoteIdent(c.name)).join(', ')

/** What reads the rows. A table's own rows only: a child's rows are written with the child. */
export function copyOutSql(d: TableData, options = ''): string {
  const tail = options === '' ? '' : ` ${options}`
  if (d.where === null && d.columns.length > 0)
    return `COPY ${d.name} (${columnList(d.columns)}) TO STDOUT${tail}`
  const list = d.columns.length > 0 ? columnList(d.columns) : ''
  const filter = d.where === null ? '' : ` WHERE ${d.where}`
  return `COPY (SELECT ${list} FROM ONLY ${d.name}${filter}) TO STDOUT${tail}`
}

/** What a script loads them with, as pg_dump writes it. */
export function copyInSql(d: TableData): string {
  // without columns to name (none, or only generated ones) every row is an empty line
  return d.columns.length > 0
    ? `COPY ${d.name} (${columnList(d.columns)}) FROM stdin;`
    : `COPY ${d.name} FROM stdin;`
}

/**
 * Tables in an order that loads into an existing schema: a table after the tables its foreign keys
 * point to. `cycles` holds what could not be ordered (tables that reference each other).
 */
export function foreignKeyOrder(
  model: Snapshot,
  tables: TableObject[],
): { tables: TableObject[]; cycles: Array<[string, string]> } {
  const byKey = new Map<string, DbObject>()
  for (const o of model.objects) byKey.set(o.key, o)
  const tableOf = (key: string): string | null => {
    const o = byKey.get(key)
    if (!o) return null
    if (o.kind === 'table') return o.key
    if (o.kind === 'constraint' || o.kind === 'index') return o.tableKey
    return null
  }
  const wanted = new Map(tables.map((t) => [t.key, t]))
  const deps = new Map<string, Set<string>>()
  for (const t of tables) deps.set(t.key, new Set())
  const partitionRoot = (key: string): string[] => {
    // a foreign key of a partitioned table holds for its partitions, and one that points to a
    // partitioned table points to the rows of its partitions
    const out: string[] = []
    const walk = (k: string) => {
      if (wanted.has(k)) out.push(k)
      for (const t of model.objects)
        if (t.kind === 'table' && t.parents.some((p) => p.key === k) && !out.includes(t.key)) walk(t.key)
    }
    walk(key)
    return out
  }
  for (const o of model.objects) {
    if (o.kind !== 'constraint' || o.variety !== 'f') continue
    const referenced = new Set<string>()
    for (const k of o.deps) {
      const t = tableOf(k)
      if (t !== null && t !== o.tableKey) referenced.add(t)
    }
    for (const from of partitionRoot(o.tableKey))
      for (const r of referenced) for (const to of partitionRoot(r)) if (to !== from) deps.get(from)?.add(to)
  }
  const cycles: Array<[string, string]> = []
  const nodes = tables.map((t) => ({
    key: t.key,
    priority: 0,
    label: `${t.schema ?? ''}\u0000${t.name}`,
    deps: deps.get(t.key) ?? new Set<string>(),
    table: t,
  }))
  const sorted = topoSort(nodes, undefined, (from, to) => {
    cycles.push([`${from.table.schema}.${from.table.name}`, `${to.table.schema}.${to.table.name}`])
  })
  return { tables: sorted.map((n) => n.table), cycles }
}

/** By schema and name: the order of a dump that creates its tables (foreign keys come after the rows). */
export function nameOrder(tables: TableObject[]): TableObject[] {
  const label = (t: TableObject) => `${t.schema ?? ''}\u0000${t.name}`
  return [...tables].sort((a, b) => (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0))
}

// ---- COPY text format ----------------------------------------------------------------------------

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }

/** One field of COPY's text format as the value it stands for; `\N` is null. */
export function copyField(field: string): string | null {
  if (field === '\\N') return null
  if (!field.includes('\\')) return field
  let out = ''
  for (let i = 0; i < field.length; i++) {
    const ch = field[i] as string
    if (ch !== '\\' || i + 1 >= field.length) {
      out += ch
      continue
    }
    const next = field[++i] as string
    const simple = ESCAPES[next]
    if (simple !== undefined) out += simple
    else if (next >= '0' && next <= '7') {
      // up to three octal digits: one byte (the server writes none itself; a script may hold them)
      let digits = next
      while (digits.length < 3 && i + 1 < field.length && /[0-7]/.test(field[i + 1] as string))
        digits += field[++i]
      out += String.fromCharCode(Number.parseInt(digits, 8) & 0xff)
    } else if (next === 'x' && i + 1 < field.length && /[0-9a-fA-F]/.test(field[i + 1] as string)) {
      let digits = field[++i] as string
      if (i + 1 < field.length && /[0-9a-fA-F]/.test(field[i + 1] as string)) digits += field[++i]
      out += String.fromCharCode(Number.parseInt(digits, 16))
    } else out += next
  }
  return out
}

/** A line of COPY's text format (without its newline) as values. */
export function copyLine(line: string): Array<string | null> {
  return line.split('\t').map(copyField)
}

/** The value as a field of COPY's text format. */
export function copyEscape(value: string | null): string {
  if (value === null) return '\\N'
  return value.replace(/[\\\b\f\n\r\t\v]/g, (ch) => {
    switch (ch) {
      case '\\':
        return '\\\\'
      case '\b':
        return '\\b'
      case '\f':
        return '\\f'
      case '\n':
        return '\\n'
      case '\r':
        return '\\r'
      case '\t':
        return '\\t'
      default:
        return '\\v'
    }
  })
}

// ---- INSERT --------------------------------------------------------------------------------------

type Family = 'integer' | 'decimal' | 'float' | 'boolean' | 'other'

/** The family of a column's type as format_type names it; arrays and everything unknown are 'other'. */
export function literalFamily(type: string): Family {
  if (type.endsWith(']')) return 'other'
  if (type === 'smallint' || type === 'integer' || type === 'bigint' || type === 'oid') return 'integer'
  if (type === 'numeric' || type.startsWith('numeric(')) return 'decimal'
  if (type === 'real' || type === 'double precision') return 'float'
  if (type === 'boolean') return 'boolean'
  return 'other'
}

/**
 * A constant for the server's text of a value. Numbers are written bare where that reads back as
 * the same value (not NaN or Infinity, and no negative float: `-0` bare is the integer zero);
 * everything else is the text in quotes, which the column's input function reads.
 */
export function literal(value: string | null, family: Family): string {
  if (value === null) return 'NULL'
  switch (family) {
    case 'integer':
      if (/^-?\d+$/.test(value)) return value
      break
    case 'decimal':
      if (/^-?\d+(\.\d+)?$/.test(value)) return value
      break
    case 'float':
      if (/^\d+(\.\d+)?$/.test(value)) return value
      break
    case 'boolean':
      if (value === 't') return 'true'
      if (value === 'f') return 'false'
      break
    default:
  }
  return quoteLiteral(value)
}

export interface InsertOptions {
  /** rows per statement; default 1 */
  rowsPerInsert?: number
  /** name the columns (`INSERT INTO t (a, b) VALUES …`); default false */
  columnNames?: boolean
  /** add ON CONFLICT DO NOTHING */
  onConflictDoNothing?: boolean
}

/** Writes INSERT statements for rows given one at a time. */
export class InsertWriter {
  private readonly head: string
  private readonly tail: string
  private readonly families: Family[]
  /** per column of the table: the index of its value in a row, or -1 for DEFAULT */
  private readonly slots: number[]
  private readonly perStatement: number
  private pending: string[] = []

  constructor(d: TableData, options: InsertOptions = {}) {
    const named = options.columnNames === true
    this.perStatement = Math.max(1, Math.floor(options.rowsPerInsert ?? 1))
    this.families = d.columns.map((c) => literalFamily(c.type))
    // without names every column has a place: a generated one takes its DEFAULT
    this.slots = named ? d.columns.map((_, i) => i) : d.table.columns.map((c) => d.columns.indexOf(c))
    const columns =
      named && d.columns.length > 0 ? ` (${d.columns.map((c) => quoteIdent(c.name)).join(', ')})` : ''
    this.head = `INSERT INTO ${d.name}${columns}${d.overriding ? ' OVERRIDING SYSTEM VALUE' : ''}`
    this.tail = options.onConflictDoNothing ? ' ON CONFLICT DO NOTHING;\n' : ';\n'
  }

  /** The statements that are complete once this row is added ('' while a statement is filling). */
  row(values: Array<string | null>): string {
    if (this.slots.length === 0) return `${this.head} DEFAULT VALUES${this.tail}`
    const cells = this.slots.map((slot) =>
      slot < 0 ? 'DEFAULT' : literal(values[slot] ?? null, this.families[slot] as Family),
    )
    this.pending.push(`(${cells.join(', ')})`)
    return this.pending.length >= this.perStatement ? this.flush() : ''
  }

  /** The statement that was still filling. */
  flush(): string {
    if (this.pending.length === 0) return ''
    const rows = this.pending
    this.pending = []
    if (this.perStatement === 1) return `${this.head} VALUES ${rows[0]}${this.tail}`
    return `${this.head} VALUES\n\t${rows.join(',\n\t')}${this.tail}`
  }
}
