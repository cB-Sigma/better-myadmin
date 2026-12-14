/**
 * The `ddl` port of the SQL Server engine: the create, alter and drop forms of ./kinds.ts, each
 * with the statements it would run; what the object pages read (./facts.ts); references between
 * tables as a diagram changes them; and copies of a table (./copy.ts).
 *
 * A change is written from the catalogue as it is and the object as the form wants it, one batch
 * per statement in the order they run. `apply` runs them in one transaction, so a change that
 * fails leaves nothing behind; CREATE, ALTER and DROP DATABASE run alone, as the server demands.
 * Everything below a database is changed on a connection to that database.
 */
import type { Cell, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  DdlChange,
  DdlPort,
  ObjectProperties,
  ObjectSummary,
  RelationChange,
  Session,
} from '@bettermyadmin/engine-api/server'
import { createMssqlDefinitionsPort } from '../definitions.ts'
import { mssqlCopyByDump } from '../dump.ts'
import { normaliseMssqlError } from '../errors.ts'
import { type MssqlSession, ms } from '../session.ts'
import {
  type Address,
  type Kind,
  type Values,
  inDatabase,
  lit,
  missing,
  planned,
  q,
  mssqlQn as qn,
  queries,
  refuse,
  runBatches,
  mssqlServerOf as serverOf,
  str,
  mssqlUnsupported as unsupported,
} from './common.ts'
import { copyOptions, copyStatements, emptyStatement } from './copy.ts'
import { objectFacts, mssqlObjectStatement as objectStatement } from './facts.ts'
import { KINDS, mssqlKindOf as kindOf } from './kinds.ts'
import {
  mssqlPutTogether as putTogether,
  mssqlShapeOf as shapeOf,
  mssqlTakeApart as takeApart,
} from './parts.ts'

export const MSSQL_OBJECT_KINDS: readonly string[] = KINDS.map((k) => k.spec.kind)

interface Target {
  kind: Kind
  address: Address
  /** The reference in the shape this port lists it. */
  ref: ObjectRef
}

const TABLE_KINDS = ['table', 'view']

async function targetOf(s: MssqlSession, ref: ObjectRef): Promise<Target> {
  serverOf(s, ref)
  const last = ref.path[ref.path.length - 1]
  const kind = last === undefined ? undefined : kindOf(last.kind)
  if (kind === undefined || last === undefined)
    return unsupported('The reference names no kind of object that has a form')
  const [db, schema, third, fourth, ...rest] = ref.path
  if (db?.kind !== 'database' || rest.length > 0)
    return refuse('An object is addressed as database, schema, object')
  if (kind.level === 'server') {
    if (schema !== undefined) refuse('A database is addressed by its name alone')
    return { kind, address: { database: db.name, schema: null, table: null, name: db.name }, ref }
  }
  inDatabase(s, db.name)
  if (schema?.kind !== 'schema') return refuse('The object is addressed below a schema')
  if (kind.level === 'database') {
    if (third !== undefined) refuse('A schema is addressed below its database')
    return { kind, address: { database: db.name, schema: null, table: null, name: schema.name }, ref }
  }
  if (kind.level === 'schema') {
    if (third === undefined || fourth !== undefined)
      return refuse(`A ${kind.spec.kind} is addressed below its schema`)
    return { kind, address: { database: db.name, schema: schema.name, table: null, name: third.name }, ref }
  }
  if (third === undefined) return refuse(`A ${kind.spec.kind} is addressed below its table`)
  if (fourth === undefined) {
    // the tree lists a trigger below its schema: the table it is on is looked up
    if (kind.spec.kind !== 'trigger') return refuse(`A ${kind.spec.kind} is addressed below its table`)
    const parent = await s.row(
      `SELECT po.name, RTRIM(po.type) FROM sys.triggers tr
         JOIN sys.objects o ON o.object_id = tr.object_id
         JOIN sys.schemas sc ON sc.schema_id = o.schema_id
         JOIN sys.objects po ON po.object_id = tr.parent_id
        WHERE sc.name = @p0 AND tr.name = @p1`,
      [schema.name, third.name],
      'ddl',
    )
    if (parent === undefined) return missing(`trigger "${schema.name}.${third.name}"`)
    const table = { kind: parent[1] === 'V' ? 'view' : 'table', name: str(parent[0]) }
    return {
      kind,
      address: { database: db.name, schema: schema.name, table: table.name, name: third.name },
      ref: { server: ref.server, path: [db, schema, table, third] },
    }
  }
  if (!TABLE_KINDS.includes(third.kind)) return refuse(`A ${kind.spec.kind} is on a table or a view`)
  return {
    kind,
    address: { database: db.name, schema: schema.name, table: third.name, name: fourth.name },
    ref,
  }
}

