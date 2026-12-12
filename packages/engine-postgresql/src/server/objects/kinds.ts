/**
 * The object kinds the change planner (packages/pg-alter) gives a create, alter and drop form:
 * tables with their columns, constraints, indexes, views, materialized views, routines, triggers,
 * policies, rules, types and event triggers. Each kind says how an object of pg-ddl's model reads as
 * form values and how form values become the object that is wanted; the planner does the rest.
 *
 * Where PostgreSQL keeps a definition as text (a view's query, a routine, a trigger, a constraint),
 * the form has that text: what the server prints is what is edited.
 */
import type { Cell, PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import type {
  Column,
  CommentEntry,
  ConstraintObject,
  DbObject,
  EventTriggerObject,
  FunctionObject,
  IndexObject,
  PolicyObject,
  RuleObject,
  TableObject,
  TriggerObject,
  TypeObject,
  ViewObject,
} from '@bettermyadmin/pg-ddl'
import { quoteIdent, quoteQualified } from '@bettermyadmin/pg-sql'
import { PgEngineError } from '../errors.ts'
import { partsSpec } from './parts/index.ts'

const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}
const qi = quoteIdent
const qn = (schema: string | null, name: string) =>
  schema === null ? qi(name) : quoteQualified(schema, name)

// ── form values ────────────────────────────────────────────────────────────────────────────────

export type Values = Readonly<Record<string, Cell>>
const text = (v: Values, name: string): string | null => {
  const c = v[name]
  return typeof c === 'string' && c !== '' ? c : null
}
const need = (v: Values, name: string, label: string): string =>
  text(v, name) ?? refuse(`${label} is required`)
const yes = (v: Values, name: string): boolean => v[name] === 'true'
const flag = (b: boolean): Cell => (b ? 'true' : 'false')
const items = (v: Values, name: string): Values[] => {
  const c = v[name]
  if (c === null || c === undefined) return []
  if (typeof c !== 'object' || !('list' in c)) return refuse(`"${name}" is a list`)
  return c.list.map((i) =>
    i !== null && typeof i === 'object' && 'map' in i ? i.map : refuse(`"${name}" is a list of records`),
  )
}
const listOf = (rows: Array<Record<string, Cell>>): Cell => ({ list: rows.map((map) => ({ map })) })
const lines = (s: string | null): string[] =>
  (s ?? '')
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter((l) => l !== '')

// ── property specs ─────────────────────────────────────────────────────────────────────────────

type Extra = Partial<PropertySpec>
const p = (type: PropertySpec['type'], name: string, label: string, extra: Extra = {}): PropertySpec => ({
  name,
  label,
  type,
  ...extra,
})
const choices = (...values: Array<[string, string]>) => values.map(([value, label]) => ({ value, label }))
const CREATE = { on: ['create'] as const }
const NAME = p('text', 'name', 'Name', { required: true })
const SCHEMA = p('text', 'schema', 'Schema', {
  on: ['alter'],
  help: 'Another schema moves the object (ALTER … SET SCHEMA).',
})
const OWNER = p('text', 'owner', 'Owner')
const COMMENT = p('textarea', 'comment', 'Comment')
const FIRES = p('select', 'enabled', 'Fires', {
  options: choices(['O', 'Enabled'], ['D', 'Disabled'], ['R', 'On a replica only'], ['A', 'Always']),
  default: 'O',
})
/** How the change is made rather than what the object becomes: read from the form, never stored. */
const HOW: PropertySpec[] = [
  p('boolean', '_lowLock', 'Avoid long locks', {
    group: 'How to apply',
    default: 'false',
    help: 'Constraints are added NOT VALID and validated afterwards, NOT NULL goes through a validated CHECK, keys are built from an index made concurrently.',
  }),
  p('boolean', '_concurrently', 'Build and drop indexes concurrently', {
    group: 'How to apply',
    default: 'false',
    help: 'CREATE / DROP INDEX CONCURRENTLY: the table stays writable; the statement runs outside a transaction.',
  }),
]
const CASCADE = [p('boolean', 'cascade', 'Drop what depends on it too (CASCADE)', { default: 'false' })]

export interface Address {
  database: string
  schema: string | null
  /** the table, view or materialized view an index, constraint, trigger, rule or policy is on */
  table: string | null
  name: string
}

export interface Wanted {
  object: DbObject
  columnRenames: Array<{ from: string; to: string }>
  using: Record<string, string>
}

export interface Kind {
  spec: ObjectKindSpec
  is(o: DbObject): boolean
  /** how a reference names the object */
  refName(o: DbObject): string
  read(o: DbObject, all: DbObject[]): Record<string, Cell>
  /** `base` is the object as it is (null: a new one) */
  write(base: DbObject | null, v: Values, a: Address, versionNum: number): Wanted
}

// ── what every kind shares ─────────────────────────────────────────────────────────────────────

const own = (o: DbObject): CommentEntry | undefined =>
  o.comments.find(
    (c) => (!c.type.endsWith(' column') && !c.type.endsWith(' constraint')) || o.kind === 'constraint',
  )

function withComment(o: DbObject, type: string, identity: string, value: string | null): CommentEntry[] {
  const mine = own(o)
  const rest = o.comments.filter((c) => c !== mine)
  return value === null ? rest : [{ type: mine?.type ?? type, identity, text: value }, ...rest]
}

