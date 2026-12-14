/**
 * The object kinds of SQL Server that have a create, alter and drop form: databases, schemas,
 * tables, views, procedures, functions, triggers, indexes, constraints, sequences, synonyms and
 * user-defined types. Each kind reads an object as form values and writes the batches of a change.
 *
 * A view, a procedure, a function and a trigger are kept by the server as the text they were
 * created with: the form has that text, and an alteration sends it as `ALTER`. A rename goes
 * through sp_rename and is followed by that `ALTER` under the new name, because sp_rename leaves
 * the stored text naming the old one.
 */
import type { Cell } from '@bettermyadmin/engine-api'
import { type ModuleKind, lexTsql, moduleHeader, rewriteModule, unquoteName } from '@bettermyadmin/mssql-sql'
import { declaredType } from '../catalog.ts'
import type { MssqlSession } from '../session.ts'
import { atLeastMajor } from '../version.ts'
import {
  type Address,
  COMMENT,
  type Kind,
  type Listed,
  NAME,
  type PropertyLevels,
  SCHEMA,
  type Values,
  bit,
  choices,
  commentStatements,
  mssqlFlag as flag,
  lit,
  missing,
  need,
  mssqlOneOf as oneOf,
  orNull,
  p,
  paren,
  q,
  mssqlQn as qn,
  refuse,
  rename,
  same,
  str,
  mssqlText as text,
  transfer,
  whole,
  yes,
} from './common.ts'
import {
  CONSTRAINT_PARTS,
  INDEX_KEY_PARTS,
  mssqlComposeIndexColumns as composeIndexColumns,
  mssqlDefinitionText as definitionText,
  mssqlParseIndexColumns as parseIndexColumns,
} from './parts.ts'
import {
  type IndexState,
  type TableState,
  mssqlAlterTable as alterTable,
  mssqlCreateTable as createTable,
  foreignDefinition,
  keyColumns,
  keyDefinition,
  readTable,
  tableValues,
} from './table.ts'

const one = async <T>(found: Promise<T | undefined>, what: string): Promise<T> =>
  (await found) ?? missing(what)

// ── databases ──────────────────────────────────────────────────────────────────────────────────

const RECOVERY = ['FULL', 'BULK_LOGGED', 'SIMPLE']
const DATABASES = `
SELECT d.name, d.collation_name, SUSER_SNAME(d.owner_sid), d.recovery_model_desc,
       CONVERT(nvarchar(10), d.compatibility_level), CONVERT(nvarchar(1), d.is_read_only), d.state_desc
  FROM sys.databases d`

const databaseValues = (r: Cell[]): Record<string, Cell> => ({
  name: str(r[0]),
  collation: orNull(r[1]),
  owner: orNull(r[2]),
  recoveryModel: orNull(r[3]),
  compatibilityLevel: orNull(r[4]),
  readOnly: flag(bit(r[5])),
  state: orNull(r[6]),
})

const collation = (c: string): string => (/^[A-Za-z0-9_]+$/.test(c) ? c : refuse(`"${c}" is no collation`))

function databaseSettings(name: string, v: Values, cur: Values | null): string[] {
  const out: string[] = []
  const changed = (key: string) =>
    v[key] !== undefined && (cur === null ? text(v, key) !== null : !same(v[key], cur[key]))
  if (cur !== null && changed('collation') && text(v, 'collation') !== null)
    out.push(`ALTER DATABASE ${q(name)} COLLATE ${collation(need(v, 'collation', 'The collation'))}`)
  if (cur !== null && changed('owner') && text(v, 'owner') !== null)
    out.push(`ALTER AUTHORIZATION ON DATABASE::${q(name)} TO ${q(need(v, 'owner', 'The owner'))}`)
  if (changed('recoveryModel') && text(v, 'recoveryModel') !== null)
    out.push(
      `ALTER DATABASE ${q(name)} SET RECOVERY ${oneOf(need(v, 'recoveryModel', 'The recovery model'), RECOVERY, 'recovery model')}`,
    )
  if (changed('compatibilityLevel') && text(v, 'compatibilityLevel') !== null)
    out.push(
      `ALTER DATABASE ${q(name)} SET COMPATIBILITY_LEVEL = ${whole(v, 'compatibilityLevel', 'The compatibility level')}`,
    )
  if (v.readOnly !== undefined && yes(v, 'readOnly') !== (cur !== null && yes(cur, 'readOnly')))
    out.push(
      `ALTER DATABASE ${q(name)} SET ${yes(v, 'readOnly') ? 'READ_ONLY' : 'READ_WRITE'} WITH ROLLBACK IMMEDIATE`,
    )
  return out
}

const database: Kind = {
  level: 'server',
  reads: ['state'],
  spec: {
    kind: 'database',
    label: 'Database',
    labelPlural: 'Databases',
    parentKinds: [],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      NAME,
      p('text', 'collation', 'Collation', { help: 'Empty: the collation of the server.' }),
      p('text', 'owner', 'Owner', { on: ['alter'] }),
      p('select', 'recoveryModel', 'Recovery model', {
        options: choices(
          ['', 'Default'],
          ['FULL', 'Full'],
          ['BULK_LOGGED', 'Bulk-logged'],
          ['SIMPLE', 'Simple'],
        ),
        default: '',
      }),
      p('integer', 'compatibilityLevel', 'Compatibility level', {
        help: '140: SQL Server 2017, 150: 2019, 160: 2022, 170: 2025.',
      }),
      p('boolean', 'readOnly', 'Read-only', {
        default: 'false',
        on: ['alter'],
        help: 'Changing it ends the transactions other connections have open in the database.',
      }),
    ],
    dropOptions: [
      p('boolean', 'force', 'Disconnect its sessions first (SINGLE_USER WITH ROLLBACK IMMEDIATE)', {
        default: 'false',
      }),
    ],
  },
  async list(s) {
    const rows = await s.rows(`${DATABASES} WHERE HAS_DBACCESS(d.name) = 1 ORDER BY d.name`, undefined, 'ddl')
    return rows.map((r) => ({ name: str(r[0]), values: databaseValues(r) }))
  },
  async read(s, a) {
    return databaseValues(
      await one(s.row(`${DATABASES} WHERE d.name = @p0`, [a.name], 'ddl'), `database "${a.name}"`),
    )
  },
  async create(_s, a, v) {
    const c = text(v, 'collation')
    return [
      `CREATE DATABASE ${q(a.name)}${c === null ? '' : ` COLLATE ${collation(c)}`}`,
      ...databaseSettings(a.name, v, null),
    ]
  },
  async alter(s, a, v) {
    const cur = await this.read(s, a)
    const name = need(v, 'name', 'The name')
    return [
      ...(name !== a.name ? [`ALTER DATABASE ${q(a.name)} MODIFY NAME = ${q(name)}`] : []),
      ...databaseSettings(name, v, cur),
    ]
  },
  async drop(_s, a, o) {
    return [
      ...(yes(o, 'force') ? [`ALTER DATABASE ${q(a.name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`] : []),
      `DROP DATABASE ${q(a.name)}`,
    ]
  },
}

