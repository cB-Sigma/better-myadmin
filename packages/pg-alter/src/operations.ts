/**
 * Statements that are not a difference between two states: dropping with what depends on the
 * object, emptying tables, rebuilding indexes, refreshing materialized views, security labels.
 */
import type { DbObject } from '@bettermyadmin/pg-ddl'
import { describeObject } from './context.ts'
import { dropStatement, plan } from './plan.ts'
import { pgLit, qi, qn } from './sql.ts'
import type { Plan, PlanOptions, PlannedStatement } from './types.ts'

const one = (s: PlannedStatement, warnings: string[] = []): Plan => ({
  statements: [s],
  warnings,
  refused: [],
})

/** The statements that create the objects in an empty place, in an order that works. */
export const planCreate = (objects: DbObject[], options: PlanOptions): Plan => plan([], objects, options)

const partOf = (o: DbObject, d: DbObject): boolean =>
  ('tableSchema' in d && d.tableSchema === o.schema && d.tableName === o.name && d.kind !== 'constraint') ||
  (d.kind === 'constraint' && d.tableKey === o.key && d.variety !== 'f') ||
  (d.kind === 'constraint' && d.tableKey === o.key) ||
  (d.kind === 'sequence' && d.ownedBy?.tableKey === o.key)

/** Everything that cannot exist without the object, nearest first; what is part of it is left out. */
export function dependentsOf(objects: DbObject[], key: string): DbObject[] {
  const root = objects.find((o) => o.key === key)
  if (!root) return []
  const out = new Map<string, DbObject>()
  const queue = [key]
  while (queue.length > 0) {
    const k = queue.shift() as string
    for (const d of objects) {
      if (d.key === key || out.has(d.key)) continue
      const needs =
        d.deps.includes(k) || (d.kind === 'table' && (d.defaultDeps.includes(k) || d.checkDeps.includes(k)))
      if (!needs) continue
      queue.push(d.key)
      if (!partOf(root, d) && !(root.kind === 'schema' && d.schema === root.name)) out.set(d.key, d)
    }
  }
  return [...out.values()]
}

export interface DropOptions {
  /** DROP … CASCADE: what depends on the object goes too */
  cascade?: boolean
  /** DROP INDEX CONCURRENTLY */
  concurrently?: boolean
}

/**
 * Drop one object. What depends on it is listed; without `cascade` the drop is refused when there
 * is any, as PostgreSQL would refuse it.
 */
export function planDrop(objects: DbObject[], key: string, options: DropOptions = {}): Plan {
  const o = objects.find((x) => x.key === key)
  if (!o) return { statements: [], warnings: [], refused: ['The object is not there (any more).'] }
  const dependents = dependentsOf(objects, key)
  const inside =
    o.kind === 'schema'
      ? objects.filter((x) => x.schema === o.name && x.kind !== 'schema' && !('tableSchema' in x))
      : []
  const listed = [...inside, ...dependents].map(describeObject)
  if (listed.length > 0 && !options.cascade)
    return {
      statements: [],
      warnings: [],
      refused: [
        `${describeObject(o)} cannot be dropped on its own: ${listed.join(', ')} ${listed.length === 1 ? 'depends' : 'depend'} on it. Drop ${listed.length === 1 ? 'it' : 'them'} first, or drop with CASCADE to take ${listed.length === 1 ? 'it' : 'them'} along.`,
      ],
    }
  const concurrently = (options.concurrently ?? false) && o.kind === 'index' && listed.length === 0
  const sql = dropStatement(o, { cascade: listed.length > 0, concurrently })
  if (sql === null)
    return {
      statements: [],
      warnings: [],
      refused: [`${describeObject(o)} is dropped with the object it belongs to.`],
    }
  const data = o.kind === 'table' ? ' with its rows, indexes, constraints, triggers and policies' : ''
  return one(
    {
      sql,
      safety: concurrently ? ['destructive', 'non-transactional'] : ['destructive'],
      note:
        listed.length > 0
          ? `Gone for good${data}, and with it (CASCADE): ${listed.join(', ')}. Where the dependent is a table, only the column, default or constraint that needs the object goes, not the table.`
          : `Gone for good${data}.${concurrently ? ' Waits for running queries instead of blocking them.' : ''}`,
      object: describeObject(o),
    },
    listed.length > 0 ? [`Also dropped: ${listed.join(', ')}.`] : [],
  )
}