const fresh = (a: Address, kind: string) => ({
  key: `new:${kind}:${a.schema ?? ''}.${a.table ?? ''}.${a.name}`,
  comments: [],
  deps: [] as string[],
})
const common = (o: DbObject): Record<string, Cell> => ({
  name: o.name,
  schema: o.schema,
  owner: o.owner ?? null,
  comment: own(o)?.text ?? null,
})
const optionsText = (options: string[]): Cell => (options.length > 0 ? options.join('\n') : null)
const wanted = (object: DbObject): Wanted => ({ object, columnRenames: [], using: {} })
const onTable = (o: { tableSchema: string; tableName: string }, a: Address) =>
  o.tableSchema === a.schema && o.tableName === a.table

// ── tables ─────────────────────────────────────────────────────────────────────────────────────

const COLUMN: PropertySpec[] = [
  NAME,
  p('text', 'was', 'Current name', {
    on: ['alter'],
    hidden: true,
    help: 'Left as it is, a changed name renames the column and keeps its data.',
  }),
  p('type', 'type', 'Type', { required: true }),
  p('text', 'collation', 'Collation'),
  p('boolean', 'notNull', 'Not null', { default: 'false' }),
  p('expression', 'default', 'Default'),
  p('select', 'generated', 'Generated', {
    options: choices(['', 'No'], ['s', 'Stored'], ['v', 'Virtual (18+)']),
    default: '',
    help: 'The default is then the expression the column is computed from.',
  }),
  p('select', 'identity', 'Identity', {
    options: choices(['', 'No'], ['a', 'Always'], ['d', 'By default']),
    default: '',
  }),
  p('select', 'storage', 'Storage', {
    options: choices(
      ['', 'Default'],
      ['PLAIN', 'Plain'],
      ['EXTERNAL', 'External'],
      ['EXTENDED', 'Extended'],
      ['MAIN', 'Main'],
    ),
    default: '',
  }),
  p('select', 'compression', 'Compression', {
    options: choices(['', 'Default'], ['pglz', 'pglz'], ['lz4', 'lz4']),
    default: '',
  }),
  p('integer', 'statistics', 'Statistics target'),
  p('expression', 'using', 'Convert with (USING)', {
    on: ['alter'],
    help: 'The expression existing values are converted with when the type changes.',
  }),
  COMMENT,
]

const columnValues = (t: TableObject, c: Column): Record<string, Cell> => ({
  name: c.name,
  was: c.name,
  type: c.type,
  collation: c.collation,
  notNull: flag(c.notNull),
  default: c.defaultExpr,
  generated: c.generated,
  identity: c.identity?.generation ?? '',
  storage: c.storage ?? '',
  compression: c.compression ?? '',
  statistics: c.statistics === null ? null : String(c.statistics),
  using: null,
  comment:
    t.comments.find(
      (x) => x.type.endsWith(' column') && x.identity === `${qn(t.schema, t.name)}.${qi(c.name)}`,
    )?.text ?? null,
})

const blankTable = (a: Address): TableObject => ({
  ...fresh(a, 'table'),
  kind: 'table',
  schema: a.schema,
  name: a.name,
  owner: null,
  relkind: 'r',
  unlogged: false,
  columns: [],
  checks: [],
  parents: [],
  isPartition: false,
  partitionBound: null,
  partitionKey: null,
  ofType: null,
  accessMethod: null,
  options: [],
  toastOptions: [],
  rowSecurity: false,
  forceRowSecurity: false,
  replicaIdentity: 'd',
  server: null,
  foreignOptions: [],
  defaultDeps: [],
  checkDeps: [],
})