// ── schemas ────────────────────────────────────────────────────────────────────────────────────

const SCHEMAS = `
SELECT sc.name, pr.name,
       (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
         WHERE ep.class = 3 AND ep.major_id = sc.schema_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
  FROM sys.schemas sc LEFT JOIN sys.database_principals pr ON pr.principal_id = sc.principal_id`
const schemaValues = (r: Cell[]): Record<string, Cell> => ({
  name: str(r[0]),
  owner: orNull(r[1]),
  comment: orNull(r[2]),
})

const schema: Kind = {
  level: 'database',
  spec: {
    kind: 'schema',
    label: 'Schema',
    labelPlural: 'Schemas',
    parentKinds: ['database'],
    // SQL Server cannot rename a schema
    actions: ['create', 'alter', 'drop', 'comment'],
    properties: [NAME, p('text', 'owner', 'Owner', { help: 'A user or a role of the database.' }), COMMENT],
  },
  async list(s) {
    const rows = await s.rows(
      `${SCHEMAS} WHERE (sc.schema_id < 16384 OR sc.schema_id > 16399)
          AND sc.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') ORDER BY sc.name`,
      undefined,
      'ddl',
    )
    return rows.map((r) => ({ name: str(r[0]), values: schemaValues(r) }))
  },
  async read(s, a) {
    return schemaValues(
      await one(s.row(`${SCHEMAS} WHERE sc.name = @p0`, [a.name], 'ddl'), `schema "${a.name}"`),
    )
  },
  async create(_s, a, v) {
    const owner = text(v, 'owner')
    return [
      `CREATE SCHEMA ${q(a.name)}${owner === null ? '' : ` AUTHORIZATION ${q(owner)}`}`,
      ...commentStatements([['SCHEMA', a.name]], null, text(v, 'comment')),
    ]
  },
  async alter(s, a, v) {
    const cur = await this.read(s, a)
    if (need(v, 'name', 'The name') !== a.name) refuse('SQL Server cannot rename a schema')
    const owner = text(v, 'owner')
    return [
      ...(owner !== null && owner !== cur.owner
        ? [`ALTER AUTHORIZATION ON SCHEMA::${q(a.name)} TO ${q(owner)}`]
        : []),
      ...(v.comment !== undefined
        ? commentStatements([['SCHEMA', a.name]], orNull(cur.comment), text(v, 'comment'))
        : []),
    ]
  },
  async drop(_s, a) {
    return [`DROP SCHEMA ${q(a.name)}`]
  },
}

// ── tables ─────────────────────────────────────────────────────────────────────────────────────

const COLUMN = [
  NAME,
  p('text', 'was', 'Current name', {
    on: ['alter'],
    hidden: true,
    help: 'Left as it is, a changed name renames the column and keeps its data.',
  }),
  p('type', 'type', 'Type', {
    help: 'With its length or precision: nvarchar(50), decimal(10,2). Empty for a computed column.',
  }),
  p('boolean', 'notNull', 'Not null', { default: 'false' }),
  p('boolean', 'primaryKey', 'Primary key', { default: 'false' }),
  p('expression', 'default', 'Default'),
  p('text', 'defaultName', 'Default constraint', {
    help: 'The name of the constraint that holds the default; empty: the server names it.',
  }),
  p('boolean', 'identity', 'Identity', {
    default: 'false',
    help: 'The server numbers the column. Set when the column is made.',
  }),
  p('integer', 'seed', 'Seed'),
  p('integer', 'increment', 'Increment'),
  p('expression', 'computed', 'Computed as', {
    help: 'An expression over other columns: the column holds no value of its own.',
  }),
  p('boolean', 'persisted', 'Persisted', {
    default: 'false',
    help: 'A computed column whose values are stored.',
  }),
  p('text', 'collation', 'Collation'),
  COMMENT,
]

const listTables = async (s: MssqlSession, parent: Address, code: string): Promise<Listed[]> => {
  const rows = await s.rows(
    `SELECT o.name,
            (SELECT CONVERT(nvarchar(20), SUM(pt.rows)) FROM sys.partitions pt WHERE pt.object_id = o.object_id AND pt.index_id IN (0, 1)),
            (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
              WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
       FROM sys.objects o JOIN sys.schemas sc ON sc.schema_id = o.schema_id
      WHERE sc.name = @p0 AND o.type = '${code}' AND o.is_ms_shipped = 0 ORDER BY o.name`,
    [parent.schema],
    'ddl',
  )
  return rows.map((r) => ({
    name: str(r[0]),
    values: { name: str(r[0]), ...(code === 'U' ? { rows: orNull(r[1]) } : {}), comment: orNull(r[2]) },
  }))
}

const table: Kind = {
  level: 'schema',
  spec: {
    kind: 'table',
    label: 'Table',
    labelPlural: 'Tables',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      p('list', 'columns', 'Columns', {
        item: COLUMN,
        help: 'New columns come last: SQL Server cannot move a column.',
      }),
      COMMENT,
    ],
  },
  list: (s, parent) => listTables(s, parent, 'U'),
  async read(s, a) {
    return tableValues(await readTable(s, a.schema as string, a.name))
  },
  async create(_s, a, v) {
    return createTable(a, v)
  },
  async alter(s, a, v) {
    return alterTable(await readTable(s, a.schema as string, a.name), v)
  },
  async drop(_s, a) {
    return [`DROP TABLE ${qn(a.schema as string, a.name)}`]
  },
}

// ── views, procedures, functions and triggers: modules ─────────────────────────────────────────

interface ModuleSpec {
  kind: ModuleKind
  label: string
  labelPlural: string
  codes: readonly string[]
  /** The word of DROP and of the extended property level. */
  word: string
  template: string
}