export interface TruncateOptions {
  cascade?: boolean
  restartIdentity?: boolean
}

export function planTruncate(
  tables: Array<{ schema: string | null; name: string }>,
  options: TruncateOptions = {},
): Plan {
  const names = tables.map((t) => qn(t.schema, t.name))
  return one({
    sql: `TRUNCATE TABLE ${names.join(', ')}${options.restartIdentity ? ' RESTART IDENTITY' : ''}${options.cascade ? ' CASCADE' : ''}`,
    safety: ['destructive'],
    note: `Every row is gone at once, without firing DELETE triggers; the space is given back.${options.restartIdentity ? ' Sequences owned by the columns start over.' : ''}${options.cascade ? ' CASCADE empties every table with a foreign key to these as well.' : ' It fails when another table has a foreign key to one of these.'} ACCESS EXCLUSIVE lock; it can be rolled back inside a transaction.`,
    object: `table ${names.join(', ')}`,
  })
}

export interface ReindexOptions {
  concurrently?: boolean
  tablespace?: string
}

export function planReindex(
  what: { kind: 'index' | 'table' | 'schema'; schema: string | null; name: string },
  options: ReindexOptions = {},
): Plan {
  const name = what.kind === 'schema' ? qi(what.name) : qn(what.schema, what.name)
  const opts = options.tablespace ? ` (TABLESPACE ${qi(options.tablespace)})` : ''
  return one({
    sql: `REINDEX${opts} ${what.kind.toUpperCase()} ${options.concurrently ? 'CONCURRENTLY ' : ''}${name}`,
    safety: options.concurrently
      ? ['non-transactional', 'scan']
      : what.kind === 'schema'
        ? ['long-lock', 'non-transactional']
        : ['long-lock'],
    note: options.concurrently
      ? 'A new index is built beside the old one and takes its place; the table stays writable. When it fails, an INVALID index with a _ccnew suffix is left behind that has to be dropped.'
      : 'The index is written again from the table. Writes to the table wait, and so do reads that would use the index (ACCESS EXCLUSIVE lock on the index).',
    object: `${what.kind} ${name}`,
  })
}

export interface RefreshOptions {
  concurrently?: boolean
  withData?: boolean
}

export function planRefresh(
  view: { schema: string | null; name: string },
  options: RefreshOptions = {},
): Plan {
  const name = qn(view.schema, view.name)
  const noData = options.withData === false
  return one({
    sql: `REFRESH MATERIALIZED VIEW ${options.concurrently && !noData ? 'CONCURRENTLY ' : ''}${name}${noData ? ' WITH NO DATA' : ''}`,
    safety: noData ? ['destructive'] : options.concurrently ? ['scan'] : ['rewrite', 'long-lock'],
    note: noData
      ? 'The stored result is thrown away; the view cannot be read until it is refreshed.'
      : options.concurrently
        ? 'The query runs and only the rows that differ are changed; the view stays readable. It needs a unique index on plain columns of the view and a view that has been populated.'
        : 'The query runs and its result replaces the contents; the view cannot be read meanwhile (ACCESS EXCLUSIVE lock).',
    object: `materialized view ${name}`,
  })
}

/** `target` is what SECURITY LABEL names, e.g. `TABLE public.t` or `COLUMN public.t.c`; label null removes it. */
export function planSecurityLabel(target: string, provider: string | null, label: string | null): Plan {
  return one({
    sql: `SECURITY LABEL${provider ? ` FOR ${qi(provider)}` : ''} ON ${target} IS ${label === null ? 'NULL' : pgLit(label)}`,
    safety: ['metadata'],
    note: 'A label for a label provider (such as sepgsql) that is loaded in the server; PostgreSQL itself only stores it.',
    object: target,
  })
}
