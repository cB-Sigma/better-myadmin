/**
 * A snapshot as a script that recreates it: every statement after what it needs, tables before the
 * constraints that tie them together, the same text for the same contents.
 */
import { quoteIdent, quoteLiteral } from '@bettermyadmin/pg-sql'
import { aclStatements } from './acl.ts'
import { PgVersion } from './conn.ts'
import type {
  Column,
  CommentEntry,
  ConstraintObject,
  DbObject,
  FunctionObject,
  IndexObject,
  SequenceOptions,
  Snapshot,
  TableObject,
  TypeObject,
  ViewObject,
} from './model.ts'
import { type OrderNode, topoSort } from './order.ts'

export interface ScriptOptions {
  /** ALTER … OWNER TO (default true) */
  owner?: boolean
  /** GRANT, REVOKE and ALTER DEFAULT PRIVILEGES (default true) */
  privileges?: boolean
  /** COMMENT ON (default true) */
  comments?: boolean
  /** IF NOT EXISTS / OR REPLACE where the statement has it (default false) */
  ifNotExists?: boolean
  /** DROP … IF EXISTS for everything first, in reverse order (default false) */
  drop?: boolean
}

export interface ScriptResult {
  sql: string
  /** what could not be ordered or written as it is in the source */
  warnings: string[]
}

type Options = Required<ScriptOptions>

interface Item extends OrderNode {
  title: string | null
  render: () => string[]
  drop?: string
  /** what takes back an item that is not an object of its own */
  undo?: () => string[]
  object?: DbObject
  separateDefaults?: boolean
  separateChecks?: boolean
  /** a child table created on its own and made a child afterwards */
  standalone?: boolean
  /** a view that was first created as a placeholder */
  replace?: boolean
}

/** kinds in the order they are created when nothing else decides */
const PRIORITY = {
  schema: 0,
  extension: 1,
  collation: 2,
  foreignDataWrapper: 3,
  server: 4,
  userMapping: 5,
  type: 6,
  function: 7,
  language: 7.5,
  accessMethod: 8,
  operator: 9,
  operatorFamily: 9.3,
  operatorClass: 9.6,
  transform: 10,
  conversion: 10.2,
  textSearchParser: 10.4,
  textSearchTemplate: 10.6,
  cast: 10,
  textSearchDictionary: 11,
  textSearchConfiguration: 12,
  sequence: 13,
  table: 14,
  attach: 15,
  view: 16,
  materializedView: 17,
  deferred: 18,
  ownedBy: 19,
  key: 20,
  index: 21,
  constraint: 22,
  statistics: 23,
  rule: 24,
  trigger: 25,
  policy: 26,
  publication: 27,
  defaultPrivileges: 28,
  systemPrivileges: 28.5,
  eventTrigger: 29,
} as const

const qi = quoteIdent
const qn = (schema: string | null, name: string) => (schema === null ? qi(name) : `${qi(schema)}.${qi(name)}`)
const lit = (s: string) => quoteLiteral(s)
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ')

/** `key=value` entries of a reloptions-style array as `key='value'`. */
function withOptions(options: string[], prefix = ''): string[] {
  return options.map((o) => {
    const at = o.indexOf('=')
    const key = at < 0 ? o : o.slice(0, at)
    const name = key.split('.').map(qi).join('.')
    return `${prefix}${name}=${lit(at < 0 ? 'true' : o.slice(at + 1))}`
  })
}

/**
 * The definition of a key constraint with the storage parameters of its index. The server's text
 * of a constraint has no WITH (…): for a primary key or a unique constraint it goes after the
 * column lists, before what says when the constraint is checked. An exclusion constraint may end
 * in a predicate, whose place the text does not mark, so its parameters are set on the index after
 * the constraint is added.
 */
function keyWithOptions(o: ConstraintObject): { def: string; after: string[] } {
  const options = o.indexOptions ?? []
  if (options.length === 0 || o.indexName === null) return { def: o.def, after: [] }
  const list = withOptions(options).join(', ')
  if (o.variety === 'p' || o.variety === 'u') {
    const m = /^([\s\S]*\))((?: NOT DEFERRABLE| DEFERRABLE)?(?: INITIALLY (?:DEFERRED|IMMEDIATE))?)$/.exec(
      o.def,
    )
    if (m !== null) return { def: `${m[1]} WITH (${list})${m[2]}`, after: [] }
  }
  return { def: o.def, after: [`ALTER INDEX ${qn(o.schema, o.indexName)} SET (${list});`] }
}

/** `key=value` entries of an FDW options array as `key 'value'`. */
function fdwOptions(options: string[]): string {
  if (options.length === 0) return ''
  const list = options.map((o) => {
    const at = o.indexOf('=')
    return `${qi(at < 0 ? o : o.slice(0, at))} ${lit(at < 0 ? '' : o.slice(at + 1))}`
  })
  return ` OPTIONS (${list.join(', ')})`
}

const TYPE_MAX: Record<string, string> = {
  smallint: '32767',
  integer: '2147483647',
  bigint: '9223372036854775807',
}

/** Sequence options, leaving out what the type and the direction already imply. */
function sequenceOptions(s: SequenceOptions, forIdentity: boolean): string[] {
  const out: string[] = []
  const typeMax = TYPE_MAX[s.type] ?? TYPE_MAX.bigint
  const ascending = !s.increment.startsWith('-')
  const defaultMin = ascending ? '1' : `-${(BigInt(typeMax as string) + 1n).toString()}`
  const defaultMax = ascending ? (typeMax as string) : '-1'
  if (!forIdentity && s.type !== 'bigint') out.push(`AS ${s.type}`)
  out.push(`START WITH ${s.start}`, `INCREMENT BY ${s.increment}`)
  out.push(s.min === defaultMin ? 'NO MINVALUE' : `MINVALUE ${s.min}`)
  out.push(s.max === defaultMax ? 'NO MAXVALUE' : `MAXVALUE ${s.max}`)
  out.push(`CACHE ${s.cache}`)
  if (s.cycle) out.push('CYCLE')
  return out
}

const COMMENT_KEYWORD: Record<string, string> = {
  'composite type': 'TYPE',
  'statistics object': 'STATISTICS',
  'foreign-data wrapper': 'FOREIGN DATA WRAPPER',
}

function commentStatements(comments: CommentEntry[]): string[] {
  const out: string[] = []
  for (const c of comments) {
    let target: string
    if (c.type.endsWith(' column')) target = `COLUMN ${c.identity}`
    else if (c.type === 'table constraint') target = `CONSTRAINT ${c.identity.replace(/ on /, ' ON ')}`
    else if (c.type === 'domain constraint')
      target = `CONSTRAINT ${c.identity.replace(/ on /, ' ON DOMAIN ')}`
    else if (c.type === 'aggregate') target = `AGGREGATE ${c.identity.replace(/\(\)$/, '(*)')}`
    else if (c.type === 'trigger' || c.type === 'rule' || c.type === 'policy')
      target = `${c.type.toUpperCase()} ${c.identity.replace(/ on /, ' ON ')}`
    else target = `${COMMENT_KEYWORD[c.type] ?? c.type.toUpperCase()} ${c.identity}`
    out.push(`COMMENT ON ${target} IS ${lit(c.text)};`)
  }
  return out
}

const DEFAULT_PRIVILEGE_KINDS: Record<string, string> = {
  r: 'TABLES',
  S: 'SEQUENCES',
  f: 'FUNCTIONS',
  T: 'TYPES',
  n: 'SCHEMAS',
  L: 'LARGE OBJECTS',
}