/** The batches of a change, in the order they run. */
async function statements(s: MssqlSession, change: DdlChange): Promise<string[]> {
  const t = await targetOf(s, change.ref)
  for (const side of [change.before, change.after])
    if (side !== null && side.kind !== t.kind.spec.kind)
      refuse(`The properties are not those of a ${t.kind.spec.kind}`)
  const options: Values = change.options ?? {}
  if (change.after === null) {
    if (change.before === null) return refuse('A change creates, alters or drops')
    // an object that is not there is said so, not left to the server's wording of it
    await t.kind.read(s, t.address)
    return t.kind.drop(s, t.address, options)
  }
  const known = new Set([...t.kind.spec.properties.map((x) => x.name), ...(t.kind.reads ?? [])])
  for (const name of Object.keys(change.after.values))
    if (!known.has(name)) refuse(`A ${t.kind.spec.kind} has no property "${name}"`)
  const v = change.after.values
  if (change.before === null) {
    if (typeof v.name === 'string' && v.name !== '' && v.name !== t.address.name)
      refuse('The name of a new object is the name of its reference')
    return t.kind.create(s, t.address, v, options)
  }
  return t.kind.alter(s, t.address, {
    ...v,
    name: typeof v.name === 'string' && v.name !== '' ? v.name : t.address.name,
  })
}

/** Error numbers of a database that cannot be had alone: in use, could not be locked exclusively. */
const IN_USE = new Set(['3702', '5030', '5061', '5070'])
const inUse = (e: unknown): boolean => {
  const n = normaliseMssqlError(e)
  return n !== null && n.code !== undefined && IN_USE.has(String(n.code))
}
const pause = (msec: number) => new Promise<void>((resolve) => setTimeout(resolve, msec))

async function run(s: MssqlSession, change: DdlChange, batches: readonly string[]): Promise<void> {
  const database =
    change.ref.path.length === 1 && change.before !== null ? change.ref.path[0]?.name : undefined
  if (database === undefined) return runBatches(s, batches)
  // the application's own idle connections to a database do not hold up its rename or drop; the
  // server lets go of a closed connection a moment later, so the statement is tried again
  for (let attempt = 0; ; attempt++) {
    s.idleOut(database)
    try {
      return await runBatches(s, batches)
    } catch (e) {
      if (attempt >= 20 || !inUse(e)) throw e
      await pause(100)
    }
  }
}

// ── dependencies ───────────────────────────────────────────────────────────────────────────────

const CODE_KIND: Readonly<Record<string, string>> = {
  U: 'table',
  V: 'view',
  P: 'procedure',
  PC: 'procedure',
  FN: 'function',
  IF: 'function',
  TF: 'function',
  FS: 'function',
  FT: 'function',
  TR: 'trigger',
  SN: 'synonym',
  SO: 'sequence',
}