const table: Kind = {
  spec: {
    kind: 'table',
    label: 'Table',
    labelPlural: 'Tables',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      OWNER,
      p('list', 'columns', 'Columns', {
        item: COLUMN,
        help: 'New columns come last: PostgreSQL cannot move a column.',
      }),
      p('boolean', 'unlogged', 'Unlogged', {
        default: 'false',
        help: 'Not written to the write-ahead log: faster, emptied after a crash, not replicated.',
      }),
      p('text', 'partitionBy', 'Partition by', {
        fixed: true,
        help: 'RANGE (column), LIST (column) or HASH (column). The key is set when the table is created and cannot be changed later.',
      }),
      p('text', 'partitionOf', 'Partition of', {
        help: 'The partitioned table (schema.name) this table is a partition of. Changing it attaches or detaches.',
      }),
      p('text', 'partitionBound', 'Partition bound', {
        help: "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01'), FOR VALUES IN (…), FOR VALUES WITH (MODULUS 4, REMAINDER 0) or DEFAULT.",
      }),
      p('textarea', 'inherits', 'Inherits', { help: 'Parent tables (schema.name), one per line.' }),
      p('text', 'accessMethod', 'Access method', { help: 'Another access method writes the table again.' }),
      p('textarea', 'options', 'Storage parameters', { help: 'One per line, e.g. fillfactor=70.' }),
      p('boolean', 'rowSecurity', 'Row-level security', { default: 'false' }),
      p('boolean', 'forceRowSecurity', 'Row-level security for the owner too', { default: 'false' }),
      p('select', 'replicaIdentity', 'Replica identity', {
        options: choices(['d', 'Default'], ['n', 'Nothing'], ['f', 'Full'], ['i', 'An index']),
        default: 'd',
      }),
      COMMENT,
      ...HOW,
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'table' && o.relkind !== 'f',
  refName: (o) => o.name,
  read(o) {
    const t = o as TableObject
    const parent = t.parents[0]
    return {
      ...common(t),
      columns: listOf(t.columns.map((c) => columnValues(t, c))),
      unlogged: flag(t.unlogged),
      partitionBy: t.partitionKey,
      partitionOf: t.isPartition && parent ? `${parent.schema}.${parent.name}` : null,
      partitionBound: t.partitionBound,
      inherits:
        t.isPartition || t.parents.length === 0
          ? null
          : t.parents.map((x) => `${x.schema}.${x.name}`).join('\n'),
      accessMethod: t.accessMethod,
      options: optionsText(t.options),
      rowSecurity: flag(t.rowSecurity),
      forceRowSecurity: flag(t.forceRowSecurity),
      replicaIdentity: t.replicaIdentity,
    }
  },
  write(base, v, a, versionNum) {
    const cur = base as TableObject | null
    const t: TableObject = structuredClone(cur ?? blankTable(a))
    t.name = need(v, 'name', 'The name')
    t.schema = text(v, 'schema') ?? a.schema
    t.owner = text(v, 'owner') ?? t.owner ?? null
    t.unlogged = yes(v, 'unlogged')
    const key = text(v, 'partitionBy')
    t.partitionKey = key
    if (key !== null) t.relkind = 'p'
    t.accessMethod = text(v, 'accessMethod') ?? (cur ? cur.accessMethod : null)
    t.options = lines(text(v, 'options'))
    t.rowSecurity = yes(v, 'rowSecurity')
    t.forceRowSecurity = yes(v, 'forceRowSecurity')
    const identity = text(v, 'replicaIdentity')
    if (identity === 'd' || identity === 'n' || identity === 'f') t.replicaIdentity = identity
    const q = qn(t.schema, t.name)
    const columnRenames: Wanted['columnRenames'] = []
    const using: Record<string, string> = {}
    const columnComments: CommentEntry[] = []
    t.columns = items(v, 'columns').map((cv): Column => {
      const name = need(cv, 'name', 'The name of a column')
      const was = cur ? (text(cv, 'was') ?? name) : name
      const before = cur?.columns.find((c) => c.name === was)
      if (before && was !== name) columnRenames.push({ from: was, to: name })
      const expr = text(cv, 'using')
      if (expr !== null) using[name] = expr
      const generation = text(cv, 'identity')
      const type = need(cv, 'type', `The type of column "${name}"`)
      const notNull = yes(cv, 'notNull') || generation !== null
      const comment = text(cv, 'comment')
      if (comment !== null)
        columnComments.push({ type: 'table column', identity: `${q}.${qi(name)}`, text: comment })
      const sequenceType = /^(smallint|integer|bigint)$/.test(type) ? type : 'bigint'
      const max = { smallint: '32767', integer: '2147483647', bigint: '9223372036854775807' }[
        sequenceType
      ] as string
      return {
        ...(before ?? {
          local: true,
          inherited: false,
          options: [],
          fdwOptions: [],
          acl: null,
          notNullConstraint: null,
        }),
        name,
        type,
        collation: text(cv, 'collation'),
        notNull,
        notNullConstraint:
          notNull && versionNum >= 180000
            ? before?.notNullConstraint && was === name
              ? before.notNullConstraint
              : { name: `${t.name}_${name}_not_null`, noInherit: false, local: true }
            : null,
        defaultExpr: generation !== null ? null : text(cv, 'default'),
        generated: (text(cv, 'generated') ?? '') as Column['generated'],
        identity:
          generation === null
            ? null
            : {
                ...(before?.identity ?? {
                  type: sequenceType,
                  start: '1',
                  increment: '1',
                  min: '1',
                  max,
                  cache: '1',
                  cycle: false,
                  unlogged: t.unlogged,
                  sequenceSchema: t.schema ?? 'public',
                  sequenceName: `${t.name}_${name}_seq`,
                }),
                generation: generation === 'a' ? 'a' : 'd',
              },
        storage: text(cv, 'storage'),
        compression: text(cv, 'compression'),
        statistics: text(cv, 'statistics') === null ? null : Number(text(cv, 'statistics')),
      }
    })
    const mine = q
    t.comments = [
      ...withComment(
        { ...t, comments: t.comments.filter((c) => !c.type.endsWith(' column')) } as DbObject,
        'table',
        mine,
        text(v, 'comment'),
      ),
      ...columnComments,
    ]
    // parents are found by the planner's caller: the names are resolved to keys there
    const parents = (name: string | null) =>
      lines(name).map((n) => {
        const at = n.indexOf('.')
        return {
          schema: at < 0 ? (t.schema ?? 'public') : n.slice(0, at),
          name: at < 0 ? n : n.slice(at + 1),
          key: '',
        }
      })
    const partitionOf = text(v, 'partitionOf')
    t.isPartition = partitionOf !== null
    t.partitionBound = partitionOf !== null ? (text(v, 'partitionBound') ?? 'DEFAULT') : null
    t.parents = parents(partitionOf ?? text(v, 'inherits')).map(
      (x) => cur?.parents.find((c) => c.schema === x.schema && c.name === x.name) ?? x,
    )
    return { object: t, columnRenames, using }
  },
}

// ── what hangs on a table ──────────────────────────────────────────────────────────────────────

const constraint: Kind = {
  spec: {
    kind: 'constraint',
    label: 'Constraint',
    labelPlural: 'Constraints',
    parentKinds: ['table'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      p('textarea', 'definition', 'Definition', {
        required: true,
        parts: partsSpec('constraint'),
        help: 'What follows ADD CONSTRAINT name: PRIMARY KEY (id), UNIQUE (a, b), CHECK (qty > 0), FOREIGN KEY (a) REFERENCES t (id) ON DELETE CASCADE, EXCLUDE USING gist (…). End with NOT VALID to check new rows only; take NOT VALID away to validate.',
      }),
      COMMENT,
      ...HOW,
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'constraint',
  refName: (o) => o.name,
  read: (o) => ({ name: o.name, definition: (o as ConstraintObject).def, comment: own(o)?.text ?? null }),
  write(base, v, a) {
    const def = need(v, 'definition', 'The definition').trim()
    const word = /^(PRIMARY KEY|UNIQUE|EXCLUDE|FOREIGN KEY|CHECK|NOT NULL)/i.exec(def)?.[1]?.toUpperCase()
    const variety =
      (
        {
          'PRIMARY KEY': 'p',
          UNIQUE: 'u',
          EXCLUDE: 'x',
          'FOREIGN KEY': 'f',
          CHECK: 'c',
          'NOT NULL': 'n',
        } as const
      )[word ?? ''] ??
      refuse('The definition starts with PRIMARY KEY, UNIQUE, CHECK, FOREIGN KEY, EXCLUDE or NOT NULL')
    const name = need(v, 'name', 'The name')
    const cur = base as ConstraintObject | null
    const o: ConstraintObject = {
      ...(cur ?? {
        ...fresh(a, 'constraint'),
        kind: 'constraint',
        tableKey: '',
        tableIsPartitioned: false,
        parentIndex: null,
        clustered: false,
        replicaIdentity: false,
      }),
      schema: a.schema,
      name,
      variety,
      tableSchema: a.schema ?? '',
      tableName: a.table ?? '',
      def,
      indexName: variety === 'p' || variety === 'u' || variety === 'x' ? name : null,
    }
    o.comments = withComment(
      o,
      'table constraint',
      `${qi(name)} on ${qn(a.schema, a.table ?? '')}`,
      text(v, 'comment'),
    )
    return wanted(o)
  },
}

/** The parts of what pg_get_indexdef prints, for the form. */
export function indexParts(def: string): {
  unique: boolean
  method: string
  columns: string
  include: string | null
  nullsNotDistinct: boolean
  options: string[]
  where: string | null
} {
  const head = / USING (\w+) \(/.exec(def)
  const start = head ? head.index + head[0].length : 0
  let depth = 1
  let i = start
  let quoted: string | null = null
  for (; i < def.length && depth > 0; i++) {
    const ch = def[i] as string
    if (quoted !== null) {
      if (ch === quoted) quoted = null
    } else if (ch === "'" || ch === '"') quoted = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth--
  }
  const rest = def.slice(i)
  const where = / WHERE ([\s\S]*)$/.exec(rest)
  const tail = where ? rest.slice(0, where.index) : rest
  const options = / WITH \(([^()]*)\)/.exec(tail)
  return {
    unique: /^CREATE UNIQUE /.test(def),
    method: head?.[1] ?? 'btree',
    columns: def.slice(start, i - 1),
    include: / INCLUDE \(([^()]*)\)/.exec(tail)?.[1] ?? null,
    nullsNotDistinct: / NULLS NOT DISTINCT/.test(tail),
    options: options
      ? (options[1] as string).split(', ').map((o) => o.replace(/^([\w.]+)='(.*)'$/, '$1=$2'))
      : [],
    where: where ? (where[1] as string).replace(/^\((.*)\)$/s, '$1') : null,
  }
}

const withList = (options: string[]) =>
  options.length === 0
    ? ''
    : ` WITH (${options
        .map((o) => {
          const at = o.indexOf('=')
          return at < 0
            ? qi(o)
            : `${qi(o.slice(0, at).trim())}='${o
                .slice(at + 1)
                .trim()
                .replace(/'/g, "''")}'`
        })
        .join(', ')})`

const index: Kind = {
  spec: {
    kind: 'index',
    label: 'Index',
    labelPlural: 'Indexes',
    parentKinds: ['table', 'matview'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      p('boolean', 'unique', 'Unique', { default: 'false' }),
      p('select', 'method', 'Method', {
        options: choices(
          ['btree', 'B-tree'],
          ['hash', 'Hash'],
          ['gin', 'GIN'],
          ['gist', 'GiST'],
          ['spgist', 'SP-GiST'],
          ['brin', 'BRIN'],
        ),
        default: 'btree',
      }),
      p('expression', 'columns', 'Columns', {
        required: true,
        parts: partsSpec('index-key'),
        help: 'Columns or expressions in parentheses, each with an optional collation, operator class, ASC / DESC and NULLS FIRST / LAST: name, lower(email) text_pattern_ops DESC.',
      }),
      p('text', 'include', 'Include', { help: 'Columns stored in the index without being part of its key.' }),
      p('boolean', 'nullsNotDistinct', 'NULLs are equal (NULLS NOT DISTINCT)', { default: 'false' }),
      p('expression', 'where', 'Only rows where', { help: 'A partial index.' }),
      p('textarea', 'options', 'Storage parameters', {
        help: 'One per line, e.g. fillfactor=70. These alone change without building the index again.',
      }),
      COMMENT,
      ...HOW,
    ],
    dropOptions: [
      ...CASCADE,
      p('boolean', 'concurrently', 'Without blocking the table (CONCURRENTLY)', { default: 'false' }),
    ],
  },
  is: (o) => o.kind === 'index',
  refName: (o) => o.name,
  read(o) {
    const parts = indexParts((o as IndexObject).def)
    return {
      name: o.name,
      unique: flag(parts.unique),
      method: parts.method,
      columns: parts.columns,
      include: parts.include,
      nullsNotDistinct: flag(parts.nullsNotDistinct),
      where: parts.where,
      options: optionsText(parts.options),
      comment: own(o)?.text ?? null,
    }
  },
  write(base, v, a) {
    const cur = base as IndexObject | null
    const name = need(v, 'name', 'The name')
    const now = cur ? index.read(cur, []) : null
    const same = (...names: string[]) =>
      now !== null && names.every((n) => (now[n] ?? null) === (v[n] === '' ? null : (v[n] ?? null)))
    const include = text(v, 'include')
    const where = text(v, 'where')
    const built =
      `CREATE ${yes(v, 'unique') ? 'UNIQUE ' : ''}INDEX ${qi(name)} ON ${qn(a.schema, a.table ?? '')} USING ${text(v, 'method') ?? 'btree'} (${need(v, 'columns', 'The columns')})` +
      `${include !== null ? ` INCLUDE (${include})` : ''}${yes(v, 'nullsNotDistinct') ? ' NULLS NOT DISTINCT' : ''}${withList(lines(text(v, 'options')))}${where !== null ? ` WHERE (${where})` : ''}`
    // the server's own text is kept where the form did not touch it
    let def = built
    if (cur && same('unique', 'method', 'columns', 'include', 'nullsNotDistinct', 'where')) {
      def = cur.def.replace(` INDEX ${qi(cur.name)} ON `, ` INDEX ${qi(name)} ON `)
      if (!same('options')) {
        const stripped = def.replace(/ WITH \([^()]*\)(?= TABLESPACE | WHERE |$)/, '')
        const at = / (TABLESPACE|WHERE) /.exec(stripped.slice(stripped.lastIndexOf(')')))
        const cut = at ? stripped.lastIndexOf(')') + at.index : stripped.length
        def = stripped.slice(0, cut) + withList(lines(text(v, 'options'))) + stripped.slice(cut)
      }
    }
    const o: IndexObject = {
      ...(cur ?? {
        ...fresh(a, 'index'),
        kind: 'index',
        tableKey: '',
        parentIndex: null,
        clustered: false,
        replicaIdentity: false,
      }),
      schema: a.schema,
      name,
      tableSchema: a.schema ?? '',
      tableName: a.table ?? '',
      def,
    }
    o.comments = withComment(o, 'index', qn(a.schema, name), text(v, 'comment'))
    return wanted(o)
  },
}

const DEFINED = (kind: string, statement: string) =>
  p('textarea', 'definition', 'Definition', {
    required: true,
    help: `The ${statement} statement, as the server prints it. Changing it replaces the ${kind}.`,
  })

const trigger: Kind = {
  spec: {
    kind: 'trigger',
    label: 'Trigger',
    labelPlural: 'Triggers',
    parentKinds: ['table', 'view'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [NAME, DEFINED('trigger', 'CREATE TRIGGER'), FIRES, COMMENT],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'trigger' && o.def !== null,
  refName: (o) => o.name,
  read: (o) => ({
    name: o.name,
    definition: (o as TriggerObject).def,
    enabled: (o as TriggerObject).enabled,
    comment: own(o)?.text ?? null,
  }),
  write(base, v, a) {
    const cur = base as TriggerObject | null
    const name = need(v, 'name', 'The name')
    let def = need(v, 'definition', 'The definition').trim().replace(/;$/, '')
    if (cur && cur.name !== name && def === cur.def)
      def = def.replace(` TRIGGER ${qi(cur.name)} `, ` TRIGGER ${qi(name)} `)
    const o: TriggerObject = {
      ...(cur ?? { ...fresh(a, 'trigger'), kind: 'trigger', parentKey: null }),
      schema: a.schema,
      name,
      tableSchema: a.schema ?? '',
      tableName: a.table ?? '',
      def,
      enabled: text(v, 'enabled') ?? 'O',
    }
    o.comments = withComment(
      o,
      'trigger',
      `${qi(name)} on ${qn(a.schema, a.table ?? '')}`,
      text(v, 'comment'),
    )
    return wanted(o)
  },
}

const rule: Kind = {
  spec: {
    kind: 'rule',
    label: 'Rule',
    labelPlural: 'Rules',
    parentKinds: ['table', 'view'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [NAME, DEFINED('rule', 'CREATE RULE'), FIRES, COMMENT],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'rule',
  refName: (o) => o.name,
  read: (o) => ({
    name: o.name,
    definition: (o as RuleObject).def,
    enabled: (o as RuleObject).enabled,
    comment: own(o)?.text ?? null,
  }),
  write(base, v, a) {
    const cur = base as RuleObject | null
    const name = need(v, 'name', 'The name')
    let def = need(v, 'definition', 'The definition').trim()
    if (cur && cur.name !== name && def === cur.def)
      def = def.replace(` RULE ${qi(cur.name)} `, ` RULE ${qi(name)} `)
    const o: RuleObject = {
      ...(cur ?? { ...fresh(a, 'rule'), kind: 'rule' }),
      schema: a.schema,
      name,
      tableSchema: a.schema ?? '',
      tableName: a.table ?? '',
      def,
      enabled: text(v, 'enabled') ?? 'O',
    }
    o.comments = withComment(o, 'rule', `${qi(name)} on ${qn(a.schema, a.table ?? '')}`, text(v, 'comment'))
    return wanted(o)
  },
}

const policy: Kind = {
  spec: {
    kind: 'policy',
    label: 'Policy',
    labelPlural: 'Policies',
    parentKinds: ['table'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      p('select', 'command', 'For', {
        options: choices(
          ['*', 'All commands'],
          ['r', 'SELECT'],
          ['a', 'INSERT'],
          ['w', 'UPDATE'],
          ['d', 'DELETE'],
        ),
        default: '*',
        help: 'Another command drops the policy and creates it again.',
      }),
      p('boolean', 'permissive', 'Permissive', {
        default: 'true',
        help: 'Permissive policies are combined with OR, restrictive ones with AND.',
      }),
      p('text', 'roles', 'Roles', { help: 'Separated by commas; empty for PUBLIC.' }),
      p('expression', 'using', 'Rows visible (USING)'),
      p('expression', 'withCheck', 'Rows that may be written (WITH CHECK)'),
      COMMENT,
    ],
  },
  is: (o) => o.kind === 'policy',
  refName: (o) => o.name,
  read(o) {
    const x = o as PolicyObject
    return {
      name: x.name,
      command: x.command,
      permissive: flag(x.permissive),
      roles: x.roles.length > 0 ? x.roles.join(', ') : null,
      using: x.using,
      withCheck: x.withCheck,
      comment: own(o)?.text ?? null,
    }
  },
  write(base, v, a) {
    const name = need(v, 'name', 'The name')
    const o: PolicyObject = {
      ...((base as PolicyObject | null) ?? { ...fresh(a, 'policy'), kind: 'policy' }),
      schema: a.schema,
      name,
      tableSchema: a.schema ?? '',
      tableName: a.table ?? '',
      command: text(v, 'command') ?? '*',
      permissive: v.permissive !== 'false',
      roles: lines(text(v, 'roles')),
      using: text(v, 'using'),
      withCheck: text(v, 'withCheck'),
    }
    o.comments = withComment(o, 'policy', `${qi(name)} on ${qn(a.schema, a.table ?? '')}`, text(v, 'comment'))
    return wanted(o)
  },
}

// ── views ──────────────────────────────────────────────────────────────────────────────────────

const optionValue = (options: string[], name: string): string | null =>
  options.find((o) => o.startsWith(`${name}=`))?.slice(name.length + 1) ?? null

function viewKind(kind: 'view' | 'matview'): Kind {
  const model = kind === 'view' ? 'view' : 'materializedView'
  const query = p('textarea', 'definition', 'Query', {
    required: true,
    help:
      kind === 'view'
        ? 'The SELECT. A query with the same columns (or more at the end) replaces the view in place; otherwise the view is dropped and created again, with the views on it.'
        : 'The SELECT. Changing it drops the materialized view and creates it again, with its indexes.',
  })
  const properties: PropertySpec[] =
    kind === 'view'
      ? [
          NAME,
          SCHEMA,
          OWNER,
          query,
          p('boolean', 'securityBarrier', 'Security barrier', {
            default: 'false',
            help: 'Conditions of the view are applied before those of the query that uses it.',
          }),
          p('boolean', 'securityInvoker', 'Run as the caller (security invoker)', { default: 'false' }),
          p('select', 'checkOption', 'Check option', {
            options: choices(['', 'None'], ['local', 'Local'], ['cascaded', 'Cascaded']),
            default: '',
            help: 'Rows written through the view must be visible through it.',
          }),
          COMMENT,
        ]
      : [
          NAME,
          SCHEMA,
          OWNER,
          query,
          p('boolean', 'populated', 'With data', {
            default: 'true',
            help: 'Turning it on refreshes the view; turning it off throws its contents away.',
          }),
          p('textarea', 'options', 'Storage parameters', { help: 'One per line.' }),
          COMMENT,
        ]
  return {
    spec: {
      kind,
      label: kind === 'view' ? 'View' : 'Materialized view',
      labelPlural: kind === 'view' ? 'Views' : 'Materialized views',
      parentKinds: ['schema'],
      actions: ['create', 'alter', 'rename', 'drop', 'comment'],
      properties,
      dropOptions: CASCADE,
    },
    is: (o) => o.kind === model,
    refName: (o) => o.name,
    read(o) {
      const x = o as ViewObject
      return kind === 'view'
        ? {
            ...common(x),
            definition: x.def,
            securityBarrier: flag(optionValue(x.options, 'security_barrier') === 'true'),
            securityInvoker: flag(optionValue(x.options, 'security_invoker') === 'true'),
            checkOption: optionValue(x.options, 'check_option') ?? '',
          }
        : { ...common(x), definition: x.def, populated: flag(x.populated), options: optionsText(x.options) }
    },
    write(base, v, a) {
      const cur = base as ViewObject | null
      const def = need(v, 'definition', 'The query').trim().replace(/;$/, '')
      const options =
        kind === 'view'
          ? [
              ...(yes(v, 'securityBarrier') ? ['security_barrier=true'] : []),
              ...(yes(v, 'securityInvoker') ? ['security_invoker=true'] : []),
              ...(text(v, 'checkOption') !== null ? [`check_option=${text(v, 'checkOption')}`] : []),
            ]
          : lines(text(v, 'options'))
      const o: ViewObject = {
        ...(cur ?? { ...fresh(a, model), kind: model, accessMethod: null, columns: [] }),
        schema: text(v, 'schema') ?? a.schema,
        name: need(v, 'name', 'The name'),
        owner: text(v, 'owner') ?? cur?.owner ?? null,
        def,
        // the columns of a changed query are not known here: the planner then takes the safe way
        columns:
          cur && cur.def === def
            ? cur.columns
            : cur
              ? [...cur.columns.map((c) => ({ ...c, type: '?' }))]
              : [],
        options,
        populated: kind === 'view' ? false : v.populated !== 'false',
      }
      o.comments = withComment(
        o,
        kind === 'view' ? 'view' : 'materialized view',
        qn(o.schema, o.name),
        text(v, 'comment'),
      )
      return wanted(o)
    },
  }
}

// ── routines ───────────────────────────────────────────────────────────────────────────────────

const routine: Kind = {
  spec: {
    kind: 'function',
    label: 'Function or procedure',
    labelPlural: 'Functions and procedures',
    covers: ['function', 'procedure'],
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      p('text', 'name', 'Name', { required: true, help: 'Without the arguments.' }),
      SCHEMA,
      OWNER,
      p('textarea', 'definition', 'Definition', {
        required: true,
        parts: partsSpec('routine'),
        help: 'CREATE OR REPLACE FUNCTION or PROCEDURE …, as the server prints it: arguments, result, language, volatility, STRICT, SECURITY DEFINER, PARALLEL, COST, ROWS, SET and the body. A change of the result type or of argument names drops the routine and creates it again.',
      }),
      COMMENT,
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'function' && o.def !== null,
  refName: (o) => `${o.name}(${(o as FunctionObject).identityArguments})`,
  read: (o) => ({ ...common(o), definition: (o as FunctionObject).def }),
  write(base, v, a) {
    const cur = base as FunctionObject | null
    const name = need(v, 'name', 'The name')
    const schema = text(v, 'schema') ?? a.schema
    let def = need(v, 'definition', 'The definition').trim().replace(/;$/, '')
    if (!/^CREATE (OR REPLACE )?(FUNCTION|PROCEDURE) /i.test(def))
      refuse('The definition is a CREATE FUNCTION or CREATE PROCEDURE statement')
    if (cur && def === (cur.def ?? '').trim() && (cur.name !== name || cur.schema !== schema))
      def = def.replace(` ${qn(cur.schema, cur.name)}(`, ` ${qn(schema, name)}(`)
    const args = /\((.*)\)$/s.exec(a.name)?.[1] ?? ''
    const o: FunctionObject = {
      ...(cur ?? { ...fresh(a, 'function'), kind: 'function', aggregate: null, identityArguments: args }),
      schema,
      name,
      owner: text(v, 'owner') ?? cur?.owner ?? null,
      variety: / PROCEDURE /i.test(def.slice(0, 40)) ? 'p' : cur?.variety === 'w' ? 'w' : 'f',
      def: `${def.replace(/^CREATE (OR REPLACE )?/i, 'CREATE OR REPLACE ')}\n`,
    }
    if (cur && `${def}\n` === cur.def) o.def = cur.def
    o.comments = withComment(
      o,
      o.variety === 'p' ? 'procedure' : 'function',
      `${qn(schema, name)}(${o.identityArguments})`,
      text(v, 'comment'),
    )
    return wanted(o)
  },
}

// ── types ──────────────────────────────────────────────────────────────────────────────────────

const blankType = (a: Address): TypeObject => ({
  ...fresh(a, 'type'),
  kind: 'type',
  schema: a.schema,
  name: a.name,
  owner: null,
  variety: 'e',
  baseOptions: [],
  labels: [],
  attributes: [],
  baseType: null,
  notNull: false,
  defaultExpr: null,
  collation: null,
  notNullName: null,
  constraints: [],
  subtype: null,
  subtypeOpclass: null,
  canonical: null,
  subtypeDiff: null,
  multirangeName: null,
})

const type: Kind = {
  spec: {
    kind: 'type',
    label: 'Type',
    labelPlural: 'Types',
    covers: ['type', 'domain'],
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      OWNER,
      p('select', 'variety', 'Kind', {
        ...CREATE,
        options: choices(['e', 'Enum'], ['d', 'Domain'], ['c', 'Composite'], ['r', 'Range']),
        default: 'e',
      }),
      p('textarea', 'labels', 'Labels', {
        group: 'Enum',
        help: 'One per line, in sort order. Labels can be added anywhere and renamed in place; PostgreSQL cannot remove or reorder them.',
      }),
      p('type', 'baseType', 'Base type', { ...CREATE, group: 'Domain' }),
      p('expression', 'default', 'Default', { group: 'Domain' }),
      p('boolean', 'notNull', 'Not null', { group: 'Domain', default: 'false' }),
      p('list', 'constraints', 'Checks', {
        group: 'Domain',
        item: [
          NAME,
          p('expression', 'definition', 'Definition', {
            required: true,
            help: 'CHECK (VALUE > 0); end with NOT VALID to check new values only.',
          }),
        ],
      }),
      p('list', 'attributes', 'Attributes', {
        group: 'Composite',
        item: [
          NAME,
          p('text', 'was', 'Current name', { on: ['alter'] }),
          p('type', 'type', 'Type', { required: true }),
          p('text', 'collation', 'Collation'),
        ],
      }),
      p('type', 'subtype', 'Subtype', { ...CREATE, group: 'Range' }),
      COMMENT,
      ...HOW.slice(0, 1),
    ],
    dropOptions: CASCADE,
  },
  is: (o) => o.kind === 'type' && ['e', 'd', 'c', 'r'].includes(o.variety),
  refName: (o) => o.name,
  read(o) {
    const t = o as TypeObject
    return {
      ...common(t),
      variety: t.variety,
      labels: t.labels.length > 0 ? t.labels.join('\n') : null,
      baseType: t.baseType,
      default: t.defaultExpr,
      notNull: flag(t.notNull),
      constraints: listOf(t.constraints.map((k) => ({ name: k.name, definition: k.def }))),
      attributes: listOf(
        t.attributes.map((x) => ({
          name: x.name,
          was: x.name,
          type: x.type,
          collation: x.collation ?? null,
        })),
      ),
      subtype: t.subtype,
    }
  },
  write(base, v, a) {
    const cur = base as TypeObject | null
    const t: TypeObject = structuredClone(cur ?? blankType(a))
    t.name = need(v, 'name', 'The name')
    t.schema = text(v, 'schema') ?? a.schema
    t.owner = text(v, 'owner') ?? t.owner ?? null
    if (!cur) t.variety = (text(v, 'variety') ?? 'e') as TypeObject['variety']
    const columnRenames: Wanted['columnRenames'] = []
    if (t.variety === 'e')
      t.labels = (text(v, 'labels') ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '')
    if (t.variety === 'd') {
      if (!cur) t.baseType = need(v, 'baseType', 'The base type')
      t.defaultExpr = text(v, 'default')
      t.notNull = yes(v, 'notNull')
      t.constraints = items(v, 'constraints').map((k) => {
        const def = need(k, 'definition', 'The definition of a check').trim()
        return { name: need(k, 'name', 'The name of a check'), def, validated: !/ NOT VALID$/i.test(def) }
      })
    }
    if (t.variety === 'c')
      t.attributes = items(v, 'attributes').map((x) => {
        const name = need(x, 'name', 'The name of an attribute')
        const was = text(x, 'was') ?? name
        const before = cur?.attributes.find((c) => c.name === was)
        if (before && was !== name) columnRenames.push({ from: was, to: name })
        return {
          ...(before ?? {}),
          name,
          type: need(x, 'type', `The type of attribute "${name}"`),
          collation: text(x, 'collation'),
        } as TypeObject['attributes'][number]
      })
    if (t.variety === 'r' && !cur) t.subtype = need(v, 'subtype', 'The subtype')
    t.comments = withComment(t, 'type', qn(t.schema, t.name), text(v, 'comment'))
    return { object: t, columnRenames, using: {} }
  },
}

const eventTrigger: Kind = {
  spec: {
    kind: 'event-trigger',
    label: 'Event trigger',
    labelPlural: 'Event triggers',
    parentKinds: ['database'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      OWNER,
      p('select', 'event', 'Event', {
        options: choices(
          ['ddl_command_start', 'A DDL command starts'],
          ['ddl_command_end', 'A DDL command ends'],
          ['sql_drop', 'Objects are dropped'],
          ['table_rewrite', 'A table is rewritten'],
          ['login', 'A session logs in (17+)'],
        ),
        default: 'ddl_command_end',
      }),
      p('textarea', 'tags', 'Only for these commands', {
        help: 'Command tags such as CREATE TABLE, one per line; empty for all.',
      }),
      p('text', 'function', 'Function', {
        required: true,
        help: 'schema.name of a function that returns event_trigger.',
      }),
      FIRES,
      COMMENT,
    ],
  },
  is: (o) => o.kind === 'eventTrigger',
  refName: (o) => o.name,
  read(o) {
    const e = o as EventTriggerObject
    return {
      name: e.name,
      owner: e.owner ?? null,
      event: e.event,
      tags: e.tags.length > 0 ? e.tags.join('\n') : null,
      function: e.func,
      enabled: e.enabled,
      comment: own(o)?.text ?? null,
    }
  },
  write(base, v, a) {
    const cur = base as EventTriggerObject | null
    const name = need(v, 'name', 'The name')
    const func = need(v, 'function', 'The function')
    const o: EventTriggerObject = {
      ...(cur ?? { ...fresh(a, 'eventTrigger'), kind: 'eventTrigger' }),
      schema: null,
      name,
      owner: text(v, 'owner') ?? cur?.owner ?? null,
      event: text(v, 'event') ?? 'ddl_command_end',
      tags: (text(v, 'tags') ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== ''),
      func: cur && func === cur.func ? cur.func : func.replace(/\(\)$/, ''),
      enabled: text(v, 'enabled') ?? 'O',
    }
    o.comments = withComment(o, 'event trigger', qi(name), text(v, 'comment'))
    return wanted(o)
  },
}

export const KINDS: readonly Kind[] = [
  table,
  constraint,
  index,
  trigger,
  rule,
  policy,
  viewKind('view'),
  viewKind('matview'),
  routine,
  type,
  eventTrigger,
]
export const kindOf = (kind: string): Kind | undefined => KINDS.find((k) => k.spec.kind === kind)
export { onTable }

/** What the kinds of ./more-kinds.ts are built from. */
export const kindParts = {
  p,
  text,
  need,
  flag,
  lines,
  choices,
  NAME,
  OWNER,
  COMMENT,
  CASCADE,
  own,
  withComment,
  fresh,
  optionsText,
  wanted,
  table,
} as const
