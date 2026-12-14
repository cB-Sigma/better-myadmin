/**
 * Definitions kept as text, as the parts of a form (`PropertySpec.parts`): a table constraint and
 * the key of an index. The text is taken apart and put together here, so a page shows fields and
 * writes no statement. A definition the parts cannot carry whole (a key with a descending column,
 * a fill factor, a default) is not taken apart and stays text.
 */
import type { Cell, DefinitionParts, DefinitionPartsSpec } from '@bettermyadmin/engine-api'
import { type Token, isTrivia, lexTsql, unquoteName } from '@bettermyadmin/mssql-sql'
import { paren, q, refuse } from './common.ts'

export type Shape = 'constraint' | 'index-key'

const choices = (...pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }))

type Action = 'none' | 'cascade' | 'null' | 'default'
const ACTION_WORDS: Record<Action, string> = {
  none: 'NO ACTION',
  cascade: 'CASCADE',
  null: 'SET NULL',
  default: 'SET DEFAULT',
}
const ACTIONS = choices(
  ['none', 'Refuse (NO ACTION)'],
  ['cascade', 'Do the same (CASCADE)'],
  ['null', 'Set to NULL'],
  ['default', 'Set to the default'],
)
type Storage = '' | 'clustered' | 'nonclustered'

type KeyParts = { type: 'primary' | 'unique'; columns: string[]; clustered: Storage }
type CheckParts = { type: 'check'; expression: string }
type ForeignParts = {
  type: 'foreign'
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onUpdate: Action
  onDelete: Action
}
export type ConstraintParts = KeyParts | CheckParts | ForeignParts

export const CONSTRAINT_PARTS: DefinitionPartsSpec = {
  shape: 'constraint',
  choices: {
    type: choices(
      ['primary', 'Primary key'],
      ['unique', 'Unique'],
      ['foreign', 'Foreign key'],
      ['check', 'Check'],
    ),
    onUpdate: ACTIONS,
    onDelete: ACTIONS,
    clustered: choices(['', 'Default'], ['clustered', 'Clustered'], ['nonclustered', 'Nonclustered']),
  },
  blank: {
    primary: { type: 'primary', columns: [], clustered: '' },
    unique: { type: 'unique', columns: [], clustered: '' },
    foreign: {
      type: 'foreign',
      columns: [],
      refSchema: '',
      refTable: '',
      refColumns: [],
      onUpdate: 'none',
      onDelete: 'none',
    },
    check: { type: 'check', expression: '' },
  },
}

export const INDEX_KEY_PARTS: DefinitionPartsSpec = {
  shape: 'index-key',
  choices: {},
  blank: { '': { columns: [{ expression: '', descending: false, nulls: '' }] } },
}

const SHAPES: Record<string, Record<string, Shape>> = {
  constraint: { definition: 'constraint' },
  index: { columns: 'index-key' },
}
const shapeOf = (kind: string, property: string): Shape | undefined => SHAPES[kind]?.[property]

// ── writing ────────────────────────────────────────────────────────────────────────────────────

const names = (columns: readonly string[]) => columns.map(q).join(', ')

