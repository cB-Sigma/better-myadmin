/**
 * Comparing two databases or two schemas (`engine.feature('compare')`): both sides are read by
 * packages/pg-ddl, the objects of the source are matched to those of the target by what SQL calls
 * them, and packages/pg-alter plans the statements that make the target hold what the source holds.
 * The two sessions may belong to two servers, and to two majors: the statements are written for
 * the target's. Nothing is changed on either side.
 *
 * Two schemas of different names are compared under the target's name: on the source the schema is
 * renamed inside a transaction that is rolled back, so that the server itself writes every
 * definition with the other name. That needs the right to rename it (its owner, with CREATE on the
 * database); without it the comparison is refused with the reason.
 */
import type { Cell, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type {
  CompareDifference,
  ComparePort,
  CompareResult,
  CompareSide,
  Session,
} from '@bettermyadmin/engine-api/server'
import { type Plan, align, plan } from '@bettermyadmin/pg-alter'
import { type DbObject, type DdlConnection, type Snapshot, snapshot } from '@bettermyadmin/pg-ddl'
import { quoteIdent } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { rethrowNeutral } from './admin/run.ts'
import { PgEngineError } from './errors.ts'
import { type PgSession, pg } from './session.ts'

const refuse = (message: string, sqlState?: string): never => {
  throw new PgEngineError('other', message, sqlState !== undefined ? { sqlState } : {})
}

const connection = (s: PgSession): DdlConnection => ({
  query: (text, values = []) => s.rows(text, values, 'compare'),
})

const flag = (label: string, name: string, value: boolean, help: string): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  default: value ? 'true' : 'false',
  help,
})

export const COMPARE_OPTIONS: readonly PropertySpec[] = [
  flag(
    'Drop what the source does not have',
    'drop',
    true,
    'Off: objects only the target has are left alone.',
  ),
  flag(
    'Owners',
    'owner',
    false,
    'ALTER … OWNER TO where the owners differ. The roles must exist on the target.',
  ),
  flag('Comments', 'comments', true, 'COMMENT ON where the comments differ.'),
  flag(
    'Avoid long locks',
    'lowLock',
    false,
    'Constraints are added NOT VALID and validated afterwards; keys are built from an index made concurrently.',
  ),
  flag(
    'Build and drop indexes concurrently',
    'concurrently',
    false,
    'CREATE / DROP INDEX CONCURRENTLY: the statement runs outside a transaction.',
  ),
]

interface Scope {
  database: string
  schema: string | null
}

function scopeOf(side: CompareSide, which: string): Scope {
  const s = pg(side.session)
  const [db, schema, ...rest] = side.scope.path
  if (db === undefined || db.kind !== 'database' || rest.length > 0 || (schema && schema.kind !== 'schema'))
    return refuse(`The ${which} of a comparison is a database or a schema`)
  if (db.name !== s.database)
    refuse(`The ${which} connection is to the database "${s.database}", not "${db.name}"`)
  return { database: db.name, schema: schema?.name ?? null }
}

const idle = (s: PgSession, which: string): void => {
  if (s.txStatus !== 'I') refuse(`The ${which} connection has a transaction open`, '25001')
}

/** A schema read under another name: renamed, read, and the rename taken back. */
async function readAs(s: PgSession, schema: string, as: string): Promise<Snapshot> {
  const conn = connection(s)
  const exists = async (name: string): Promise<boolean> =>
    (await conn.query('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1', [name])).length > 0
  if (!(await exists(schema)))
    throw new PgEngineError('not-found', `There is no schema "${schema}"`, { sqlState: '3F000' })
  await conn.query('BEGIN')
  try {
    if (await exists(as)) {
      let aside = `${as}_bma_cmp`
      while (await exists(aside)) aside += '_'
      await conn.query(`ALTER SCHEMA ${quoteIdent(as)} RENAME TO ${quoteIdent(aside)}`)
    }
    await conn.query(`ALTER SCHEMA ${quoteIdent(schema)} RENAME TO ${quoteIdent(as)}`)
    return await snapshot(conn, { schemas: [as] }, { transaction: false })
  } catch (e) {
    if ((e as { code?: string; sqlState?: string }).code === '42501' || /must be owner/.test(String(e)))
      refuse(
        `Comparing the schema "${schema}" with one of another name needs the right to rename it (its owner): the comparison reads it under the name "${as}" inside a transaction that is rolled back`,
        '42501',
      )
    return rethrowNeutral(e, '')
  } finally {
    await conn.query('ROLLBACK').catch(() => {})
  }
}