const FUNCTION_KEYWORD = { f: 'FUNCTION', w: 'FUNCTION', p: 'PROCEDURE', a: 'AGGREGATE' } as const

function functionSignature(f: FunctionObject): string {
  const args = f.variety === 'a' && f.identityArguments === '' ? '*' : f.identityArguments
  return `${qn(f.schema, f.name)}(${args})`
}

export function script(model: Snapshot, options: ScriptOptions = {}): string {
  return scriptWithReport(model, options).sql
}

export function scriptWithReport(model: Snapshot, options: ScriptOptions = {}): ScriptResult {
  const opt: Options = {
    owner: options.owner ?? true,
    privileges: options.privileges ?? true,
    comments: options.comments ?? true,
    ifNotExists: options.ifNotExists ?? false,
    drop: options.drop ?? false,
  }
  const version = new PgVersion(model.versionNum)
  const single = model.scope === 'relation'
  const ine = opt.ifNotExists ? 'IF NOT EXISTS ' : ''
  const warnings: string[] = []
  const byKey = new Map<string, DbObject>()
  const relations = new Map<string, DbObject>()
  for (const o of model.objects) {
    byKey.set(o.key, o)
    if (o.kind === 'table' || o.kind === 'view' || o.kind === 'materializedView')
      relations.set(qn(o.schema, o.name), o)
  }

  /** how many constraints of a schema have a name */
  const constraintNames = new Map<string, number>()
  const countName = (schema: string | null, name: string) => {
    const k = `${schema}\u0000${name}`
    constraintNames.set(k, (constraintNames.get(k) ?? 0) + 1)
  }
  for (const o of model.objects) {
    if (o.kind === 'constraint') countName(o.schema, o.name)
    else if (o.kind === 'type') {
      for (const k of o.constraints) countName(o.schema, k.name)
      if (o.notNullName) countName(o.schema, o.notNullName)
    } else if (o.kind === 'table') {
      for (const k of o.checks) countName(o.schema, k.name)
      for (const col of o.columns) {
        const k = col.notNullConstraint
        // what a child merely inherits is made with the child, after its parent: it cannot be in the way
        const inheritedOnly = o.parents.length > 0 && !o.isPartition && !col.local && k !== null && !k.local
        if (k && !inheritedOnly) countName(o.schema, k.name)
      }
    }
  }

  // ---- the parts every object ends with --------------------------------------------------------
  const ownerOf = (o: DbObject, target: string): string[] =>
    opt.owner && o.owner ? [`ALTER ${target} OWNER TO ${qi(o.owner)};`] : []
  const commentsOf = (o: DbObject): string[] => (opt.comments ? commentStatements(o.comments) : [])
  const grantsOf = (o: DbObject, on: string): string[] =>
    opt.privileges
      ? aclStatements({ on, acl: o.acl, defaults: o.defaultAcl ?? [], owner: o.owner, asGrantor: opt.owner })
      : []
  const tail = (o: DbObject, target: string, grantOn?: string): string[] => [
    ...ownerOf(o, target),
    ...commentsOf(o),
    ...(grantOn ? grantsOf(o, grantOn) : []),
  ]

  // ---- tables ----------------------------------------------------------------------------------
  type ParentColumn = Pick<Column, 'name' | 'defaultExpr' | 'generated' | 'notNull'>
  const parentColumns = (p: TableObject['parents'][number]): ParentColumn[] | null => {
    const parent = byKey.get(p.key)
    return parent && parent.kind === 'table' ? parent.columns : (p.columns ?? null)
  }
  const parentColumn = (t: TableObject, name: string): ParentColumn[] | null => {
    const found: ParentColumn[] = []
    for (const p of t.parents) {
      const columns = parentColumns(p)
      if (!columns) return null
      const c = columns.find((x) => x.name === name)
      if (c) found.push(c)
    }
    return found
  }

  const inheritedOrder = (t: TableObject): boolean => {
    const expected: string[] = []
    for (const p of t.parents) {
      const columns = parentColumns(p)
      if (!columns) return true
      for (const c of columns) if (!expected.includes(c.name)) expected.push(c.name)
    }
    for (const c of t.columns) if (!expected.includes(c.name)) expected.push(c.name)
    // only the columns the table declares itself show where they are
    const local = t.columns.filter((c) => c.local).map((c) => c.name)
    return expected.filter((n) => local.includes(n)).every((n, i) => n === local[i])
  }

  const notNullClause = (t: TableObject, c: Column): string => {
    if (!c.notNull) return ''
    const k = c.notNullConstraint
    if (!k) return ' NOT NULL'
    // The name is left out when the server will choose the same one. It chooses a name no other
    // constraint of the schema has at that moment, so a name that is used twice is always written
    // (a partition's constraint carries its parent's name), and so is every name of a lone relation.
    const implied = `${t.name}_${c.name}_not_null`
    const unnamed =
      !single &&
      k.name === implied &&
      Buffer.byteLength(implied) <= 63 &&
      constraintNames.get(`${t.schema}\u0000${k.name}`) === 1
    return `${unnamed ? '' : ` CONSTRAINT ${qi(k.name)}`} NOT NULL${k.noInherit ? ' NO INHERIT' : ''}`
  }

  const columnLine = (t: TableObject, c: Column, item: Item): string => {
    let s = `${qi(c.name)} ${t.ofType ? 'WITH OPTIONS' : c.type}`
    if (t.relkind === 'f') s += fdwOptions(c.fdwOptions)
    if (!t.ofType && c.collation) s += ` COLLATE ${c.collation}`
    if (!t.ofType && c.compression && t.relkind !== 'f') s += ` COMPRESSION ${c.compression}`
    // before 16 a child cannot repeat the expression of a generated column it inherits
    const fromParent = c.inherited && !version.atLeast(16) && !item.standalone
    if (c.generated !== '' && c.defaultExpr !== null && fromParent) s += ''
    else if (c.generated !== '' && c.defaultExpr !== null)
      s += ` GENERATED ALWAYS AS (${c.defaultExpr}) ${c.generated === 's' ? 'STORED' : 'VIRTUAL'}`
    else if (c.defaultExpr !== null && !item.separateDefaults) s += ` DEFAULT ${c.defaultExpr}`
    if (c.identity && !t.isPartition) {
      const seq = [`SEQUENCE NAME ${qn(c.identity.sequenceSchema, c.identity.sequenceName)}`]
      if (c.identity.unlogged !== t.unlogged) seq.push(c.identity.unlogged ? 'UNLOGGED' : 'LOGGED')
      seq.push(...sequenceOptions(c.identity, true))
      s += ` GENERATED ${c.identity.generation === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (${seq.join(' ')})`
    }
    return s + notNullClause(t, c)
  }

  const renderTable = (t: TableObject, item: Item): string[] => {
    const name = qn(t.schema, t.name)
    const alter = t.relkind === 'f' ? 'ALTER FOREIGN TABLE' : 'ALTER TABLE'
    const out: string[] = []
    const child = t.parents.length > 0 && !t.isPartition
    // CREATE TABLE … INHERITS puts the parents' columns first, in their order. A table whose columns
    // are in another order is created on its own and made a child afterwards.
    // Before 16, nor can a child declare a generated column where the parent's is an ordinary one.
    const generatedOverPlain =
      !version.atLeast(16) &&
      t.columns.some(
        (c) =>
          c.local &&
          c.inherited &&
          c.generated !== '' &&
          (parentColumn(t, c.name)?.every((p) => p.generated === '') ?? false),
      )
    const reordered = child && (!inheritedOrder(t) || generatedOverPlain)
    const plainChild = child && !reordered
    item.standalone = reordered
    const lines: string[] = []
    const after: string[] = []
    const tableConstraints: string[] = []
    for (const c of t.columns) {
      const inline = t.ofType ? c.defaultExpr !== null || c.notNull : !plainChild || c.local
      if (inline) lines.push(columnLine(t, c, item))
      else {
        // a column that only comes from a parent: say where this table differs from it
        const parents = parentColumn(t, c.name)
        if (c.generated === '') {
          if (c.defaultExpr !== null && !(parents?.some((p) => p.defaultExpr === c.defaultExpr) ?? false))
            after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET DEFAULT ${c.defaultExpr};`)
          else if (
            c.defaultExpr === null &&
            parents?.some((p) => p.defaultExpr !== null && p.generated === '')
          )
            after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} DROP DEFAULT;`)
        }
        if (c.notNull) {
          const k = c.notNullConstraint
          if (k) {
            // its own constraint on a column of the parent's, or a valid one where the parent's is not
            if (k.local || !(parents?.some((p) => p.notNull) ?? false))
              tableConstraints.push(
                `CONSTRAINT ${qi(k.name)} NOT NULL ${qi(c.name)}${k.noInherit ? ' NO INHERIT' : ''}`,
              )
          } else if (!(parents?.some((p) => p.notNull) ?? false))
            after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET NOT NULL;`)
        }
        if (c.compression && t.relkind !== 'f')
          after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET COMPRESSION ${c.compression};`)
      }
      if (item.separateDefaults && inline && c.generated === '' && c.defaultExpr !== null) {
        // written by the deferred item
      }
      if (c.storage) after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET STORAGE ${c.storage};`)
      if (c.statistics !== null)
        after.push(`${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET STATISTICS ${c.statistics};`)
      if (c.options.length > 0)
        after.push(
          `${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)} SET (${withOptions(c.options).join(', ')});`,
        )
      if (t.relkind === 'f' && !inline && c.fdwOptions.length > 0)
        after.push(
          `${alter} ONLY ${name} ALTER COLUMN ${qi(c.name)}${fdwOptions(c.fdwOptions).replace(' OPTIONS (', ' OPTIONS (ADD ').replace(/', /g, "', ADD ")};`,
        )
    }
    lines.push(...tableConstraints)
    if (!item.separateChecks)
      for (const k of t.checks)
        if (k.local || t.isPartition || reordered) lines.push(`CONSTRAINT ${qi(k.name)} ${k.def}`)
    if (reordered)
      after.unshift(...t.parents.map((p) => `ALTER TABLE ${name} INHERIT ${qn(p.schema, p.name)};`))

    let head = 'CREATE '
    if (t.unlogged) head += 'UNLOGGED '
    if (t.relkind === 'f') head += 'FOREIGN '
    head += `TABLE ${ine}${name}`
    if (t.ofType) head += ` OF ${t.ofType}`
    let s = head
    if (lines.length > 0) s += ` (\n${lines.map((l) => `    ${l}`).join(',\n')}\n)`
    else if (!t.ofType) s += ' (\n)'
    if (plainChild) s += `\nINHERITS (${t.parents.map((p) => qn(p.schema, p.name)).join(', ')})`
    if (t.partitionKey) s += `\nPARTITION BY ${t.partitionKey}`
    if (t.relkind === 'f')
      s += `\nSERVER ${qi(t.server ?? '')}${fdwOptions(t.foreignOptions).replace(/^ /, '\n')}`
    if (t.accessMethod && t.accessMethod !== 'heap') s += `\nUSING ${qi(t.accessMethod)}`
    const storage = [...withOptions(t.options), ...withOptions(t.toastOptions, 'toast.')]
    if (storage.length > 0) s += `\nWITH (${storage.join(', ')})`
    out.push(`${s};`, ...after)
    if (t.replicaIdentity === 'n' && t.relkind !== 'f')
      out.push(`ALTER TABLE ONLY ${name} REPLICA IDENTITY NOTHING;`)
    if (t.replicaIdentity === 'f') out.push(`ALTER TABLE ONLY ${name} REPLICA IDENTITY FULL;`)
    out.push(...ownerOf(t, `${t.relkind === 'f' ? 'FOREIGN TABLE' : 'TABLE'} ${name}`))
    if (t.rowSecurity) out.push(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;`)
    if (t.forceRowSecurity) out.push(`ALTER TABLE ONLY ${name} FORCE ROW LEVEL SECURITY;`)
    out.push(...commentsOf(t), ...grantsOf(t, `TABLE ${name}`), ...columnGrants(t, name))
    return out
  }

  const columnGrants = (t: TableObject, name: string): string[] => {
    if (!opt.privileges) return []
    const out: string[] = []
    for (const c of t.columns)
      out.push(
        ...aclStatements({
          on: `TABLE ${name}`,
          acl: c.acl,
          defaults: [],
          owner: t.owner,
          column: c.name,
          asGrantor: opt.owner,
        }),
      )
    return out
  }

  /** the defaults and CHECK constraints a table in a dependency loop is created without */
  const renderDeferred = (t: TableObject, tableItem: Item): string[] => {
    const name = qn(t.schema, t.name)
    const out: string[] = []
    if (tableItem.separateDefaults)
      for (const c of t.columns)
        if (
          c.generated === '' &&
          c.defaultExpr !== null &&
          (c.local || t.isPartition || t.parents.length === 0)
        )
          out.push(`ALTER TABLE ONLY ${name} ALTER COLUMN ${qi(c.name)} SET DEFAULT ${c.defaultExpr};`)
    if (tableItem.separateChecks)
      for (const k of t.checks)
        if (k.local || t.isPartition) out.push(`ALTER TABLE ${name} ADD CONSTRAINT ${qi(k.name)} ${k.def};`)
    return out
  }

  const undoDeferred = (t: TableObject, tableItem: Item): string[] => {
    const name = qn(t.schema, t.name)
    const out: string[] = []
    if (tableItem.separateDefaults)
      for (const c of t.columns)
        if (
          c.generated === '' &&
          c.defaultExpr !== null &&
          (c.local || t.isPartition || t.parents.length === 0)
        )
          out.push(`ALTER TABLE IF EXISTS ONLY ${name} ALTER COLUMN ${qi(c.name)} DROP DEFAULT;`)
    if (tableItem.separateChecks)
      for (const k of t.checks)
        if (k.local || t.isPartition)
          out.push(`ALTER TABLE IF EXISTS ${name} DROP CONSTRAINT IF EXISTS ${qi(k.name)};`)
    return out
  }

  // ---- views -----------------------------------------------------------------------------------
  const renderView = (v: ViewObject, item: Item): string[] => {
    const name = qn(v.schema, v.name)
    const out: string[] = []
    const opts = v.options.length > 0 ? ` WITH (${withOptions(v.options).join(', ')})` : ''
    if (v.kind === 'view') {
      const create = item.replace || opt.ifNotExists ? 'CREATE OR REPLACE VIEW' : 'CREATE VIEW'
      out.push(`${create} ${name}${opts} AS\n${v.def};`)
      for (const c of v.columns)
        if (c.defaultExpr !== null)
          out.push(`ALTER TABLE ONLY ${name} ALTER COLUMN ${qi(c.name)} SET DEFAULT ${c.defaultExpr};`)
      out.push(...tail(v, `VIEW ${name}`, `TABLE ${name}`))
    } else {
      const am = v.accessMethod && v.accessMethod !== 'heap' ? ` USING ${qi(v.accessMethod)}` : ''
      out.push(
        `CREATE MATERIALIZED VIEW ${ine}${name}${am}${opts} AS\n${v.def}\n${v.populated ? 'WITH DATA' : 'WITH NO DATA'};`,
      )
      for (const c of v.columns) {
        const column = `ALTER TABLE ONLY ${name} ALTER COLUMN ${qi(c.name)}`
        if (c.storage) out.push(`${column} SET STORAGE ${c.storage};`)
        if (c.compression) out.push(`${column} SET COMPRESSION ${c.compression};`)
        if (c.statistics !== null) out.push(`${column} SET STATISTICS ${c.statistics};`)
        if (c.options.length > 0) out.push(`${column} SET (${withOptions(c.options).join(', ')});`)
      }
      out.push(...tail(v, `MATERIALIZED VIEW ${name}`, `TABLE ${name}`))
    }
    return out
  }

  const renderViewPlaceholder = (v: ViewObject): string[] => {
    const cols = v.columns.map(
      (c) => `    NULL::${c.type}${c.collation ? ` COLLATE ${c.collation}` : ''} AS ${qi(c.name)}`,
    )
    return [`CREATE VIEW ${qn(v.schema, v.name)} AS\nSELECT\n${cols.join(',\n')};`]
  }

  // ---- types -----------------------------------------------------------------------------------
  const renderType = (t: TypeObject): string[] => {
    const name = qn(t.schema, t.name)
    const out: string[] = []
    if (t.variety === 'e') {
      const labels = t.labels.map((l) => `    ${lit(l)}`).join(',\n')
      out.push(`CREATE TYPE ${name} AS ENUM (${labels ? `\n${labels}\n` : ''});`)
    } else if (t.variety === 'c') {
      const attrs = t.attributes
        .map((a) => `    ${qi(a.name)} ${a.type}${a.collation ? ` COLLATE ${a.collation}` : ''}`)
        .join(',\n')
      out.push(`CREATE TYPE ${name} AS (${attrs ? `\n${attrs}\n` : ''});`)
    } else if (t.variety === 's') {
      return [`CREATE TYPE ${name};`]
    } else if (t.variety === 'b') {
      const parts = t.baseOptions.map(([k, v]) => `    ${k}${v === '' ? '' : ` = ${v}`}`)
      out.push(`CREATE TYPE ${name} (\n${parts.join(',\n')}\n);`)
    } else if (t.variety === 'r') {
      const parts = [`subtype = ${t.subtype}`]
      if (t.subtypeOpclass) parts.push(`subtype_opclass = ${t.subtypeOpclass}`)
      if (t.collation) parts.push(`collation = ${t.collation}`)
      if (t.canonical) parts.push(`canonical = ${t.canonical}`)
      if (t.subtypeDiff) parts.push(`subtype_diff = ${t.subtypeDiff}`)
      if (t.multirangeName) parts.push(`multirange_type_name = ${t.multirangeName}`)
      out.push(`CREATE TYPE ${name} AS RANGE (\n${parts.map((p) => `    ${p}`).join(',\n')}\n);`)
    } else {
      let s = `CREATE DOMAIN ${name} AS ${t.baseType}`
      if (t.collation) s += ` COLLATE ${t.collation}`
      if (t.defaultExpr !== null) s += ` DEFAULT ${t.defaultExpr}`
      if (t.notNull) s += `${t.notNullName ? ` CONSTRAINT ${qi(t.notNullName)}` : ''} NOT NULL`
      for (const k of t.constraints) if (k.validated) s += `\n    CONSTRAINT ${qi(k.name)} ${k.def}`
      out.push(`${s};`)
      for (const k of t.constraints)
        if (!k.validated) out.push(`ALTER DOMAIN ${name} ADD CONSTRAINT ${qi(k.name)} ${k.def};`)
    }
    out.push(...tail(t, `TYPE ${name}`, `TYPE ${name}`))
    return out
  }

  // ---- everything else ---------------------------------------------------------------------------
  const attachIndex = (o: ConstraintObject | IndexObject): string[] =>
    o.parentIndex && !single
      ? [
          `ALTER INDEX ${qn(o.parentIndex.schema, o.parentIndex.name)} ATTACH PARTITION ${qn(o.schema, o.kind === 'index' ? o.name : (o.indexName ?? o.name))};`,
        ]
      : []

  const indexExtras = (o: ConstraintObject | IndexObject, indexName: string): string[] => {
    const table = qn(o.tableSchema, o.tableName)
    const out = attachIndex(o)
    if (o.clustered) out.push(`ALTER TABLE ${table} CLUSTER ON ${qi(indexName)};`)
    if (o.replicaIdentity)
      out.push(`ALTER TABLE ONLY ${table} REPLICA IDENTITY USING INDEX ${qi(indexName)};`)
    return out
  }

  const enabledState = (kind: 'TRIGGER' | 'RULE', table: string, name: string, state: string): string[] => {
    const how =
      state === 'D' ? 'DISABLE' : state === 'R' ? 'ENABLE REPLICA' : state === 'A' ? 'ENABLE ALWAYS' : null
    return how ? [`ALTER TABLE ${table} ${how} ${kind} ${qi(name)};`] : []
  }

  const render = (o: DbObject, item: Item): string[] => {
    switch (o.kind) {
      case 'schema': {
        const name = qi(o.name)
        const out = o.name === 'public' ? [] : [`CREATE SCHEMA ${ine}${name};`]
        if (opt.owner && o.owner && !(o.name === 'public' && o.owner === 'pg_database_owner'))
          out.push(`ALTER SCHEMA ${name} OWNER TO ${qi(o.owner)};`)
        out.push(...commentsOf(o), ...grantsOf(o, `SCHEMA ${name}`))
        return out
      }
      case 'extension':
        return [
          `CREATE EXTENSION IF NOT EXISTS ${qi(o.name)} WITH SCHEMA ${qi(o.schema ?? 'public')};`,
          ...commentsOf(o),
        ]
      case 'collation': {
        const name = qn(o.schema, o.name)
        const parts: string[] = []
        if (o.provider === 'i') parts.push('provider = icu')
        else if (o.provider === 'b') parts.push('provider = builtin')
        else parts.push('provider = libc')
        if (!o.deterministic) parts.push('deterministic = false')
        if (o.provider === 'c') {
          if (o.collate === o.ctype) parts.push(`locale = ${lit(o.collate ?? '')}`)
          else parts.push(`lc_collate = ${lit(o.collate ?? '')}`, `lc_ctype = ${lit(o.ctype ?? '')}`)
        } else parts.push(`locale = ${lit(o.locale ?? '')}`)
        if (o.rules !== null) parts.push(`rules = ${lit(o.rules)}`)
        return [`CREATE COLLATION ${ine}${name} (${parts.join(', ')});`, ...tail(o, `COLLATION ${name}`)]
      }
      case 'foreignDataWrapper': {
        const name = qi(o.name)
        let s = `CREATE FOREIGN DATA WRAPPER ${name}`
        if (o.handler) s += ` HANDLER ${o.handler}`
        if (o.validator) s += ` VALIDATOR ${o.validator}`
        return [
          `${s}${fdwOptions(o.options)};`,
          ...tail(o, `FOREIGN DATA WRAPPER ${name}`, `FOREIGN DATA WRAPPER ${name}`),
        ]
      }
      case 'server': {
        const name = qi(o.name)
        let s = `CREATE SERVER ${ine}${name}`
        if (o.type !== null) s += ` TYPE ${lit(o.type)}`
        if (o.version !== null) s += ` VERSION ${lit(o.version)}`
        s += ` FOREIGN DATA WRAPPER ${qi(o.wrapper)}${fdwOptions(o.options)};`
        return [s, ...tail(o, `SERVER ${name}`, `FOREIGN SERVER ${name}`)]
      }
      case 'userMapping':
        return [
          `CREATE USER MAPPING ${ine}FOR ${o.user === null ? 'PUBLIC' : qi(o.user)} SERVER ${qi(o.server)}${fdwOptions(o.options)};`,
        ]
      case 'type':
        return renderType(o)
      case 'function': {
        const keyword = FUNCTION_KEYWORD[o.variety]
        const signature = functionSignature(o)
        const out: string[] = []
        if (o.variety === 'a' && o.aggregate) {
          const parts = o.aggregate.options.map(([k, v]) => `    ${k}${v === '' ? '' : ` = ${v}`}`)
          out.push(
            `CREATE ${opt.ifNotExists ? 'OR REPLACE ' : ''}AGGREGATE ${qn(o.schema, o.name)}(${o.aggregate.arguments}) (\n${parts.join(',\n')}\n);`,
          )
        } else if (o.def !== null) out.push(`${o.def};`)
        out.push(
          ...tail(
            o,
            `${keyword} ${signature}`,
            `${keyword === 'AGGREGATE' ? 'FUNCTION' : keyword} ${signature}`,
          ),
        )
        return out
      }
      case 'operator': {
        const name = `${qi(o.schema ?? '')}.${o.name}`
        const parts = [`FUNCTION = ${o.procedure}`]
        if (o.left !== null) parts.push(`LEFTARG = ${o.left}`)
        if (o.right !== null) parts.push(`RIGHTARG = ${o.right}`)
        if (o.commutator) parts.push(`COMMUTATOR = ${o.commutator}`)
        if (o.negator) parts.push(`NEGATOR = ${o.negator}`)
        if (o.restrict) parts.push(`RESTRICT = ${o.restrict}`)
        if (o.join) parts.push(`JOIN = ${o.join}`)
        if (o.hashes) parts.push('HASHES')
        if (o.merges) parts.push('MERGES')
        return [
          `CREATE OPERATOR ${name} (\n${parts.map((p) => `    ${p}`).join(',\n')}\n);`,
          ...tail(o, `OPERATOR ${name} (${o.left ?? 'NONE'}, ${o.right ?? 'NONE'})`),
        ]
      }
      case 'language': {
        const name = qi(o.name)
        let s = `CREATE ${opt.ifNotExists ? 'OR REPLACE ' : ''}${o.trusted ? 'TRUSTED ' : ''}LANGUAGE ${name} HANDLER ${o.handler}`
        if (o.inline) s += ` INLINE ${o.inline}`
        if (o.validator) s += ` VALIDATOR ${o.validator}`
        return [`${s};`, ...tail(o, `LANGUAGE ${name}`, `LANGUAGE ${name}`)]
      }
      case 'conversion': {
        const name = qn(o.schema, o.name)
        return [
          `CREATE ${o.isDefault ? 'DEFAULT ' : ''}CONVERSION ${name} FOR ${lit(o.from)} TO ${lit(o.to)} FROM ${o.func};`,
          ...tail(o, `CONVERSION ${name}`),
        ]
      }
      case 'textSearchParser':
      case 'textSearchTemplate': {
        const what = o.kind === 'textSearchParser' ? 'PARSER' : 'TEMPLATE'
        const parts = o.functions.map(([k, v]) => `    ${k} = ${v}`)
        return [
          `CREATE TEXT SEARCH ${what} ${qn(o.schema, o.name)} (\n${parts.join(',\n')}\n);`,
          ...commentsOf(o),
        ]
      }
      case 'accessMethod':
        return [
          `CREATE ACCESS METHOD ${qi(o.name)} TYPE ${o.type === 't' ? 'TABLE' : 'INDEX'} HANDLER ${o.handler};`,
          ...commentsOf(o),
        ]
      case 'operatorFamily': {
        const name = `${qn(o.schema, o.name)} USING ${qi(o.accessMethod)}`
        const out = [`CREATE OPERATOR FAMILY ${name};`]
        if (o.members.length > 0)
          out.push(`ALTER OPERATOR FAMILY ${name} ADD\n${o.members.map((m) => `    ${m.text}`).join(',\n')};`)
        out.push(...tail(o, `OPERATOR FAMILY ${name}`))
        return out
      }
      case 'operatorClass': {
        const name = qn(o.schema, o.name)
        const parts = o.members.map((m) => `    ${m.text}`)
        if (o.storage !== null) parts.push(`    STORAGE ${o.storage}`)
        // a class needs at least one item: its own type as the stored type says nothing new
        if (parts.length === 0) parts.push(`    STORAGE ${o.forType}`)
        return [
          `CREATE OPERATOR CLASS ${name}${o.isDefault ? ' DEFAULT' : ''} FOR TYPE ${o.forType} USING ${qi(o.accessMethod)} FAMILY ${o.family} AS\n${parts.join(',\n')};`,
          ...tail(o, `OPERATOR CLASS ${name} USING ${qi(o.accessMethod)}`),
        ]
      }
      case 'transform': {
        const parts: string[] = []
        if (o.fromSql) parts.push(`FROM SQL WITH FUNCTION ${o.fromSql}`)
        if (o.toSql) parts.push(`TO SQL WITH FUNCTION ${o.toSql}`)
        return [
          `CREATE TRANSFORM FOR ${o.type} LANGUAGE ${qi(o.language)} (${parts.join(', ')});`,
          ...commentsOf(o),
        ]
      }
      case 'cast': {
        const how =
          o.method === 'f' ? `WITH FUNCTION ${o.func}` : o.method === 'i' ? 'WITH INOUT' : 'WITHOUT FUNCTION'
        const context = o.context === 'a' ? ' AS ASSIGNMENT' : o.context === 'i' ? ' AS IMPLICIT' : ''
        return [`CREATE CAST (${o.source} AS ${o.target}) ${how}${context};`, ...commentsOf(o)]
      }
      case 'textSearchDictionary': {
        const name = qn(o.schema, o.name)
        const parts = [`TEMPLATE = ${o.template}`]
        if (o.options) parts.push(o.options)
        return [
          `CREATE TEXT SEARCH DICTIONARY ${name} (\n${parts.map((p) => `    ${p}`).join(',\n')}\n);`,
          ...tail(o, `TEXT SEARCH DICTIONARY ${name}`),
        ]
      }
      case 'textSearchConfiguration': {
        const name = qn(o.schema, o.name)
        const out = [`CREATE TEXT SEARCH CONFIGURATION ${name} (\n    PARSER = ${o.parser}\n);`]
        for (const m of o.mappings)
          out.push(
            `ALTER TEXT SEARCH CONFIGURATION ${name}\n    ADD MAPPING FOR ${qi(m.token)} WITH ${m.dictionaries.join(', ')};`,
          )
        out.push(...tail(o, `TEXT SEARCH CONFIGURATION ${name}`))
        return out
      }
      case 'sequence': {
        const name = qn(o.schema, o.name)
        const parts = sequenceOptions(o, false).map((p) => `    ${p}`)
        return [
          `CREATE ${o.unlogged ? 'UNLOGGED ' : ''}SEQUENCE ${ine}${name}\n${parts.join('\n')};`,
          ...tail(o, `SEQUENCE ${name}`, `SEQUENCE ${name}`),
        ]
      }
      case 'table':
        return renderTable(o, item)
      case 'view':
      case 'materializedView':
        return renderView(o, item)
      case 'constraint': {
        const table = qn(o.tableSchema, o.tableName)
        // keys go on the table alone (a partition has its own, attached afterwards); a foreign key
        // on a partitioned table and a CHECK reach the children
        const only =
          o.variety === 'p' ||
          o.variety === 'u' ||
          o.variety === 'x' ||
          (o.variety === 'f' && !o.tableIsPartitioned)
        const stored = keyWithOptions(o)
        return [
          `ALTER TABLE ${only ? 'ONLY ' : ''}${table}\n    ADD CONSTRAINT ${qi(o.name)} ${stored.def};`,
          ...stored.after,
          ...(o.indexName ? indexExtras(o, o.indexName) : []),
          ...commentsOf(o),
        ]
      }
      case 'index': {
        const def = opt.ifNotExists
          ? o.def.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX IF NOT EXISTS ')
          : o.def
        return [`${def};`, ...indexExtras(o, o.name), ...commentsOf(o)]
      }
      case 'statistics': {
        const name = qn(o.schema, o.name)
        const def = opt.ifNotExists
          ? o.def.replace(/^CREATE STATISTICS /, 'CREATE STATISTICS IF NOT EXISTS ')
          : o.def
        const out = [`${def};`]
        if (o.target !== null) out.push(`ALTER STATISTICS ${name} SET STATISTICS ${o.target};`)
        out.push(...tail(o, `STATISTICS ${name}`))
        return out
      }
      case 'rule': {
        const def = opt.ifNotExists ? o.def.replace(/^CREATE RULE /, 'CREATE OR REPLACE RULE ') : o.def
        return [
          `${def};`,
          ...enabledState('RULE', qn(o.tableSchema, o.tableName), o.name, o.enabled),
          ...commentsOf(o),
        ]
      }
      case 'trigger': {
        const state = enabledState('TRIGGER', qn(o.tableSchema, o.tableName), o.name, o.enabled)
        if (o.def === null)
          return state.length > 0
            ? state
            : [`ALTER TABLE ${qn(o.tableSchema, o.tableName)} ENABLE TRIGGER ${qi(o.name)};`]
        const def = opt.ifNotExists ? o.def.replace(/^CREATE TRIGGER /, 'CREATE OR REPLACE TRIGGER ') : o.def
        return [`${def};`, ...state, ...commentsOf(o)]
      }
      case 'policy': {
        const command = { r: 'SELECT', a: 'INSERT', w: 'UPDATE', d: 'DELETE' }[o.command]
        let s = `CREATE POLICY ${qi(o.name)} ON ${qn(o.tableSchema, o.tableName)}`
        if (!o.permissive) s += ' AS RESTRICTIVE'
        if (command) s += ` FOR ${command}`
        if (o.roles.length > 0) s += ` TO ${o.roles.map(qi).join(', ')}`
        if (o.using !== null) s += `\n    USING (${o.using})`
        if (o.withCheck !== null) s += `\n    WITH CHECK (${o.withCheck})`
        return [`${s};`, ...commentsOf(o)]
      }
      case 'publication': {
        const name = qi(o.name)
        let s = `CREATE PUBLICATION ${name}`
        const all = [o.allTables && 'ALL TABLES', o.allSequences && 'ALL SEQUENCES'].filter(Boolean)
        if (all.length > 0) s += ` FOR ${all.join(', ')}`
        const w: string[] = []
        if (o.publish.length < 4) w.push(`publish = ${lit(o.publish.join(', '))}`)
        if (o.viaRoot) w.push('publish_via_partition_root = true')
        if (o.generatedColumns === 's') w.push('publish_generated_columns = stored')
        if (w.length > 0) s += ` WITH (${w.join(', ')})`
        const out = o.create ? [`${s};`] : []
        for (const t of o.tables) {
          let a = `ALTER PUBLICATION ${name} ADD TABLE ONLY ${qn(t.schema, t.name)}`
          if (t.columns) a += ` (${t.columns.map(qi).join(', ')})`
          if (t.where !== null) a += ` WHERE (${t.where})`
          out.push(`${a};`)
        }
        for (const n of o.schemas) out.push(`ALTER PUBLICATION ${name} ADD TABLES IN SCHEMA ${qi(n)};`)
        if (o.create) out.push(...tail(o, `PUBLICATION ${name}`))
        return out
      }
      case 'defaultPrivileges': {
        if (!opt.privileges) return []
        const on = DEFAULT_PRIVILEGE_KINDS[o.objectType]
        if (!on) return []
        const prefix = `ALTER DEFAULT PRIVILEGES FOR ROLE ${qi(o.role)} ${o.schema !== null ? `IN SCHEMA ${qi(o.schema)} ` : ''}`
        return aclStatements({ on, acl: o.entries, defaults: o.defaults, owner: o.role, prefix })
      }
      case 'systemPrivileges':
        return opt.privileges
          ? aclStatements({
              on: o.target,
              acl: o.acl,
              defaults: o.defaultAcl ?? [],
              owner: o.owner,
              ...(o.column === null ? {} : { column: o.column }),
              asGrantor: opt.owner,
            })
          : []
      case 'eventTrigger': {
        const name = qi(o.name)
        let s = `CREATE EVENT TRIGGER ${name} ON ${qi(o.event)}`
        if (o.tags.length > 0) s += `\n    WHEN TAG IN (${o.tags.map(lit).join(', ')})`
        s += `\n    EXECUTE FUNCTION ${o.func}();`
        const out = [s]
        const how =
          o.enabled === 'D'
            ? 'DISABLE'
            : o.enabled === 'R'
              ? 'ENABLE REPLICA'
              : o.enabled === 'A'
                ? 'ENABLE ALWAYS'
                : null
        if (how) out.push(`ALTER EVENT TRIGGER ${name} ${how};`)
        out.push(...tail(o, `EVENT TRIGGER ${name}`))
        return out
      }
    }
  }

  // ---- titles and drops ------------------------------------------------------------------------
  const describe = (o: DbObject): { title: string | null; drop?: string } => {
    const name = qn(o.schema, o.name)
    switch (o.kind) {
      case 'schema':
        return {
          title: `Schema ${name}`,
          ...(o.name === 'public' ? {} : { drop: `DROP SCHEMA IF EXISTS ${name};` }),
        }
      case 'extension':
        return { title: `Extension ${qi(o.name)}`, drop: `DROP EXTENSION IF EXISTS ${qi(o.name)};` }
      case 'collation':
        return { title: `Collation ${name}`, drop: `DROP COLLATION IF EXISTS ${name};` }
      case 'foreignDataWrapper':
        return { title: `Foreign data wrapper ${name}`, drop: `DROP FOREIGN DATA WRAPPER IF EXISTS ${name};` }
      case 'server':
        return { title: `Foreign server ${name}`, drop: `DROP SERVER IF EXISTS ${name};` }
      case 'userMapping':
        return {
          title: null,
          drop: `DROP USER MAPPING IF EXISTS FOR ${o.user === null ? 'PUBLIC' : qi(o.user)} SERVER ${qi(o.server)};`,
        }
      case 'type':
        return o.variety === 'd'
          ? { title: `Domain ${name}`, drop: `DROP DOMAIN IF EXISTS ${name};` }
          : { title: `Type ${name}`, drop: `DROP TYPE IF EXISTS ${name};` }
      case 'function': {
        const keyword = FUNCTION_KEYWORD[o.variety]
        const signature = functionSignature(o)
        return {
          title: `${keyword[0]}${keyword.slice(1).toLowerCase()} ${signature}`,
          drop: `DROP ${keyword} IF EXISTS ${signature};`,
        }
      }
      case 'operator': {
        const op = `${qi(o.schema ?? '')}.${o.name} (${o.left ?? 'NONE'}, ${o.right ?? 'NONE'})`
        return { title: `Operator ${op}`, drop: `DROP OPERATOR IF EXISTS ${op};` }
      }
      case 'language':
        return { title: `Language ${qi(o.name)}`, drop: `DROP LANGUAGE IF EXISTS ${qi(o.name)};` }
      case 'conversion':
        return { title: `Conversion ${name}`, drop: `DROP CONVERSION IF EXISTS ${name};` }
      case 'textSearchParser':
        return { title: `Text search parser ${name}`, drop: `DROP TEXT SEARCH PARSER IF EXISTS ${name};` }
      case 'textSearchTemplate':
        return { title: `Text search template ${name}`, drop: `DROP TEXT SEARCH TEMPLATE IF EXISTS ${name};` }
      case 'accessMethod':
        return { title: `Access method ${qi(o.name)}`, drop: `DROP ACCESS METHOD IF EXISTS ${qi(o.name)};` }
      case 'operatorFamily':
        return {
          title: `Operator family ${name}`,
          drop: `DROP OPERATOR FAMILY IF EXISTS ${name} USING ${qi(o.accessMethod)};`,
        }
      case 'operatorClass':
        return {
          title: `Operator class ${name}`,
          drop: `DROP OPERATOR CLASS IF EXISTS ${name} USING ${qi(o.accessMethod)};`,
        }
      case 'transform':
        return { title: null, drop: `DROP TRANSFORM IF EXISTS FOR ${o.type} LANGUAGE ${qi(o.language)};` }
      case 'cast':
        return { title: `Cast ${o.name}`, drop: `DROP CAST IF EXISTS ${o.name};` }
      case 'textSearchDictionary':
        return {
          title: `Text search dictionary ${name}`,
          drop: `DROP TEXT SEARCH DICTIONARY IF EXISTS ${name};`,
        }
      case 'textSearchConfiguration':
        return {
          title: `Text search configuration ${name}`,
          drop: `DROP TEXT SEARCH CONFIGURATION IF EXISTS ${name};`,
        }
      case 'sequence':
        return { title: `Sequence ${name}`, drop: `DROP SEQUENCE IF EXISTS ${name};` }
      case 'table':
        return o.relkind === 'f'
          ? { title: `Foreign table ${name}`, drop: `DROP FOREIGN TABLE IF EXISTS ${name};` }
          : { title: `Table ${name}`, drop: `DROP TABLE IF EXISTS ${name};` }
      case 'view':
        return { title: `View ${name}`, drop: `DROP VIEW IF EXISTS ${name};` }
      case 'materializedView':
        return { title: `Materialized view ${name}`, drop: `DROP MATERIALIZED VIEW IF EXISTS ${name};` }
      case 'statistics':
        return { title: null, drop: `DROP STATISTICS IF EXISTS ${name};` }
      case 'publication':
        return o.create
          ? { title: `Publication ${qi(o.name)}`, drop: `DROP PUBLICATION IF EXISTS ${qi(o.name)};` }
          : { title: null }
      case 'eventTrigger':
        return { title: `Event trigger ${qi(o.name)}`, drop: `DROP EVENT TRIGGER IF EXISTS ${qi(o.name)};` }
      default:
        return { title: null }
    }
  }

  // ---- the items and what each waits for ---------------------------------------------------------
  const items: Item[] = []
  const itemByKey = new Map<string, Item>()
  const label = (...parts: Array<string | null>) => parts.map((p) => p ?? '').join('\u0000')
  /** the item that makes an index exist, by the index's name */
  const indexItems = new Map<string, Item>()

  for (const o of model.objects) {
    let priority: number = PRIORITY[o.kind === 'constraint' ? 'constraint' : o.kind]
    let l = label(o.schema, o.name)
    const deps = new Set(o.deps)
    if (o.kind === 'constraint') {
      if (o.variety === 'p' || o.variety === 'u' || o.variety === 'x') priority = PRIORITY.key
      l = label(o.tableSchema, o.tableName, o.name)
      deps.add(o.tableKey)
    } else if (o.kind === 'index') {
      deps.add(o.tableKey)
    } else if (o.kind === 'trigger' || o.kind === 'rule' || o.kind === 'policy') {
      l = label(o.tableSchema, o.tableName, o.name)
      const rel = relations.get(qn(o.tableSchema, o.tableName))
      if (rel) deps.add(rel.key)
      if (o.kind === 'trigger' && o.parentKey) {
        deps.add(o.parentKey)
        if (rel) deps.add(`attach:${rel.key}`)
      }
    } else if (o.kind === 'function') {
      l = label(o.schema, o.name, o.identityArguments)
    } else if (o.kind === 'operator') {
      l = label(o.schema, o.name, o.left, o.right)
    } else if (o.kind === 'table') {
      for (const k of o.defaultDeps) deps.add(k)
      for (const k of o.checkDeps) deps.add(k)
      for (const p of o.parents) if (!o.isPartition && byKey.has(p.key)) deps.add(p.key)
    }
    const d = describe(o)
    const item: Item = {
      key: o.key,
      priority,
      label: l,
      deps,
      title: d.title,
      object: o,
      render: () => render(o, item),
      ...(d.drop ? { drop: d.drop } : {}),
    }
    items.push(item)
    itemByKey.set(o.key, item)
    if (o.kind === 'index') indexItems.set(qn(o.schema, o.name), item)
    if (o.kind === 'constraint' && o.indexName) indexItems.set(qn(o.schema, o.indexName), item)
  }

  for (const o of model.objects) {
    if (o.kind === 'table' && o.isPartition && o.partitionBound !== null) {
      const parent = o.parents[0]
      if (parent) {
        const key = `attach:${o.key}`
        const item: Item = {
          key,
          priority: PRIORITY.attach,
          label: label(o.schema, o.name),
          deps: new Set([o.key, parent.key]),
          title: null,
          render: () => [
            `ALTER TABLE ONLY ${qn(parent.schema, parent.name)} ATTACH PARTITION ${qn(o.schema, o.name)} ${o.partitionBound};`,
          ],
        }
        items.push(item)
        itemByKey.set(key, item)
      }
    }
    if (o.kind === 'sequence' && o.ownedBy) {
      const by = o.ownedBy
      const key = `owned:${o.key}`
      const item: Item = {
        key,
        priority: PRIORITY.ownedBy,
        label: label(o.schema, o.name),
        deps: new Set([o.key, by.tableKey]),
        title: null,
        render: () => [
          `ALTER SEQUENCE ${qn(o.schema, o.name)} OWNED BY ${qn(by.schema, by.table)}.${qi(by.column)};`,
        ],
      }
      items.push(item)
      itemByKey.set(key, item)
    }
  }
  // a base type and its input and output functions need each other: the type is declared first
  for (const o of model.objects) {
    if (o.kind !== 'type' || o.variety !== 'b') continue
    const item = itemByKey.get(o.key) as Item
    const key = `shell:${o.key}`
    const shell: Item = {
      key,
      priority: PRIORITY.type,
      label: item.label,
      deps: new Set(o.deps.filter((k) => byKey.get(k)?.kind === 'schema')),
      title: null,
      render: () => [`CREATE TYPE ${qn(o.schema, o.name)};`],
    }
    items.push(shell)
    itemByKey.set(key, shell)
    item.deps.add(key)
    for (const k of o.deps) {
      const needed = itemByKey.get(k)
      if (needed?.deps.delete(o.key)) needed.deps.add(key)
    }
  }
  // the index of a partition and the partitioned index it becomes part of
  for (const o of model.objects) {
    if ((o.kind !== 'index' && o.kind !== 'constraint') || !o.parentIndex) continue
    const item = itemByKey.get(o.key) as Item
    const attach = `attach:${o.tableKey}`
    if (single) {
      // attaching the table finds this index and uses it for the parent's
      itemByKey.get(attach)?.deps.add(o.key)
      continue
    }
    if (itemByKey.has(attach)) item.deps.add(attach)
    const parent = indexItems.get(qn(o.parentIndex.schema, o.parentIndex.name))
    if (!parent) continue
    item.deps.add(parent.key)
    // what needs the partitioned index needs it complete
    for (const other of items) {
      if (other === item || other === parent || !other.deps.has(parent.key)) continue
      const oo = other.object
      if (oo && (oo.kind === 'index' || oo.kind === 'constraint') && oo.parentIndex) continue
      other.deps.add(item.key)
    }
  }

  const sorted = topoSort(
    items,
    (cycle) => {
      for (let i = 0; i < cycle.length; i++) {
        const item = cycle[i] as Item
        const next = cycle[(i + 1) % cycle.length] as Item
        const o = item.object
        if (!o || o.kind !== 'table') continue
        const soft = o.defaultDeps.includes(next.key)
          ? 'default'
          : o.checkDeps.includes(next.key)
            ? 'check'
            : null
        if (!soft || o.deps.includes(next.key)) continue
        const key = `deferred:${o.key}`
        let deferred = itemByKey.get(key)
        const fresh = !deferred
        if (!deferred) {
          deferred = {
            key,
            priority: PRIORITY.deferred,
            label: item.label,
            deps: new Set([o.key]),
            title: null,
            render: () => renderDeferred(o, item),
            undo: () => undoDeferred(o, item),
          }
          itemByKey.set(key, deferred)
        }
        const moved = soft === 'default' ? o.defaultDeps : o.checkDeps
        const kept =
          soft === 'default'
            ? item.separateChecks
              ? []
              : o.checkDeps
            : item.separateDefaults
              ? []
              : o.defaultDeps
        if (soft === 'default') item.separateDefaults = true
        else item.separateChecks = true
        for (const k of moved) {
          deferred.deps.add(k)
          if (!o.deps.includes(k) && !kept.includes(k)) item.deps.delete(k)
        }
        return fresh ? [deferred] : []
      }
      for (let i = 0; i < cycle.length; i++) {
        const item = cycle[i] as Item
        const o = item.object
        if (!o || o.kind !== 'view' || item.replace) continue
        const before = cycle[(i + cycle.length - 1) % cycle.length] as Item
        const key = `shell:${o.key}`
        const shell: Item = {
          key,
          priority: PRIORITY.view,
          label: item.label,
          deps: new Set(
            [...item.deps].filter((k) => {
              const kind = byKey.get(k)?.kind
              return (
                k !== before.key &&
                (kind === 'schema' || kind === 'type' || kind === 'extension' || kind === 'collation')
              )
            }),
          ),
          title: `View ${qn(o.schema, o.name)}, as a placeholder: it and ${oneLine(before.title ?? before.label)} need each other`,
          render: () => renderViewPlaceholder(o),
        }
        item.replace = true
        item.deps.add(key)
        if (before !== item) {
          before.deps.delete(item.key)
          before.deps.add(key)
        }
        itemByKey.set(key, shell)
        return [shell]
      }
      return null
    },
    (from, to) => {
      warnings.push(
        `${oneLine(from.title ?? from.label.split('\u0000').join('.'))} and ${oneLine(to.title ?? to.label.split('\u0000').join('.'))} need each other; the first is written first`,
      )
    },
  )

  // ---- what is dropped first: everything, last created first --------------------------------------
  // What goes with its table is not dropped on its own for a single relation; an index or key of a
  // partition goes with the partitioned one. The two loops PostgreSQL cannot undo step by step (a
  // base type with its functions, a view with a function of its row type) are dropped with CASCADE.
  const dropStatements = (item: Item): string[] => {
    const o = item.object
    if (!o) return item.undo?.() ?? []
    const table = 'tableName' in o ? qn(o.tableSchema, o.tableName) : ''
    switch (o.kind) {
      case 'constraint':
        if (single || o.parentIndex) return []
        return [`ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS ${qi(o.name)};`]
      case 'index':
        return single || o.parentIndex ? [] : [`DROP INDEX IF EXISTS ${qn(o.schema, o.name)};`]
      case 'trigger':
        return single || o.def === null ? [] : [`DROP TRIGGER IF EXISTS ${qi(o.name)} ON ${table};`]
      case 'rule':
        return single ? [] : [`DROP RULE IF EXISTS ${qi(o.name)} ON ${table};`]
      case 'policy':
        return single ? [] : [`DROP POLICY IF EXISTS ${qi(o.name)} ON ${table};`]
      case 'view':
        return item.replace
          ? [`DROP VIEW IF EXISTS ${qn(o.schema, o.name)} CASCADE;`]
          : item.drop
            ? [item.drop]
            : []
      case 'type':
        return o.variety === 'b'
          ? [`DROP TYPE IF EXISTS ${qn(o.schema, o.name)} CASCADE;`]
          : item.drop
            ? [item.drop]
            : []
      case 'defaultPrivileges': {
        // back to what applies without it, so that what the script creates starts from there
        const on = DEFAULT_PRIVILEGE_KINDS[o.objectType]
        if (!opt.privileges || !on) return []
        const prefix = `ALTER DEFAULT PRIVILEGES FOR ROLE ${qi(o.role)} ${o.schema !== null ? `IN SCHEMA ${qi(o.schema)} ` : ''}`
        return aclStatements({ on, acl: o.defaults, defaults: o.entries, owner: o.role, prefix })
      }
      default:
        return item.drop ? [item.drop] : []
    }
  }

  // ---- the text ----------------------------------------------------------------------------------
  const blocks: string[] = []
  if (!single) blocks.push('SET check_function_bodies = false;\nSET client_min_messages = warning;')
  if (opt.drop) {
    const drops = sorted.flatMap((i) => dropStatements(i).reverse())
    if (drops.length > 0) blocks.push(drops.reverse().join('\n'))
  }
  for (const item of sorted) {
    const statements = item.render()
    if (statements.length === 0) continue
    blocks.push(`${item.title ? `-- ${oneLine(item.title)}\n` : ''}${statements.join('\n')}`)
  }
  for (const w of warnings) blocks.push(`-- Note: ${w}`)
  for (const s of model.skipped)
    blocks.push(`-- Not included: ${s.kind} ${oneLine(s.identity)} (${s.reason})`)
  return { sql: `${blocks.join('\n\n')}\n`, warnings }
}
