/**
 * Copies of a table (capability `structure.duplicate`): under another name, into another schema, or
 * into another database of the same server, with its records, its structure only, or its records
 * only into a table that is there.
 *
 * The structure is written from the catalogue: columns with their types, collations, identity,
 * computed columns and defaults; the primary key and the unique constraints; checks; the row-store
 * indexes; the comments of the table and its columns; and, by a switch, its foreign keys and its
 * triggers. A constraint is an object of its schema, so in the schema of the source each gets a
 * name of its own: the table's name in it becomes the copy's, or the copy's name is appended.
 * Into another database go no triggers, and of the foreign keys only one of the table to itself:
 * a reference does not cross databases.
 *
 * The records are one `INSERT … SELECT` of the columns that hold a value of their own, with
 * IDENTITY_INSERT where the copy numbers a column itself, so every record keeps its number.
 *
 * A database is not copied here: SQL Server has no statement that copies one, and the app copies
 * through the dump where the engine has one.
 *
 * Emptying a table (capability `structure.empty`) is `TRUNCATE TABLE`: the identity starts again
 * from its seed, as SQL Server's TRUNCATE does, and a table that a foreign key refers to is refused
 * by the server (4712), whether or not a record refers to it, so nothing is removed.
 */
import type { ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectCopy } from '@bettermyadmin/engine-api/server'
import { rewriteModule } from '@bettermyadmin/mssql-sql'
import type { MssqlSession } from '../session.ts'
import {
  bit,
  commentStatements,
  inDatabase,
  lit,
  missing,
  p,
  paren,
  q,
  refuse,
  mssqlServerOf as serverOf,
  str,
  mssqlUnsupported as unsupported,
} from './common.ts'
import { type TableState, foreignDefinition, indexStatement, keyDefinition, readTable } from './table.ts'

export const TABLE_COPY_OPTIONS: readonly PropertySpec[] = [
  p('boolean', 'dropTarget', 'Drop the target table first if it exists', { default: 'false' }),
  p('boolean', 'foreignKeys', 'Foreign keys', { default: 'true' }),
  p('boolean', 'triggers', 'Triggers', { default: 'false' }),
]

interface Place {
  database: string
  schema: string
  name: string
}