const MODULE = (m: ModuleSpec) => `
SELECT o.name, sc.name, m.definition,
       (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
         WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'),
       RTRIM(o.type), CONVERT(nvarchar(1), tr.is_disabled), po.name, RTRIM(po.type)
  FROM sys.objects o
  JOIN sys.schemas sc ON sc.schema_id = o.schema_id
  LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
  LEFT JOIN sys.triggers tr ON tr.object_id = o.object_id
  LEFT JOIN sys.objects po ON po.object_id = o.parent_object_id AND o.type IN ('TR', 'TA')
 WHERE o.type IN (${m.codes.map((c) => `'${c}'`).join(', ')}) AND o.is_ms_shipped = 0`

function moduleKind(m: ModuleSpec): Kind {
  const onTable = m.kind === 'trigger'
  const values = (r: Cell[]): Record<string, Cell> => ({
    name: str(r[0]),
    ...(onTable ? { enabled: flag(!bit(r[5])) } : { schema: str(r[1]) }),
    definition: orNull(r[2]),
    comment: orNull(r[3]),
  })
  const levels = (a: Address, parentCode: string | null): PropertyLevels =>
    onTable
      ? [
          ['SCHEMA', a.schema as string],
          [parentCode === 'V' ? 'VIEW' : 'TABLE', a.table as string],
          ['TRIGGER', a.name],
        ]
      : [
          ['SCHEMA', a.schema as string],
          [m.word, a.name],
        ]
  const row = (s: MssqlSession, a: Address) =>
    one(
      s.row(
        `${MODULE(m)} AND sc.name = @p0 AND o.name = @p1${onTable ? ' AND po.name = @p2' : ''}`,
        onTable ? [a.schema, a.name, a.table] : [a.schema, a.name],
        'ddl',
      ),
      `${m.kind} "${a.schema}.${a.name}"`,
    )
  /** The text of the form as a statement of this kind, under the object's own name. */
  const written = (
    definition: string,
    a: Address,
    verb: 'CREATE' | 'ALTER',
    name: string,
    toSchema: string,
  ) => {
    const h = moduleHeader(definition)
    if (h === null || h.kind !== m.kind)
      return refuse(`The definition of a ${m.kind} starts with CREATE ${m.word}`)
    if (onTable && (h.on === null || h.onEnd === 0)) refuse('The trigger does not say which table it is on')
    return rewriteModule(definition, {
      verb,
      name: [toSchema, name],
      ...(onTable ? { on: [a.schema as string, a.table as string] } : {}),
    }) as string
  }
  return {
    level: onTable ? 'table' : 'schema',
    spec: {
      kind: m.kind,
      label: m.label,
      labelPlural: m.labelPlural,
      parentKinds: onTable ? ['table', 'view'] : ['schema'],
      actions: ['create', 'alter', 'rename', 'drop', 'comment'],
      properties: [
        NAME,
        ...(onTable ? [] : [SCHEMA]),
        p('textarea', 'definition', 'Definition', {
          required: true,
          default: m.template,
          help: `The whole statement, as the server keeps it: CREATE ${m.word} … The name in it follows the Name field.`,
        }),
        ...(onTable ? [p('boolean', 'enabled', 'Enabled', { default: 'true' })] : []),
        COMMENT,
      ],
    },
    async list(s, parent) {
      const rows = await s.rows(
        `${MODULE(m)} AND sc.name = @p0${onTable ? ' AND po.name = @p1' : ''} ORDER BY o.name`,
        onTable ? [parent.schema, parent.table] : [parent.schema],
        'ddl',
      )
      return rows.map((r) => {
        const v = values(r)
        return {
          name: str(r[0]),
          values: {
            name: v.name ?? null,
            ...(onTable ? { enabled: v.enabled ?? null } : {}),
            comment: v.comment ?? null,
          },
          features: onTable && bit(r[5]) ? ['disabled'] : [],
        }
      })
    },
    async read(s, a) {
      return values(await row(s, a))
    },
    async create(s, a, v) {
      let parentCode: string | null = null
      if (onTable) parentCode = (await readTable(s, a.schema as string, a.table as string, ['U', 'V'])).code
      const out = [written(need(v, 'definition', 'The definition'), a, 'CREATE', a.name, a.schema as string)]
      if (onTable && v.enabled === 'false')
        out.push(
          `DISABLE TRIGGER ${qn(a.schema as string, a.name)} ON ${qn(a.schema as string, a.table as string)}`,
        )
      out.push(...commentStatements(levels(a, parentCode), null, text(v, 'comment')))
      return out
    },
    async alter(s, a, v) {
      const r = await row(s, a)
      const cur = values(r)
      const name = need(v, 'name', 'The name')
      const toSchema = onTable ? (a.schema as string) : (text(v, 'schema') ?? (a.schema as string))
      const stored = orNull(cur.definition)
      const definition = text(v, 'definition')
      const out: string[] = []
      if (name !== a.name) out.push(rename(qn(a.schema as string, a.name), name, 'OBJECT'))
      if (toSchema !== a.schema) out.push(transfer(toSchema, a.schema as string, name))
      const moved = name !== a.name || toSchema !== a.schema
      const now: Address = { ...a, schema: toSchema, name }
      if (definition !== null && (moved || !same(definition, stored))) {
        out.push(written(definition, now, 'ALTER', name, toSchema))
      }
      if (onTable && v.enabled !== undefined && yes(v, 'enabled') !== yes(cur, 'enabled'))
        out.push(
          `${yes(v, 'enabled') ? 'ENABLE' : 'DISABLE'} TRIGGER ${qn(toSchema, name)} ON ${qn(a.schema as string, a.table as string)}`,
        )
      if (v.comment !== undefined)
        out.push(...commentStatements(levels(now, orNull(r[7])), orNull(cur.comment), text(v, 'comment')))
      return out
    },
    async drop(_s, a) {
      return [`DROP ${m.word} ${qn(a.schema as string, a.name)}`]
    },
  }
}

const view = moduleKind({
  kind: 'view',
  label: 'View',
  labelPlural: 'Views',
  codes: ['V'],
  word: 'VIEW',
  template: 'CREATE VIEW view_name AS\nSELECT 1 AS n',
})
const procedure = moduleKind({
  kind: 'procedure',
  label: 'Procedure',
  labelPlural: 'Procedures',
  codes: ['P'],
  word: 'PROCEDURE',
  template:
    'CREATE PROCEDURE procedure_name\n    @value int = 0\nAS\nBEGIN\n    SET NOCOUNT ON;\n    SELECT @value AS value;\nEND',
})
const fn = moduleKind({
  kind: 'function',
  label: 'Function',
  labelPlural: 'Functions',
  codes: ['FN', 'IF', 'TF'],
  word: 'FUNCTION',
  template: 'CREATE FUNCTION function_name (@value int)\nRETURNS int\nAS\nBEGIN\n    RETURN @value;\nEND',
})
const trigger = moduleKind({
  kind: 'trigger',
  label: 'Trigger',
  labelPlural: 'Triggers',
  codes: ['TR'],
  word: 'TRIGGER',
  template:
    'CREATE TRIGGER trigger_name ON table_name\nAFTER INSERT, UPDATE, DELETE\nAS\nBEGIN\n    SET NOCOUNT ON;\nEND',
})