function composeConstraint(p: ConstraintParts): string {
  switch (p.type) {
    case 'primary':
    case 'unique':
      return `${p.type === 'primary' ? 'PRIMARY KEY' : 'UNIQUE'}${
        p.clustered === '' ? '' : ` ${p.clustered.toUpperCase()}`
      } (${names(p.columns)})`
    case 'check':
      return `CHECK ${paren(p.expression)}`
    case 'foreign':
      return (
        `FOREIGN KEY (${names(p.columns)}) REFERENCES ${p.refSchema !== '' ? `${q(p.refSchema)}.` : ''}${q(p.refTable)} (${names(p.refColumns)})` +
        `${p.onDelete !== 'none' ? ` ON DELETE ${ACTION_WORDS[p.onDelete]}` : ''}` +
        `${p.onUpdate !== 'none' ? ` ON UPDATE ${ACTION_WORDS[p.onUpdate]}` : ''}`
      )
  }
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────

class Reader {
  readonly tokens: Token[]
  at = 0
  constructor(readonly text: string) {
    this.tokens = lexTsql(text).filter((t) => !isTrivia(t))
  }
  get done(): boolean {
    return this.at >= this.tokens.length
  }
  word(...words: string[]): boolean {
    for (let i = 0; i < words.length; i++) {
      const t = this.tokens[this.at + i]
      if (t === undefined || t.kind !== 'word' || t.text.toLowerCase() !== words[i]) return false
    }
    this.at += words.length
    return true
  }
  punct(p: string): boolean {
    const t = this.tokens[this.at]
    if (t === undefined || t.kind !== 'punctuation' || t.text !== p) return false
    this.at++
    return true
  }
  name(): string | null {
    const t = this.tokens[this.at]
    if (t === undefined || (t.kind !== 'word' && t.kind !== 'bracketed' && t.kind !== 'quoted')) return null
    this.at++
    return unquoteName(t.text)
  }
  /** `(a, b)`: plain names, each optionally followed by ASC. */
  nameList(): string[] | null {
    if (!this.punct('(')) return null
    const out: string[] = []
    for (;;) {
      const n = this.name()
      if (n === null) return null
      out.push(n)
      this.word('asc')
      if (this.punct(')')) return out
      if (!this.punct(',')) return null
    }
  }
  /** The text between a `(` here and the `)` that closes it; null when it does not close. */
  group(): string | null {
    const open = this.tokens[this.at]
    if (open === undefined || open.text !== '(') return null
    let depth = 0
    for (let i = this.at; i < this.tokens.length; i++) {
      const t = this.tokens[i] as Token
      if (t.kind !== 'punctuation') continue
      if (t.text === '(') depth++
      else if (t.text === ')' && --depth === 0) {
        this.at = i + 1
        return this.text.slice(open.end, t.start)
      }
    }
    return null
  }
}

function action(r: Reader): Action | null {
  if (r.word('no', 'action')) return 'none'
  if (r.word('cascade')) return 'cascade'
  if (r.word('set', 'null')) return 'null'
  if (r.word('set', 'default')) return 'default'
  return null
}

function parseConstraint(definition: string): ConstraintParts | null {
  const r = new Reader(definition.trim().replace(/;$/, ''))
  const key = r.word('primary', 'key') ? 'primary' : r.word('unique') ? 'unique' : null
  if (key !== null) {
    const clustered: Storage = r.word('clustered')
      ? 'clustered'
      : r.word('nonclustered')
        ? 'nonclustered'
        : ''
    const columns = r.nameList()
    return columns === null || !r.done ? null : { type: key, columns, clustered }
  }
  if (r.word('check')) {
    const expression = r.group()
    return expression === null || !r.done ? null : { type: 'check', expression: expression.trim() }
  }
  if (r.word('foreign', 'key')) {
    const columns = r.nameList()
    if (columns === null || !r.word('references')) return null
    const first = r.name()
    if (first === null) return null
    let refSchema = ''
    let refTable = first
    if (r.punct('.')) {
      const second = r.name()
      if (second === null) return null
      refSchema = first
      refTable = second
    }
    const refColumns = r.nameList()
    if (refColumns === null) return null
    let onDelete: Action = 'none'
    let onUpdate: Action = 'none'
    while (r.word('on')) {
      const which = r.word('delete') ? 'delete' : r.word('update') ? 'update' : null
      const a = which === null ? null : action(r)
      if (a === null) return null
      if (which === 'delete') onDelete = a
      else onUpdate = a
    }
    return r.done ? { type: 'foreign', columns, refSchema, refTable, refColumns, onUpdate, onDelete } : null
  }
  return null
}

type IndexColumn = { expression: string; column?: string; descending: boolean; nulls: string }

function parseIndexColumns(textOf: string): IndexColumn[] | null {
  const r = new Reader(textOf.trim())
  const out: IndexColumn[] = []
  if (r.done) return null
  for (;;) {
    const n = r.name()
    if (n === null) return null
    const descending = r.word('desc')
    if (!descending) r.word('asc')
    out.push({ expression: n, descending, nulls: '' })
    if (r.done) return out
    if (!r.punct(',')) return null
  }
}

const composeIndexColumns = (columns: readonly IndexColumn[]): string =>
  columns
    .map((c) => {
      // the key of an index is columns: a name is written in brackets, unless it already is
      const written = c.column !== undefined && c.column !== '' ? c.column : c.expression.trim()
      if (written === '') return ''
      const name = /^\[.*\]$|^".*"$/s.test(written) ? written : q(written)
      return `${name}${c.descending ? ' DESC' : ''}`
    })
    .filter((c) => c !== '')
    .join(', ')

// ── parts a page sent ──────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>
const isJson = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const flag = (v: unknown): boolean => v === true || v === 'true'
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : [])
const one = <T extends string>(v: unknown, allowed: readonly T[], what: string): T =>
  allowed.includes(v as T) ? (v as T) : refuse(`"${str(v)}" is no ${what}`)