async function readSide(s: PgSession, scope: Scope, as: string | null): Promise<Snapshot> {
  try {
    if (scope.schema === null) return await snapshot(connection(s), {})
    if (as !== null && as !== scope.schema) return await readAs(s, scope.schema, as)
    return await snapshot(connection(s), { schemas: [scope.schema] })
  } catch (e) {
    if (e instanceof PgEngineError) throw e
    return rethrowNeutral(e, '')
  }
}

const on = (options: Readonly<Record<string, Cell>>, name: string): boolean => {
  const spec = COMPARE_OPTIONS.find((o) => o.name === name)
  const v = options[name]
  return v === undefined || v === null ? spec?.default === 'true' : v === 'true'
}

/** What the plan does to each object, in the order the objects first appear. */
export function differences(p: Plan): CompareDifference[] {
  const seen = new Map<string, Set<string>>()
  for (const st of p.statements) {
    const verb = /^\s*(CREATE|DROP)\b/i.exec(st.sql)?.[1]?.toUpperCase() ?? 'ALTER'
    const set = seen.get(st.object) ?? new Set<string>()
    set.add(verb)
    seen.set(st.object, set)
  }
  return [...seen].map(([object, verbs]) => ({
    object,
    change:
      verbs.size === 1 && verbs.has('CREATE')
        ? 'create'
        : verbs.size === 1 && verbs.has('DROP')
          ? 'drop'
          : 'alter',
  }))
}

/** The plan that takes `target` to `source`, both as snapshots. */
export function compareSnapshots(
  source: Snapshot,
  target: Snapshot,
  options: Readonly<Record<string, Cell>> = {},
): CompareResult {
  const aligned = align(target.objects, source.objects)
  let desired: DbObject[] = aligned
  if (!on(options, 'drop')) {
    const kept = new Set(aligned.map((o) => o.key))
    desired = [...aligned, ...target.objects.filter((o) => !kept.has(o.key))]
  }
  const p = plan(target.objects, desired, {
    versionNum: target.versionNum,
    owner: on(options, 'owner'),
    comments: on(options, 'comments'),
    lowLock: on(options, 'lowLock'),
    concurrently: on(options, 'concurrently'),
  })
  const warnings = [...p.warnings]
  const major = (n: number) => Math.floor(n / 10000)
  if (major(source.versionNum) !== major(target.versionNum))
    warnings.unshift(
      `The source is PostgreSQL ${major(source.versionNum)} and the target ${major(target.versionNum)}: each writes definitions its own way, so some objects may be reported as different that are not, and what only the newer version has cannot be created on the older.`,
    )
  for (const sk of [...source.skipped, ...target.skipped])
    warnings.push(`Not compared: ${sk.kind} ${sk.identity} (${sk.reason})`)
  return {
    differences: differences(p),
    statements: p.statements.map((st) => ({
      query: { language: PG_SQL, text: `${st.sql};` },
      safety: [...st.safety],
      note: st.note,
      object: st.object,
    })),
    warnings,
    refused: [...p.refused],
  }
}

export function createComparePort(): ComparePort {
  return {
    compareOptions: (_s: Session) => COMPARE_OPTIONS.map((o) => ({ ...o })),

    async compare(source, target, options = {}): Promise<CompareResult> {
      const from = scopeOf(source, 'source')
      const to = scopeOf(target, 'target')
      if ((from.schema === null) !== (to.schema === null))
        refuse('A database is compared with a database, and a schema with a schema')
      const known = new Set(COMPARE_OPTIONS.map((o) => o.name))
      for (const name of Object.keys(options))
        if (!known.has(name)) refuse(`A comparison has no option "${name}"`)
      const a = pg(source.session)
      const b = pg(target.session)
      if (a === b) refuse('The two sides of a comparison need a connection each')
      idle(a, 'source')
      idle(b, 'target')
      // the target first: a failure there costs the source nothing
      const there = await readSide(b, to, null)
      const here = await readSide(a, from, to.schema)
      const result = compareSnapshots(here, there, options)
      if (from.schema !== null && from.schema !== to.schema)
        result.warnings.unshift(
          `The schema "${from.schema}" was read as "${to.schema}". Function bodies kept as text are not rewritten: a body that names "${from.schema}" still does.`,
        )
      return result
    },
  }
}

export type { ObjectRef }