// ── indexes ────────────────────────────────────────────────────────────────────────────────────

/** A list of column names as text (`[a], b`) as quoted names. */
function nameList(textOf: string, what: string): string[] {
  const out: string[] = []
  let expectName = true
  for (const t of lexTsql(textOf)) {
    if (t.kind === 'whitespace') continue
    if (expectName && (t.kind === 'bracketed' || t.kind === 'quoted' || t.kind === 'word')) {
      out.push(q(unquoteName(t.text)))
      expectName = false
    } else if (!expectName && t.kind === 'punctuation' && t.text === ',') expectName = true
    else refuse(`${what} is a list of column names separated by commas`)
  }
  if (expectName && out.length > 0) refuse(`${what} is a list of column names separated by commas`)
  return out
}

const INDEX_TYPES = ['NONCLUSTERED', 'CLUSTERED']

const indexValues = (ix: IndexState): Record<string, Cell> => ({
  name: ix.name,
  unique: flag(ix.unique),
  type: ix.type,
  columns: keyColumns(ix),
  include: ix.included.length > 0 ? ix.included.map(q).join(', ') : null,
  where: ix.filter,
  fillFactor: ix.fillFactor > 0 ? String(ix.fillFactor) : null,
  disabled: flag(ix.disabled),
  comment: ix.comment,
})

/** The key of an index as the catalogue reads it back: names in brackets, `DESC` where it sorts downwards. */
function indexKey(value: Cell | undefined): string {
  const written = str(definitionText('index-key', value ?? null)).trim()
  const columns = parseIndexColumns(written)
  return columns === null ? written : composeIndexColumns(columns)
}

/** `CREATE INDEX` from the values of the form. */
function indexFromValues(tableName: string, name: string, v: Values, dropExisting: boolean): string {
  const type = oneOf(text(v, 'type') ?? 'NONCLUSTERED', INDEX_TYPES, 'kind of index this form makes')
  const columns = indexKey(v.columns)
  if (columns === '') refuse('An index needs at least one column')
  let sql = `CREATE ${yes(v, 'unique') ? 'UNIQUE ' : ''}${type} INDEX ${q(name)} ON ${tableName} (${columns})`
  const include = text(v, 'include')
  if (include !== null) sql += ` INCLUDE (${nameList(include, 'Include').join(', ')})`
  const where = text(v, 'where')
  if (where !== null) sql += ` WHERE ${where.trim()}`
  const fill = whole(v, 'fillFactor', 'The fill factor')
  const withs = [
    ...(fill !== null && fill !== '0' ? [`FILLFACTOR = ${fill}`] : []),
    ...(dropExisting ? ['DROP_EXISTING = ON'] : []),
  ]
  if (withs.length > 0) sql += ` WITH (${withs.join(', ')})`
  return sql
}

const onTable = async (s: MssqlSession, a: Address): Promise<TableState> =>
  readTable(s, a.schema as string, a.table as string, ['U', 'V'])
const tableOf = (a: Address) => qn(a.schema as string, a.table as string)
const childLevels = (t: TableState, type: string, name: string): PropertyLevels => [
  ['SCHEMA', t.schema],
  [t.code === 'V' ? 'VIEW' : 'TABLE', t.name],
  [type, name],
]

const index: Kind = {
  level: 'table',
  spec: {
    kind: 'index',
    label: 'Index',
    labelPlural: 'Indexes',
    parentKinds: ['table', 'view'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      p('boolean', 'unique', 'Unique', { default: 'false' }),
      p('select', 'type', 'Kind', {
        options: choices(['NONCLUSTERED', 'Nonclustered'], ['CLUSTERED', 'Clustered']),
        default: 'NONCLUSTERED',
        help: 'A table has one clustered index: its rows are kept in that order.',
      }),
      p('expression', 'columns', 'Columns', {
        required: true,
        help: 'The key: column names, each with DESC where it sorts downwards.',
        parts: INDEX_KEY_PARTS,
      }),
      p('text', 'include', 'Include', {
        help: 'Columns stored in the index without being part of its key, separated by commas.',
      }),
      p('expression', 'where', 'Only rows where', { help: 'A filtered index.' }),
      p('integer', 'fillFactor', 'Fill factor', { help: '1 to 100; empty: the default of the server.' }),
      p('boolean', 'disabled', 'Disabled', {
        default: 'false',
        on: ['alter'],
        help: 'A disabled index is kept and not maintained; enabling it rebuilds it.',
      }),
      COMMENT,
    ],
  },
  async list(s, parent) {
    const t = await readTable(s, parent.schema as string, parent.table as string, ['U', 'V'])
    return t.indexes
      .filter((i) => !i.primary && !i.uniqueConstraint)
      .map((i) => ({ name: i.name, values: indexValues(i), features: i.disabled ? ['disabled'] : [] }))
  },
  async read(s, a) {
    const t = await onTable(s, a)
    const ix = t.indexes.find((i) => i.name === a.name && !i.primary && !i.uniqueConstraint)
    return indexValues(ix ?? missing(`index "${a.name}" on "${a.schema}.${a.table}"`))
  },
  async create(s, a, v) {
    const t = await onTable(s, a)
    return [
      indexFromValues(tableOf(a), a.name, v, false),
      ...commentStatements(childLevels(t, 'INDEX', a.name), null, text(v, 'comment')),
    ]
  },
  async alter(s, a, v) {
    const t = await onTable(s, a)
    const ix = t.indexes.find((i) => i.name === a.name && !i.primary && !i.uniqueConstraint)
    if (ix === undefined) return missing(`index "${a.name}" on "${a.schema}.${a.table}"`)
    const cur = indexValues(ix)
    const name = need(v, 'name', 'The name')
    const out: string[] = []
    if (name !== a.name) out.push(rename(`${tableOf(a)}.${q(a.name)}`, name, 'INDEX'))
    const after: Values = {
      ...v,
      ...(v.columns !== undefined ? { columns: indexKey(v.columns) } : {}),
      // the names of the included columns are read back in brackets, and a filter in parentheses
      ...(text(v, 'include') !== null
        ? { include: nameList(text(v, 'include') as string, 'Include').join(', ') }
        : {}),
      ...(text(v, 'where') !== null && same(paren(text(v, 'where') as string), cur.where)
        ? { where: cur.where ?? null }
        : {}),
    }
    const differs = (key: string) => after[key] !== undefined && !same(after[key], cur[key])
    if (['unique', 'type', 'columns', 'include', 'where', 'fillFactor'].some(differs)) {
      if (!INDEX_TYPES.includes(ix.type))
        refuse(
          `The definition of a ${ix.type.toLowerCase()} index is not changed here; drop it and make it again`,
        )
      const merged = { ...cur, ...after }
      if (differs('type')) {
        // a clustered index does not become a nonclustered one in place
        out.push(`DROP INDEX ${q(name)} ON ${tableOf(a)}`, indexFromValues(tableOf(a), name, merged, false))
      } else out.push(indexFromValues(tableOf(a), name, merged, true))
      if (yes(merged, 'disabled')) out.push(`ALTER INDEX ${q(name)} ON ${tableOf(a)} DISABLE`)
    } else if (v.disabled !== undefined && yes(v, 'disabled') !== ix.disabled) {
      out.push(`ALTER INDEX ${q(name)} ON ${tableOf(a)} ${yes(v, 'disabled') ? 'DISABLE' : 'REBUILD'}`)
    }
    if (v.comment !== undefined)
      out.push(...commentStatements(childLevels(t, 'INDEX', name), ix.comment, text(v, 'comment')))
    return out
  },
  async drop(_s, a) {
    return [`DROP INDEX ${q(a.name)} ON ${tableOf(a)}`]
  },
}