const ACTION_KEYS = Object.keys(ACTION_WORDS) as Action[]

function constraintOf(j: Json): ConstraintParts {
  const type = one(j.type, ['primary', 'unique', 'check', 'foreign'] as const, 'kind of constraint')
  switch (type) {
    case 'primary':
    case 'unique':
      return {
        type,
        columns: strs(j.columns),
        clustered: one(j.clustered ?? '', ['', 'clustered', 'nonclustered'] as const, 'storage of a key'),
      }
    case 'check':
      return { type, expression: str(j.expression) }
    case 'foreign':
      return {
        type,
        columns: strs(j.columns),
        refSchema: str(j.refSchema),
        refTable: str(j.refTable),
        refColumns: strs(j.refColumns),
        onUpdate: one(j.onUpdate ?? 'none', ACTION_KEYS, 'action of a foreign key'),
        onDelete: one(j.onDelete ?? 'none', ACTION_KEYS, 'action of a foreign key'),
      }
  }
}

/** The parts of a definition; null when the same definition could not be written back from them. */
function takeApart(shape: Shape, textOf: string): DefinitionParts | null {
  if (shape === 'constraint') return parseConstraint(textOf)
  const columns = parseIndexColumns(textOf)
  return columns === null ? null : { columns }
}

/** The definition the parts make. Parts that are not enough for one are refused. */
function putTogether(shape: Shape, parts: DefinitionParts): string {
  if (!isJson(parts)) return refuse('The parts of a definition are an object')
  if (shape === 'constraint') {
    const c = constraintOf(parts)
    if (c.type === 'check') {
      if (c.expression.trim() === '') refuse('A check needs its condition')
    } else if (c.type === 'foreign') {
      if (c.columns.length === 0 || c.refTable.trim() === '' || c.refColumns.length !== c.columns.length)
        refuse('A foreign key needs its columns, the table it points at and as many columns there')
    } else if (c.columns.length === 0) refuse('A key needs at least one column')
    return composeConstraint(c)
  }
  const columns = (Array.isArray(parts.columns) ? parts.columns : []).filter(isJson).map(
    (c): IndexColumn => ({
      expression: str(c.expression),
      ...(str(c.column) !== '' ? { column: str(c.column) } : {}),
      descending: flag(c.descending),
      nulls: '',
    }),
  )
  const written = composeIndexColumns(columns)
  return written === '' ? refuse('An index needs at least one column') : written
}

function plain(c: Cell): unknown {
  if (c === null || typeof c === 'string') return c
  if ('list' in c) return c.list.map(plain)
  if ('map' in c) return Object.fromEntries(Object.entries(c.map).map(([k, v]) => [k, plain(v)]))
  return null
}

/** The value of a field that has parts as text: a page sends the text, or the parts as a record. */
function definitionText(shape: Shape, value: Cell): Cell {
  if (value === null || typeof value === 'string' || !('map' in value)) return value
  return putTogether(shape, plain(value) as DefinitionParts)
}

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlShapeOf = shapeOf
export const mssqlComposeConstraint = composeConstraint
export const mssqlParseConstraint = parseConstraint
export const mssqlParseIndexColumns = parseIndexColumns
export const mssqlComposeIndexColumns = composeIndexColumns
export const mssqlTakeApart = takeApart
export const mssqlPutTogether = putTogether
export const mssqlDefinitionText = definitionText
