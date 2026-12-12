/**
 * References between tables as a diagram changes them: a foreign key from the columns of one table
 * to the columns of another, or its removal. What comes back is an ordinary change of the
 * `constraint` kind, so it is previewed, classified and run like every other.
 */
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { DdlChange, DdlPort, RelationChange, Session } from '@bettermyadmin/engine-api/server'
import { quoteIdent, quoteQualified } from '@bettermyadmin/pg-sql'
import { PgEngineError } from '../errors.ts'

/** What a foreign key does with the referencing rows, the default first. */
export const RELATION_RULES = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] as const

const refuse = (message: string): never => {
  throw new PgEngineError('invalid-value', message, { sqlState: '22023' })
}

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

/** PostgreSQL's own default name of a foreign key, within the 63 bytes a name may have. */
export function defaultRelationName(table: string, fields: readonly string[]): string {
  const name = `${table}_${fields.join('_')}_fkey`
  return Buffer.byteLength(name) <= 63
    ? name
    : `${Buffer.from(name).subarray(0, 58).toString().replace(/�+$/, '')}_fkey`
}

export async function relationChange(port: DdlPort, s: Session, r: RelationChange): Promise<DdlChange> {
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
  const name = r.name ?? defaultRelationName(source.table, r.fields)
  const definition =
    `FOREIGN KEY (${r.fields.map(quoteIdent).join(', ')}) REFERENCES ` +
    `${quoteQualified(target.schema, target.table)} (${r.targetFields.map(quoteIdent).join(', ')})` +
    rule(r.onUpdate, 'ON UPDATE') +
    rule(r.onDelete, 'ON DELETE')
  const ref: ObjectRef = { server: r.source.server, path: [...source.path, { kind: 'constraint', name }] }
  return { ref, before: null, after: { kind: 'constraint', values: { name, definition } } }
}