// ── constraints ────────────────────────────────────────────────────────────────────────────────

interface ConstraintState {
  name: string
  type: 'PRIMARY KEY' | 'UNIQUE' | 'FOREIGN KEY' | 'CHECK' | 'DEFAULT'
  definition: string
  /** null: the constraint has no switch (a key, a default). */
  enabled: boolean | null
  comment: string | null
}

function constraintsOf(t: TableState): ConstraintState[] {
  const out: ConstraintState[] = []
  for (const i of t.indexes) {
    if (!i.primary && !i.uniqueConstraint) continue
    out.push({
      name: i.name,
      type: i.primary ? 'PRIMARY KEY' : 'UNIQUE',
      definition: keyDefinition(i),
      enabled: null,
      comment: i.comment,
    })
  }
  for (const f of t.foreign)
    out.push({
      name: f.name,
      type: 'FOREIGN KEY',
      definition: foreignDefinition(f),
      enabled: !f.disabled,
      comment: f.comment,
    })
  for (const k of t.checks)
    out.push({
      name: k.name,
      type: 'CHECK',
      definition: `CHECK ${paren(k.definition)}`,
      enabled: !k.disabled,
      comment: k.comment,
    })
  for (const c of t.columns) {
    if (c.default === null) continue
    out.push({
      name: c.default.name,
      type: 'DEFAULT',
      definition: `DEFAULT ${c.default.expression} FOR ${q(c.name)}`,
      enabled: null,
      comment: null,
    })
  }
  return out
}

const constraintValues = (c: ConstraintState): Record<string, Cell> => ({
  name: c.name,
  type: c.type,
  definition: c.definition,
  enabled: c.enabled === null ? null : flag(c.enabled),
  comment: c.comment,
})

const CONSTRAINT_STARTS = /^\s*(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|DEFAULT)\b/i
const switched = (definition: string): boolean => /^\s*(FOREIGN\s+KEY|CHECK)\b/i.test(definition)

const constraint: Kind = {
  level: 'table',
  reads: ['type'],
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
        help: 'PRIMARY KEY (id), UNIQUE (a, b), FOREIGN KEY (a) REFERENCES dbo.t (id) ON DELETE CASCADE, CHECK (qty > 0) or DEFAULT (0) FOR qty.',
        parts: CONSTRAINT_PARTS,
      }),
      p('boolean', 'enabled', 'Enforced', {
        default: 'true',
        help: 'A foreign key or a check that is not enforced is kept and not checked (NOCHECK).',
      }),
      COMMENT,
    ],
    createOptions: [
      p('boolean', 'noCheck', 'Do not check the rows the table has (WITH NOCHECK)', { default: 'false' }),
    ],
  },
  async list(s, parent) {
    const t = await readTable(s, parent.schema as string, parent.table as string)
    return constraintsOf(t).map((c) => ({
      name: c.name,
      values: constraintValues(c),
      features: c.enabled === false ? ['disabled'] : [],
    }))
  },
  async read(s, a) {
    const c = constraintsOf(await onTable(s, a)).find((x) => x.name === a.name)
    return constraintValues(c ?? missing(`constraint "${a.name}" on "${a.schema}.${a.table}"`))
  },
  async create(s, a, v, o) {
    const t = await onTable(s, a)
    const definition = str(definitionText('constraint', v.definition ?? null)).trim()
    if (!CONSTRAINT_STARTS.test(definition))
      refuse('A constraint is a PRIMARY KEY, UNIQUE, FOREIGN KEY, CHECK or DEFAULT')
    const out = [
      `ALTER TABLE ${tableOf(a)}${yes(o, 'noCheck') && switched(definition) ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(a.name)} ${definition}`,
    ]
    if (v.enabled === 'false' && switched(definition))
      out.push(`ALTER TABLE ${tableOf(a)} NOCHECK CONSTRAINT ${q(a.name)}`)
    const isDefault = /^\s*DEFAULT\b/i.test(definition)
    if (!isDefault)
      out.push(...commentStatements(childLevels(t, 'CONSTRAINT', a.name), null, text(v, 'comment')))
    return out
  },
  async alter(s, a, v) {
    const t = await onTable(s, a)
    const c = constraintsOf(t).find((x) => x.name === a.name)
    if (c === undefined) return missing(`constraint "${a.name}" on "${a.schema}.${a.table}"`)
    const name = need(v, 'name', 'The name')
    const definition = str(definitionText('constraint', v.definition ?? null)).trim()
    const out: string[] = []
    const redefined = definition !== '' && !same(definition, c.definition)
    let enabled = c.enabled
    if (redefined) {
      if (!CONSTRAINT_STARTS.test(definition))
        refuse('A constraint is a PRIMARY KEY, UNIQUE, FOREIGN KEY, CHECK or DEFAULT')
      // a constraint is not altered: it goes and comes back, in the same transaction
      out.push(
        `ALTER TABLE ${tableOf(a)} DROP CONSTRAINT ${q(a.name)}`,
        `ALTER TABLE ${tableOf(a)} ADD CONSTRAINT ${q(name)} ${definition}`,
      )
      enabled = switched(definition) ? true : null
    } else if (name !== a.name) out.push(rename(qn(a.schema as string, a.name), name, 'OBJECT'))
    if (enabled !== null && v.enabled !== undefined && yes(v, 'enabled') !== enabled)
      out.push(
        `ALTER TABLE ${tableOf(a)} ${yes(v, 'enabled') ? 'WITH CHECK CHECK' : 'NOCHECK'} CONSTRAINT ${q(name)}`,
      )
    if (v.comment !== undefined && c.type !== 'DEFAULT')
      out.push(
        ...commentStatements(
          childLevels(t, 'CONSTRAINT', name),
          redefined ? null : c.comment,
          text(v, 'comment'),
        ),
      )
    return out
  },
  async drop(_s, a) {
    return [`ALTER TABLE ${tableOf(a)} DROP CONSTRAINT ${q(a.name)}`]
  },
}