async function dependencies(
  s: MssqlSession,
  t: Target,
): Promise<{ dependsOn: ObjectRef[]; dependents: ObjectRef[] }> {
  const a = t.address
  if (a.schema === null) return { dependsOn: [], dependents: [] }
  const name = t.kind.level === 'table' && t.kind.spec.kind !== 'trigger' ? (a.table as string) : a.name
  const id = `OBJECT_ID(${lit(qn(a.schema, name))})`
  const OBJECT = 'sc.name, o.name, RTRIM(o.type), po.name, RTRIM(po.type)'
  const JOINS = `JOIN sys.schemas sc ON sc.schema_id = o.schema_id
                 LEFT JOIN sys.objects po ON po.object_id = o.parent_object_id AND o.type = 'TR'`
  const read = (text: string) => s.rows(text, undefined, 'ddl dependencies')
  // what the text of the object names, and the tables its foreign keys reference
  const needs = await read(
    `SELECT DISTINCT ${OBJECT} FROM sys.objects o ${JOINS}
      WHERE o.object_id <> ${id} AND (o.object_id IN (SELECT d.referenced_id FROM sys.sql_expression_dependencies d WHERE d.referencing_id = ${id})
         OR o.object_id IN (SELECT f.referenced_object_id FROM sys.foreign_keys f WHERE f.parent_object_id = ${id}))
      ORDER BY 1, 2`,
  )
  const needed = await read(
    `SELECT DISTINCT ${OBJECT} FROM sys.objects o ${JOINS}
      WHERE o.object_id <> ${id} AND (o.object_id IN (SELECT d.referencing_id FROM sys.sql_expression_dependencies d WHERE d.referenced_id = ${id})
         OR o.object_id IN (SELECT f.parent_object_id FROM sys.foreign_keys f WHERE f.referenced_object_id = ${id})
         OR o.parent_object_id = ${id} AND o.type = 'TR')
      ORDER BY 1, 2`,
  )
  const db = { kind: 'database', name: a.database }
  const refs = (rows: Cell[][]): ObjectRef[] =>
    rows.flatMap((r) => {
      const kind = CODE_KIND[str(r[2])]
      if (kind === undefined) return []
      const schema = { kind: 'schema', name: str(r[0]) }
      const self = { kind, name: str(r[1]) }
      if (kind !== 'trigger') return [{ server: s.server.index, path: [db, schema, self] }]
      if (typeof r[3] !== 'string') return []
      return [
        {
          server: s.server.index,
          path: [db, schema, { kind: r[4] === 'V' ? 'view' : 'table', name: r[3] }, self],
        },
      ]
    })
  return { dependsOn: refs(needs), dependents: refs(needed) }
}

// ── references between tables ──────────────────────────────────────────────────────────────────

/** What a foreign key does with the referencing rows, the default first. */
export const RELATION_RULES = ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'] as const

function tableOf(ref: ObjectRef): { schema: string; table: string; path: ObjectRef['path'] } {
  const [db, schema, table, ...rest] = ref.path
  if (db?.kind !== 'database' || schema?.kind !== 'schema' || table === undefined || rest.length > 0)
    return refuse('A table is addressed as database, schema, table')
  return { schema: schema.name, table: table.name, path: [db, schema, { kind: 'table', name: table.name }] }
}

const rule = (word: string | undefined, clause: string): string => {
  if (word === undefined) return ''
  const w = word.trim().toUpperCase()
  if (!(RELATION_RULES as readonly string[]).includes(w))
    return refuse(`"${word}" is not a referential action`)
  return w === 'NO ACTION' ? '' : ` ${clause} ${w}`
}

/** A name in the manner of Management Studio's: `FK_orders_customers`, within the 128 characters of a name. */
const defaultRelationName = (table: string, target: string, fields: readonly string[]): string =>
  `FK_${table}_${target}_${fields.join('_')}`.slice(0, 128)

async function relationChange(port: DdlPort, s: Session, r: RelationChange): Promise<DdlChange> {
  const source = tableOf(r.source)
  if (r.action === 'drop') {
    const ref: ObjectRef = {
      server: r.source.server,
      path: [...source.path, { kind: 'constraint', name: r.name }],
    }
    return { ref, before: await port.properties(s, ref), after: null }
  }
  const target = tableOf(r.target)
  if (r.target.server !== r.source.server || r.target.path[0]?.name !== r.source.path[0]?.name)
    refuse('A foreign key references a table of the same database')
  if (r.fields.length === 0 || r.fields.length !== r.targetFields.length)
    refuse('A foreign key names as many columns as it references')
  const name = r.name ?? defaultRelationName(source.table, target.table, r.fields)
  const definition =
    `FOREIGN KEY (${r.fields.map(q).join(', ')}) REFERENCES ` +
    `${qn(target.schema, target.table)} (${r.targetFields.map(q).join(', ')})` +
    rule(r.onDelete, 'ON DELETE') +
    rule(r.onUpdate, 'ON UPDATE')
  const ref: ObjectRef = { server: r.source.server, path: [...source.path, { kind: 'constraint', name }] }
  return { ref, before: null, after: { kind: 'constraint', values: { name, definition } } }
}