function placeOf(s: MssqlSession, ref: ObjectRef): Place {
  serverOf(s, ref)
  const [db, schema, table, ...rest] = ref.path
  if (db?.kind === 'database' && schema === undefined)
    return unsupported('SQL Server has no statement that copies a database')
  if (db?.kind === 'database' && schema?.kind === 'schema' && table?.kind === 'table' && rest.length === 0)
    return { database: db.name, schema: schema.name, name: table.name }
  return refuse('Only a table is copied')
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The name a constraint or a trigger of the source has on the copy, in the same schema. */
export function nameOnCopy(name: string, source: string, target: string): string {
  const at = name.toLowerCase().indexOf(source.toLowerCase())
  const made =
    at >= 0 ? `${name.slice(0, at)}${target}${name.slice(at + source.length)}` : `${name}_${target}`
  return (sameName(made, name) ? `${name}_${target}` : made).slice(0, 128)
}

interface Trigger {
  name: string
  definition: string
  disabled: boolean
}

interface TargetColumn {
  name: string
  /** Computed or a rowversion: the server writes it. */
  written: boolean
  identity: boolean
}

export interface CopyPlan {
  source: TableState
  /** The database of the source. */
  database: string
  target: Place
  triggers: readonly Trigger[]
  /** The columns of the target that is there, for a copy of the records only. */
  targetColumns: readonly TargetColumn[] | null
  content: ObjectCopy['content']
  dropTarget: boolean
  foreignKeys: boolean
}

function dataStatement(
  source: string,
  target: string,
  from: readonly TargetColumn[],
  into: readonly TargetColumn[],
): string {
  const have = new Map(from.filter((c) => !c.written).map((c) => [c.name.toLowerCase(), c.name]))
  const taken = into.filter((c) => !c.written && have.has(c.name.toLowerCase()))
  if (taken.length === 0) refuse('The two tables have no column in common')
  const insert = `INSERT INTO ${target} (${taken.map((c) => q(c.name)).join(', ')})\nSELECT ${taken
    .map((c) => q(have.get(c.name.toLowerCase()) as string))
    .join(', ')} FROM ${source}`
  return taken.some((c) => c.identity)
    ? `SET IDENTITY_INSERT ${target} ON;\n${insert};\nSET IDENTITY_INSERT ${target} OFF;`
    : insert
}

/** The batches of a copy, from what was read of the source and of the target. */
export function copyBatches(plan: CopyPlan): string[] {
  const t = plan.source
  const to = plan.target
  const across = !sameName(to.database, plan.database)
  const sameSchema = !across && sameName(to.schema, t.schema)
  if (sameSchema && sameName(to.name, t.name)) refuse('A table is copied under another name')
  const prefix = across ? `${q(to.database)}.` : ''
  const target = `${prefix}${q(to.schema)}.${q(to.name)}`
  const source = `${q(t.schema)}.${q(t.name)}`
  const named = (name: string) => (sameSchema ? nameOnCopy(name, t.name, to.name) : name)
  const sourceColumns: TargetColumn[] = t.columns.map((c) => ({
    name: c.name,
    written: c.computed !== null || c.rowversion,
    identity: c.identity !== null,
  }))
  if (plan.content === 'data') {
    if (plan.targetColumns === null) return missing(`table "${to.schema}.${to.name}"`)
    return [dataStatement(source, target, sourceColumns, plan.targetColumns)]
  }
  const out: string[] = []
  if (plan.dropTarget) out.push(`IF OBJECT_ID(${lit(target)}, N'U') IS NOT NULL DROP TABLE ${target}`)
  const lines = t.columns.map((c) => {
    if (c.computed !== null)
      return `${q(c.name)} AS ${paren(c.computed.expression)}${c.computed.persisted ? ' PERSISTED' : ''}${
        c.computed.persisted && c.notNull ? ' NOT NULL' : ''
      }`
    let line = `${q(c.name)} ${c.type}`
    if (c.collation !== null) line += ` COLLATE ${c.collation}`
    if (c.identity !== null) line += ` IDENTITY(${c.identity.seed},${c.identity.increment})`
    line += c.notNull ? ' NOT NULL' : ' NULL'
    if (c.default !== null)
      line += `${c.default.systemNamed ? '' : ` CONSTRAINT ${q(named(c.default.name))}`} DEFAULT ${c.default.expression}`
    return line
  })
  for (const ix of t.indexes)
    if (ix.primary || ix.uniqueConstraint) lines.push(`CONSTRAINT ${q(named(ix.name))} ${keyDefinition(ix)}`)
  for (const k of t.checks) lines.push(`CONSTRAINT ${q(named(k.name))} CHECK ${paren(k.definition)}`)
  out.push(`CREATE TABLE ${target} (\n${lines.map((l) => `    ${l}`).join(',\n')}\n)`)
  for (const ix of t.indexes) {
    if (ix.primary || ix.uniqueConstraint) continue
    const made = indexStatement(target, ix)
    if (made === null) continue
    out.push(made)
    if (ix.disabled) out.push(`ALTER INDEX ${q(ix.name)} ON ${target} DISABLE`)
  }
  // a check the source does not enforce is not enforced on the copy: its records may break it too
  for (const k of t.checks)
    if (k.disabled) out.push(`ALTER TABLE ${target} NOCHECK CONSTRAINT ${q(named(k.name))}`)
  const comments = [
    ...commentStatements(
      [
        ['SCHEMA', to.schema],
        ['TABLE', to.name],
      ],
      null,
      t.comment,
    ),
    ...t.columns.flatMap((c) =>
      commentStatements(
        [
          ['SCHEMA', to.schema],
          ['TABLE', to.name],
          ['COLUMN', c.name],
        ],
        null,
        c.comment,
      ),
    ),
  ]
  out.push(...comments.map((c) => (across ? c.replace(/^EXEC sys\./, `EXEC ${q(to.database)}.sys.`) : c)))
  if (plan.content === 'structure_and_data')
    out.push(dataStatement(source, target, sourceColumns, sourceColumns))
  if (plan.foreignKeys) {
    for (const f of t.foreign) {
      const self = sameName(f.refSchema, t.schema) && sameName(f.refTable, t.name)
      if (across && !self) continue
      const fk = self ? { ...f, refSchema: to.schema, refTable: to.name } : f
      out.push(
        `ALTER TABLE ${target}${f.disabled ? ' WITH NOCHECK' : ''} ADD CONSTRAINT ${q(named(f.name))} ${foreignDefinition(fk)}`,
      )
      if (f.disabled) out.push(`ALTER TABLE ${target} NOCHECK CONSTRAINT ${q(named(f.name))}`)
    }
  }
  // after the records: a trigger of the copy does not fire for what the source already holds
  for (const tr of plan.triggers) {
    const name = nameOnCopy(tr.name, t.name, to.name)
    const text = rewriteModule(tr.definition, {
      verb: 'CREATE',
      name: [to.schema, name],
      on: [to.schema, to.name],
    })
    if (text === null) continue
    out.push(text)
    if (tr.disabled) out.push(`DISABLE TRIGGER ${q(to.schema)}.${q(name)} ON ${target}`)
  }
  return out
}

async function targetColumns(s: MssqlSession, to: Place): Promise<TargetColumn[] | null> {
  const db = q(to.database)
  const rows = await s.rows(
    `SELECT c.name, CONVERT(nvarchar(1), c.is_computed), CONVERT(nvarchar(1), c.is_identity), t.name
       FROM ${db}.sys.columns c
       JOIN ${db}.sys.objects o ON o.object_id = c.object_id AND o.type = 'U'
       JOIN ${db}.sys.schemas sc ON sc.schema_id = o.schema_id
       JOIN ${db}.sys.types t ON t.user_type_id = c.system_type_id
      WHERE sc.name = @p0 AND o.name = @p1 ORDER BY c.column_id`,
    [to.schema, to.name],
    'copy',
  )
  if (rows.length === 0) return null
  return rows.map((r) => ({
    name: str(r[0]),
    written: bit(r[1]) || r[3] === 'timestamp',
    identity: bit(r[2]),
  }))
}

/** The statement that empties a table of the session's database. */
export async function emptyStatement(s: MssqlSession, ref: ObjectRef): Promise<string> {
  serverOf(s, ref)
  const [db, schema, table, ...rest] = ref.path
  if (db?.kind !== 'database' || schema?.kind !== 'schema' || table?.kind !== 'table' || rest.length > 0)
    return refuse('Only a table is emptied')
  inDatabase(s, db.name)
  await readTable(s, schema.name, table.name)
  return `TRUNCATE TABLE ${q(schema.name)}.${q(table.name)}`
}

export async function copyOptions(s: MssqlSession, ref: ObjectRef): Promise<readonly PropertySpec[]> {
  // a database is copied through its dump, which takes no options of the copy
  if (ref.path.length === 1 && ref.path[0]?.kind === 'database') {
    serverOf(s, ref)
    return []
  }
  placeOf(s, ref)
  return TABLE_COPY_OPTIONS
}

export async function copyStatements(s: MssqlSession, copy: ObjectCopy): Promise<string[]> {
  const from = placeOf(s, copy.source)
  const to = placeOf(s, copy.target)
  inDatabase(s, from.database)
  const o = copy.options ?? {}
  for (const name of Object.keys(o))
    if (!TABLE_COPY_OPTIONS.some((x) => x.name === name)) refuse(`A copy of a table has no switch "${name}"`)
  const source = await readTable(s, from.schema, from.name)
  const across = !sameName(to.database, from.database)
  const triggers =
    o.triggers === 'true' && !across && copy.content !== 'data'
      ? (
          await s.rows(
            `SELECT tr.name, m.definition, CONVERT(nvarchar(1), tr.is_disabled)
               FROM sys.triggers tr JOIN sys.sql_modules m ON m.object_id = tr.object_id
              WHERE tr.parent_id = @p0 AND m.definition IS NOT NULL ORDER BY tr.name`,
            [source.objectId],
            'copy',
          )
        ).map((r) => ({ name: str(r[0]), definition: str(r[1]), disabled: bit(r[2]) }))
      : []
  return copyBatches({
    source,
    database: from.database,
    target: to,
    triggers,
    targetColumns: copy.content === 'data' ? await targetColumns(s, to) : null,
    content: copy.content,
    dropTarget: o.dropTarget === 'true',
    foreignKeys: o.foreignKeys !== 'false',
  })
}