// ── sequences ──────────────────────────────────────────────────────────────────────────────────

const SEQUENCE_TYPES = ['tinyint', 'smallint', 'int', 'bigint']
const SEQUENCES = (lastUsed: boolean) => `
SELECT sq.name, sc.name,
       CASE WHEN t.name IN ('decimal', 'numeric') THEN t.name + '(' + CONVERT(nvarchar(10), sq.precision) + ',0)' ELSE t.name END,
       CONVERT(nvarchar(40), sq.start_value), CONVERT(nvarchar(40), sq.increment),
       CONVERT(nvarchar(40), sq.minimum_value), CONVERT(nvarchar(40), sq.maximum_value),
       CONVERT(nvarchar(1), sq.is_cycling), CONVERT(nvarchar(1), sq.is_cached), CONVERT(nvarchar(20), sq.cache_size),
       ${lastUsed ? 'CONVERT(nvarchar(40), sq.last_used_value)' : 'NULL'},
       (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
         WHERE ep.class = 1 AND ep.major_id = sq.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'),
       pr.name
  FROM sys.sequences sq
  JOIN sys.schemas sc ON sc.schema_id = sq.schema_id
  JOIN sys.types t ON t.user_type_id = sq.system_type_id
  LEFT JOIN sys.database_principals pr ON pr.principal_id = ISNULL(sq.principal_id, sc.principal_id)`

const sequenceValues = (r: Cell[]): Record<string, Cell> => ({
  name: str(r[0]),
  schema: str(r[1]),
  dataType: str(r[2]),
  start: orNull(r[3]),
  increment: orNull(r[4]),
  min: orNull(r[5]),
  max: orNull(r[6]),
  cycle: flag(bit(r[7])),
  // 0: no cache; empty: the size the server chooses
  cache: bit(r[8]) ? orNull(r[9]) : '0',
  lastValue: orNull(r[10]),
  comment: orNull(r[11]),
  owner: orNull(r[12]),
})

function sequenceWords(v: Values, cur: Values | null): string[] {
  const w: string[] = []
  const changed = (key: string) => v[key] !== undefined && (cur === null || !same(v[key], cur[key]))
  const n = (key: string, label: string) => whole(v, key, label)
  if (cur === null && n('start', 'The start') !== null) w.push(`START WITH ${n('start', 'The start')}`)
  if (cur !== null && n('restart', 'The restart value') !== null)
    w.push(`RESTART WITH ${n('restart', 'The restart value')}`)
  if (changed('increment') && n('increment', 'The increment') !== null)
    w.push(`INCREMENT BY ${n('increment', 'The increment')}`)
  if (changed('min'))
    w.push(n('min', 'The minimum') === null ? 'NO MINVALUE' : `MINVALUE ${n('min', 'The minimum')}`)
  if (changed('max'))
    w.push(n('max', 'The maximum') === null ? 'NO MAXVALUE' : `MAXVALUE ${n('max', 'The maximum')}`)
  if (v.cycle !== undefined && (cur === null ? yes(v, 'cycle') : yes(v, 'cycle') !== yes(cur, 'cycle')))
    w.push(yes(v, 'cycle') ? 'CYCLE' : 'NO CYCLE')
  if (changed('cache')) {
    const cache = n('cache', 'The cache')
    w.push(cache === null ? 'CACHE' : cache === '0' ? 'NO CACHE' : `CACHE ${cache}`)
  }
  return w
}

const sequence: Kind = {
  level: 'schema',
  reads: ['lastValue', 'owner'],
  spec: {
    kind: 'sequence',
    label: 'Sequence',
    labelPlural: 'Sequences',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      p('select', 'dataType', 'Type', {
        options: choices(...SEQUENCE_TYPES),
        default: 'bigint',
        fixed: true,
      }),
      p('integer', 'start', 'Start', { fixed: true }),
      p('integer', 'increment', 'Increment', { default: '1' }),
      p('integer', 'min', 'Minimum'),
      p('integer', 'max', 'Maximum'),
      p('integer', 'cache', 'Cache', { help: '0: no cache; empty: the size the server chooses.' }),
      p('boolean', 'cycle', 'Cycle', { default: 'false' }),
      p('integer', 'restart', 'Restart with', { on: ['alter'] }),
      COMMENT,
    ],
  },
  async list(s, parent) {
    const rows = await s.rows(
      `${SEQUENCES(atLeastMajor(s.identity, 14))} WHERE sc.name = @p0 ORDER BY sq.name`,
      [parent.schema],
      'ddl',
    )
    return rows.map((r) => ({ name: str(r[0]), values: sequenceValues(r) }))
  },
  async read(s, a) {
    return sequenceValues(
      await one(
        s.row(
          `${SEQUENCES(atLeastMajor(s.identity, 14))} WHERE sc.name = @p0 AND sq.name = @p1`,
          [a.schema, a.name],
          'ddl',
        ),
        `sequence "${a.schema}.${a.name}"`,
      ),
    )
  },
  async create(_s, a, v) {
    const type = text(v, 'dataType')
    if (type !== null && !SEQUENCE_TYPES.includes(type) && !/^(decimal|numeric)\(\d+,0\)$/.test(type))
      refuse(`"${type}" is no type of a sequence`)
    const words = sequenceWords(v, null)
    return [
      `CREATE SEQUENCE ${qn(a.schema as string, a.name)}${type === null ? '' : ` AS ${type}`}${words.length > 0 ? ` ${words.join(' ')}` : ''}`,
      ...commentStatements(
        [
          ['SCHEMA', a.schema as string],
          ['SEQUENCE', a.name],
        ],
        null,
        text(v, 'comment'),
      ),
    ]
  },
  async alter(s, a, v) {
    const cur = await this.read(s, a)
    if (v.dataType !== undefined && !same(v.dataType, cur.dataType))
      refuse('The type of a sequence is set when it is made')
    const name = need(v, 'name', 'The name')
    const toSchema = text(v, 'schema') ?? (a.schema as string)
    const words = sequenceWords(v, cur)
    return [
      ...(words.length > 0 ? [`ALTER SEQUENCE ${qn(a.schema as string, a.name)} ${words.join(' ')}`] : []),
      ...(v.comment !== undefined
        ? commentStatements(
            [
              ['SCHEMA', a.schema as string],
              ['SEQUENCE', a.name],
            ],
            orNull(cur.comment),
            text(v, 'comment'),
          )
        : []),
      ...(name !== a.name ? [rename(qn(a.schema as string, a.name), name, 'OBJECT')] : []),
      ...(toSchema !== a.schema ? [transfer(toSchema, a.schema as string, name)] : []),
    ]
  },
  async drop(_s, a) {
    return [`DROP SEQUENCE ${qn(a.schema as string, a.name)}`]
  },
}