// ── the port ───────────────────────────────────────────────────────────────────────────────────

export function createMssqlDdlPort(): DdlPort {
  const definitions = createMssqlDefinitionsPort()
  return {
    kinds: () => KINDS.map((k) => k.spec),

    async list(session, parent, kind): Promise<ObjectSummary[]> {
      const s = ms(session)
      serverOf(s, parent)
      const k = kindOf(kind) ?? unsupported(`There is no list of "${kind}" objects`)
      const [db, schema, table, ...rest] = parent.path
      const depth = { server: 0, database: 1, schema: 2, table: 3 }[k.level]
      if (parent.path.length !== depth || rest.length > 0) refuse(`A ${kind} is not listed below this object`)
      if (depth > 0) inDatabase(s, (db as { name: string }).name)
      const listed = await k.list(s, {
        database: db?.name ?? '',
        schema: schema?.name ?? null,
        table: table?.name ?? null,
        name: '',
      })
      return listed.map((o) => ({
        ref: { server: s.server.index, path: [...parent.path, { kind, name: o.name }] },
        kind,
        label: o.name,
        summary: o.values,
        features: o.features ?? [],
      }))
    },

    facts: (session, ref) => objectFacts(ms(session), ref),
    statement: (session, ref, action, values) => objectStatement(ms(session), ref, action, values),

    async properties(session, ref): Promise<ObjectProperties> {
      const s = ms(session)
      const t = await targetOf(s, ref)
      return { kind: t.kind.spec.kind, values: await t.kind.read(s, t.address) }
    },

    async takeApart(_session, kind, property, text) {
      const shape = shapeOf(kind, property)
      if (shape === undefined) return refuse(`The ${property} of a ${kind} has no parts`)
      return takeApart(shape, text)
    },

    async putTogether(_session, kind, property, parts) {
      const shape = shapeOf(kind, property)
      if (shape === undefined) return refuse(`The ${property} of a ${kind} has no parts`)
      return putTogether(shape, parts)
    },

    async definition(session, ref): Promise<NativeQuery[]> {
      const s = ms(session)
      const t = await targetOf(s, ref)
      const kind = t.kind.spec.kind
      if (kind === 'index' || kind === 'constraint' || kind === 'sequence') {
        const values = await t.kind.read(s, t.address)
        // what is read back and never written: the value a sequence last gave
        const written = Object.fromEntries(Object.entries(values).filter(([name]) => name !== 'lastValue'))
        return queries(await t.kind.create(s, t.address, written, {}))
      }
      // the definitions port addresses a trigger below its schema
      const a = t.address
      const plain: ObjectRef =
        kind === 'trigger'
          ? {
              server: ref.server,
              path: [
                { kind: 'database', name: a.database },
                { kind: 'schema', name: a.schema as string },
                { kind, name: a.name },
              ],
            }
          : ref
      return [(await definitions.definition(session, plain, {})).query]
    },

    async script(session, change) {
      return planned(await statements(ms(session), change))
    },

    async apply(session, change) {
      const s = ms(session)
      const batches = await statements(s, change)
      await run(s, change, batches)
      return planned(batches)
    },

    async dependencies(session, ref) {
      const s = ms(session)
      return dependencies(s, await targetOf(s, ref))
    },

    relationChange(session, relation) {
      return relationChange(this, session, relation)
    },
    relationRules: () => RELATION_RULES,

    copiesBetweenDatabases: true,
    // a database: SQL Server has no statement that copies one, so the app loads the dump of it
    copyByDump: mssqlCopyByDump,
    copyOptions: (session, ref) => copyOptions(ms(session), ref),
    async copyScript(session, copy) {
      return queries(await copyStatements(ms(session), copy))
    },
    async copy(session, copy) {
      const s = ms(session)
      const batches = await copyStatements(s, copy)
      await runBatches(s, batches, 'copy')
      return queries(batches)
    },
    async emptyScript(session, ref) {
      return queries([await emptyStatement(ms(session), ref)])
    },
    async empty(session, ref) {
      const s = ms(session)
      const batch = await emptyStatement(s, ref)
      await runBatches(s, [batch], 'empty')
      return queries([batch])
    },
  }
}

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlDefaultRelationName = defaultRelationName