// ── synonyms ───────────────────────────────────────────────────────────────────────────────────

const SYNONYMS = `
SELECT sy.name, sc.name, sy.base_object_name,
       (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
         WHERE ep.class = 1 AND ep.major_id = sy.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
  FROM sys.synonyms sy JOIN sys.schemas sc ON sc.schema_id = sy.schema_id`
const synonymValues = (r: Cell[]): Record<string, Cell> => ({
  name: str(r[0]),
  schema: str(r[1]),
  target: orNull(r[2]),
  comment: orNull(r[3]),
})
/** The object a synonym stands for, as written: one to four names with dots. */
function synonymTarget(v: Values): string {
  const written = need(v, 'target', 'The object the synonym stands for')
  let expectName = true
  let parts = 0
  for (const t of lexTsql(written)) {
    if (t.kind === 'whitespace') continue
    if (expectName && (t.kind === 'bracketed' || t.kind === 'quoted' || t.kind === 'word')) {
      parts++
      expectName = false
    } else if (!expectName && t.kind === 'punctuation' && t.text === '.') expectName = true
    else
      refuse(
        'A synonym stands for an object named as schema.name, database.schema.name or with a server before it',
      )
  }
  if (expectName || parts > 4)
    refuse(
      'A synonym stands for an object named as schema.name, database.schema.name or with a server before it',
    )
  return written.trim()
}

const synonym: Kind = {
  level: 'schema',
  spec: {
    kind: 'synonym',
    label: 'Synonym',
    labelPlural: 'Synonyms',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      p('text', 'target', 'Stands for', {
        required: true,
        help: 'The object the name stands for: schema.name, database.schema.name, or server.database.schema.name.',
      }),
      COMMENT,
    ],
  },
  async list(s, parent) {
    const rows = await s.rows(`${SYNONYMS} WHERE sc.name = @p0 ORDER BY sy.name`, [parent.schema], 'ddl')
    return rows.map((r) => ({ name: str(r[0]), values: synonymValues(r) }))
  },
  async read(s, a) {
    return synonymValues(
      await one(
        s.row(`${SYNONYMS} WHERE sc.name = @p0 AND sy.name = @p1`, [a.schema, a.name], 'ddl'),
        `synonym "${a.schema}.${a.name}"`,
      ),
    )
  },
  async create(_s, a, v) {
    return [
      `CREATE SYNONYM ${qn(a.schema as string, a.name)} FOR ${synonymTarget(v)}`,
      ...commentStatements(
        [
          ['SCHEMA', a.schema as string],
          ['SYNONYM', a.name],
        ],
        null,
        text(v, 'comment'),
      ),
    ]
  },
  async alter(s, a, v) {
    const cur = await this.read(s, a)
    const name = need(v, 'name', 'The name')
    const toSchema = text(v, 'schema') ?? (a.schema as string)
    const out: string[] = []
    const levels = (n: string): PropertyLevels => [
      ['SCHEMA', a.schema as string],
      ['SYNONYM', n],
    ]
    if (v.target !== undefined && !same(v.target, cur.target)) {
      // a synonym is not altered: it goes and comes back, and its comment with it
      out.push(
        `DROP SYNONYM ${qn(a.schema as string, a.name)}`,
        `CREATE SYNONYM ${qn(a.schema as string, name)} FOR ${synonymTarget(v)}`,
        ...commentStatements(
          levels(name),
          null,
          v.comment !== undefined ? text(v, 'comment') : orNull(cur.comment),
        ),
      )
    } else {
      if (v.comment !== undefined)
        out.push(...commentStatements(levels(a.name), orNull(cur.comment), text(v, 'comment')))
      if (name !== a.name) out.push(rename(qn(a.schema as string, a.name), name, 'OBJECT'))
    }
    if (toSchema !== a.schema) out.push(transfer(toSchema, a.schema as string, name))
    return out
  },
  async drop(_s, a) {
    return [`DROP SYNONYM ${qn(a.schema as string, a.name)}`]
  },
}

// ── user-defined types ─────────────────────────────────────────────────────────────────────────

const TYPES = `
SELECT t.name, sc.name, bt.name, CONVERT(nvarchar(10), t.max_length), CONVERT(nvarchar(10), t.precision),
       CONVERT(nvarchar(10), t.scale), CONVERT(nvarchar(1), t.is_nullable), CONVERT(nvarchar(1), t.is_table_type),
       CONVERT(nvarchar(20), tt.type_table_object_id), CONVERT(nvarchar(1), t.is_assembly_type),
       (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
         WHERE ep.class = 6 AND ep.major_id = t.user_type_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
  FROM sys.types t
  JOIN sys.schemas sc ON sc.schema_id = t.schema_id
  LEFT JOIN sys.types bt ON bt.user_type_id = t.system_type_id AND t.is_table_type = 0 AND t.is_assembly_type = 0
  LEFT JOIN sys.table_types tt ON tt.user_type_id = t.user_type_id
 WHERE t.is_user_defined = 1`

/** The columns of a table type as the lines of its definition. */
async function tableTypeColumns(
  s: MssqlSession,
  objectId: string,
): Promise<{ name: string; line: string; type: string }[]> {
  const rows = await s.rows(
    `SELECT c.name, t.name, CONVERT(nvarchar(1), t.is_user_defined), ts.name, CONVERT(nvarchar(10), c.max_length),
            CONVERT(nvarchar(10), c.precision), CONVERT(nvarchar(10), c.scale), CONVERT(nvarchar(1), c.is_nullable),
            CONVERT(nvarchar(1), c.is_identity), CONVERT(nvarchar(1),
              CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic
                                   ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                                 WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id)
                   THEN 1 ELSE 0 END)
       FROM sys.columns c
       JOIN sys.types t ON t.user_type_id = c.user_type_id
       JOIN sys.schemas ts ON ts.schema_id = t.schema_id
      WHERE c.object_id = @p0 ORDER BY c.column_id`,
    [objectId],
    'ddl',
  )
  return rows.map((x) => {
    const type = bit(x[2])
      ? qn(str(x[3]), str(x[1]))
      : declaredType(str(x[1]), Number(x[4]), Number(x[5]), Number(x[6]))
    return {
      name: str(x[0]),
      type,
      line: `${q(str(x[0]))} ${type}${bit(x[8]) ? ' IDENTITY' : ''}${bit(x[7]) ? ' NULL' : ' NOT NULL'}${bit(x[9]) ? ' PRIMARY KEY' : ''}`,
    }
  })
}

async function typeValues(s: MssqlSession, r: Cell[], whole_: boolean): Promise<Record<string, Cell>> {
  const tableType = bit(r[7])
  const columns = tableType && whole_ ? await tableTypeColumns(s, str(r[8])) : []
  return {
    name: str(r[0]),
    schema: str(r[1]),
    variety: tableType ? 'table' : bit(r[9]) ? 'clr' : 'alias',
    baseType: typeof r[2] === 'string' ? declaredType(r[2], Number(r[3]), Number(r[4]), Number(r[5])) : null,
    notNull: tableType ? null : flag(!bit(r[6])),
    columns: tableType && whole_ ? columns.map((c) => c.line).join(',\n') : null,
    comment: orNull(r[10]),
  }
}

const typeWords = (t: string): string =>
  /^[\p{L}\p{N}_ .,()[\]"$#@-]+$/u.test(t) ? t : refuse(`"${t}" is no data type`)

const type: Kind = {
  level: 'schema',
  spec: {
    kind: 'type',
    label: 'Type',
    labelPlural: 'Types',
    parentKinds: ['schema'],
    // a type is not altered: what uses it would have to change with it
    actions: ['create', 'alter', 'rename', 'drop', 'comment'],
    properties: [
      NAME,
      SCHEMA,
      p('select', 'variety', 'Kind', {
        options: choices(['alias', 'Alias of a system type'], ['table', 'Table type']),
        default: 'alias',
        fixed: true,
      }),
      p('type', 'baseType', 'Base type', {
        group: 'Alias',
        fixed: true,
        help: 'With its length or precision: nvarchar(50).',
      }),
      p('boolean', 'notNull', 'Not null', { group: 'Alias', default: 'false', fixed: true }),
      p('textarea', 'columns', 'Columns', {
        group: 'Table type',
        fixed: true,
        help: 'One per line as in CREATE TABLE, separated by commas: id int NOT NULL PRIMARY KEY, name nvarchar(50) NULL',
      }),
      COMMENT,
    ],
  },
  async list(s, parent) {
    const rows = await s.rows(`${TYPES} AND sc.name = @p0 ORDER BY t.name`, [parent.schema], 'ddl')
    return Promise.all(
      rows.map(async (r) => {
        const v = await typeValues(s, r, false)
        return {
          name: str(r[0]),
          values: {
            name: v.name ?? null,
            variety: v.variety ?? null,
            baseType: v.baseType ?? null,
            comment: v.comment ?? null,
          },
        }
      }),
    )
  },
  async read(s, a) {
    return typeValues(
      s,
      await one(
        s.row(`${TYPES} AND sc.name = @p0 AND t.name = @p1`, [a.schema, a.name], 'ddl'),
        `type "${a.schema}.${a.name}"`,
      ),
      true,
    )
  },
  async create(_s, a, v) {
    const name = qn(a.schema as string, a.name)
    const comment = commentStatements(
      [
        ['SCHEMA', a.schema as string],
        ['TYPE', a.name],
      ],
      null,
      text(v, 'comment'),
    )
    if (text(v, 'variety') === 'table') {
      const columns = need(v, 'columns', 'The columns of the table type')
      return [`CREATE TYPE ${name} AS TABLE (\n${columns.trim()}\n)`, ...comment]
    }
    return [
      `CREATE TYPE ${name} FROM ${typeWords(need(v, 'baseType', 'The base type'))} ${yes(v, 'notNull') ? 'NOT NULL' : 'NULL'}`,
      ...comment,
    ]
  },
  async alter(s, a, v) {
    const cur = await this.read(s, a)
    for (const key of ['variety', 'baseType', 'notNull', 'columns'])
      if (v[key] !== undefined && !same(v[key], cur[key]))
        refuse('SQL Server does not alter a type: drop it and make it again (nothing may use it then)')
    const name = need(v, 'name', 'The name')
    const toSchema = text(v, 'schema') ?? (a.schema as string)
    return [
      ...(v.comment !== undefined
        ? commentStatements(
            [
              ['SCHEMA', a.schema as string],
              ['TYPE', a.name],
            ],
            orNull(cur.comment),
            text(v, 'comment'),
          )
        : []),
      ...(name !== a.name ? [rename(qn(a.schema as string, a.name), name, 'USERDATATYPE')] : []),
      ...(toSchema !== a.schema ? [transfer(toSchema, a.schema as string, name, 'TYPE')] : []),
    ]
  },
  async drop(_s, a) {
    return [`DROP TYPE ${qn(a.schema as string, a.name)}`]
  },
}

export const KINDS: readonly Kind[] = [
  database,
  schema,
  table,
  view,
  procedure,
  fn,
  trigger,
  index,
  constraint,
  sequence,
  synonym,
  type,
]

const kindOf = (kind: string): Kind | undefined => KINDS.find((k) => k.spec.kind === kind)

export { tableTypeColumns, lit }

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlKindOf = kindOf
