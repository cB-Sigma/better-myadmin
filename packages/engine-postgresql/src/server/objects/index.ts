/**
 * The `ddl` port for the kinds of ./kinds.ts, around the port of ../ddl.ts (databases, schemas,
 * extensions, sequences), which keeps its kinds.
 *
 * A change is planned by packages/pg-alter from the database as it is and the object as the form
 * wants it. `script` returns the statements in the order they run, each preceded by a comment with
 * what it costs (its safety classes and an explanation); `apply` runs them: in one transaction
 * where every statement allows it, otherwise the transactional runs each in their own and the
 * statements that cannot be in a transaction alone, with a report of how far it got when one fails.
 */
import type { Cell, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  DdlChange,
  DdlPort,
  ObjectProperties,
  ObjectSummary,
  Session,
} from '@bettermyadmin/engine-api/server'
import {
  type ApplyReport,
  type Plan,
  apply as applyPlan,
  dependentsOf,
  plan,
  planCreate,
  planDrop,
  planOnServer,
} from '@bettermyadmin/pg-alter'
import { type DbObject, type DdlConnection, type Snapshot, snapshot } from '@bettermyadmin/pg-ddl'
import { quoteIdent, quoteQualified } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../../descriptor/index.ts'
import { rethrowNeutral } from '../admin/run.ts'
import { PgEngineError } from '../errors.ts'
import { type PgSession, pg } from '../session.ts'
import { type Address, KINDS as BASE_KINDS, type Kind, type Values } from './kinds.ts'
import { MORE_KINDS, holdsSecret, maskSecrets } from './more-kinds.ts'
import { definitionText, partsFields, putTogether, shapeOf, takeApart } from './parts/index.ts'
import { identityArguments, routineKey } from './parts/routine.ts'
import { RELATION_RULES, relationChange } from './relations.ts'

const KINDS: readonly Kind[] = [...BASE_KINDS, ...MORE_KINDS]
const kindOf = (kind: string): Kind | undefined => KINDS.find((k) => k.spec.kind === kind)
/** The kind an object addressed under a tree kind is changed by: its own, or one that covers it (function for procedure). */
const kindAt = (kind: string): Kind | undefined =>
  kindOf(kind) ?? KINDS.find((k) => k.spec.covers?.includes(kind) === true)
/** A kind that lives in a database outside every schema. */
const atDatabase = (k: Kind): boolean => k.spec.parentKinds.includes('database')

const refuse = (message: string, sqlState?: string): never => {
  throw new PgEngineError('other', message, sqlState !== undefined ? { sqlState } : {})
}

export const PG_OBJECT_KINDS: readonly string[] = KINDS.map((k) => k.spec.kind)

const connection = (s: PgSession): DdlConnection => ({
  // a statement that holds a secret (the password of a user mapping) is logged masked
  query: async (text, values = []) =>
    holdsSecret(text)
      ? (await s.q(text, values, 'ddl', false, maskSecrets(text))).rows
      : s.rows(text, values, 'ddl'),
})

/** The database as it is. Inside a transaction of the caller's, read in that transaction. */
const read = (s: PgSession, schemas?: string[]): Promise<Snapshot> =>
  snapshot(connection(s), schemas ? { schemas } : {}, s.txStatus === 'I' ? {} : { transaction: false })

const ON_TABLE = new Set(['constraint', 'index', 'trigger', 'rule', 'policy'])

interface Target {
  kind: Kind
  address: Address
}

function targetOf(s: PgSession, ref: ObjectRef): Target | null {
  const last = ref.path[ref.path.length - 1]
  const kind = last ? kindAt(last.kind) : undefined
  if (!kind || !last) return null
  if (ref.server !== s.serverIndex) refuse('The reference belongs to another server')
  const [db, second, third, fourth, ...rest] = ref.path
  if (db === undefined || db.kind !== 'database' || rest.length > 0)
    return refuse('A PostgreSQL object is addressed as database, schema, object')
  if (db.name !== s.database)
    refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
  if (atDatabase(kind)) {
    if (third !== undefined) refuse(`A ${kind.spec.label.toLowerCase()} is addressed below its database`)
    return { kind, address: { database: db.name, schema: null, table: null, name: last.name } }
  }
  if (second?.kind !== 'schema') return refuse('The object is addressed below a schema')
  if (ON_TABLE.has(kind.spec.kind)) {
    if (third === undefined || fourth === undefined)
      return refuse(`A ${kind.spec.kind} is addressed below its table`)
    return { kind, address: { database: db.name, schema: second.name, table: third.name, name: fourth.name } }
  }
  if (third === undefined || fourth !== undefined)
    return refuse(`A ${kind.spec.kind} is addressed below its schema`)
  return { kind, address: { database: db.name, schema: second.name, table: null, name: third.name } }
}

const CHECK = 'check:'

/**
 * The model keeps a table's valid CHECK constraints with the table. Here each is a constraint like
 * the others, under a key of its own.
 */
function withChecks(objects: DbObject[]): DbObject[] {
  const out = [...objects]
  for (const t of objects) {
    if (t.kind !== 'table') continue
    for (const k of t.checks) {
      if (!k.local) continue
      const identity = `${quoteIdent(k.name)} on ${quoteQualified(t.schema ?? '', t.name)}`
      out.push({
        key: `${CHECK}${t.key}:${k.name}`,
        kind: 'constraint',
        schema: t.schema,
        name: k.name,
        variety: 'c',
        tableSchema: t.schema ?? '',
        tableName: t.name,
        tableKey: t.key,
        tableIsPartitioned: t.relkind === 'p',
        def: k.def,
        indexName: null,
        parentIndex: null,
        clustered: false,
        replicaIdentity: false,
        comments: t.comments.filter((c) => c.type === 'table constraint' && c.identity === identity),
        deps: [t.key],
      })
    }
  }
  return out
}

/** The desired state with a constraint of the form put where the model keeps it. */
function placeConstraint(objects: DbObject[], cur: DbObject | undefined, next: DbObject | null): DbObject[] {
  const one = (next ?? cur) as Extract<DbObject, { kind: 'constraint' }>
  const valid =
    next !== null && next.kind === 'constraint' && next.variety === 'c' && !/ NOT VALID$/i.test(next.def)
  const inTable = cur?.key.startsWith(CHECK) ?? false
  return objects
    .filter((o) => !(cur && !inTable && o.key === cur.key && (valid || next === null)))
    .map((o) => {
      if (cur && !inTable && o.key === cur.key && next) return next
      if (o.kind !== 'table' || o.key !== one.tableKey || (!inTable && !valid)) return o
      const identity = (name: string) => `${quoteIdent(name)} on ${quoteQualified(o.schema ?? '', o.name)}`
      const t = { ...o, checks: [...o.checks], comments: [...o.comments] }
      if (inTable && cur) {
        t.checks = t.checks.filter((k) => k.name !== cur.name)
        t.comments = t.comments.filter(
          (c) => !(c.type === 'table constraint' && c.identity === identity(cur.name)),
        )
      }
      if (valid && next?.kind === 'constraint') {
        t.checks.push({ name: next.name, def: next.def, local: true })
        t.comments.push(...next.comments.map((c) => ({ ...c, identity: identity(next.name) })))
      }
      return t
    })
    .concat(next && !valid && (!cur || inTable) ? [next] : [])
}

function find(objects: DbObject[], t: Target): DbObject | undefined {
  const a = t.address
  const at = (o: DbObject, same: (named: string) => boolean): boolean => {
    if (!t.kind.is(o) || !same(t.kind.refName(o))) return false
    if ('tableSchema' in o) return o.tableSchema === a.schema && o.tableName === a.table
    return o.schema === a.schema
  }
  // a routine is found under either way its arguments are printed (with the default IN or without)
  const found = objects.find((o) =>
    at(o, (named) => named === a.name || (o.kind === 'function' && routineKey(named) === routineKey(a.name))),
  )
  if (found !== undefined || a.name.includes('(')) return found
  // and under its name alone while no other routine of the schema shares it: what a page that has
  // just made one knows of it
  const sharing = objects.filter((o) => o.kind === 'function' && at(o, () => o.name === a.name))
  return sharing.length === 1 ? sharing[0] : undefined
}

const RELATION_KIND: Record<string, string> = { table: 'table', view: 'view', materializedView: 'matview' }

/** The reference of an object of the model, for the kinds that have one here. */
function refOf(s: PgSession, objects: DbObject[], o: DbObject): ObjectRef | null {
  const kind = KINDS.find((k) => k.is(o))
  const db = { kind: 'database', name: s.database }
  if (!kind) {
    if (o.kind === 'sequence' && o.schema !== null)
      return {
        server: s.serverIndex,
        path: [db, { kind: 'schema', name: o.schema }, { kind: 'sequence', name: o.name }],
      }
    return null
  }
  const self = { kind: kind.spec.kind, name: kind.refName(o) }
  if (atDatabase(kind)) return { server: s.serverIndex, path: [db, self] }
  if ('tableSchema' in o) {
    const table = objects.find(
      (t) => t.kind in RELATION_KIND && t.schema === o.tableSchema && t.name === o.tableName,
    )
    return {
      server: s.serverIndex,
      path: [
        db,
        { kind: 'schema', name: o.tableSchema },
        { kind: RELATION_KIND[table?.kind ?? 'table'] ?? 'table', name: o.tableName },
        self,
      ],
    }
  }
  return o.schema === null
    ? null
    : { server: s.serverIndex, path: [db, { kind: 'schema', name: o.schema }, self] }
}

const comment = (text: string): string =>
  text
    .split('\n')
    .map((l) => `-- ${l}`)
    .join('\n')

/** One query per statement, each under a comment with its safety classes and what it does. */
export function preview(p: Plan): NativeQuery[] {
  const head = p.warnings.map((w) => comment(`Note: ${w}`))
  return p.statements.map((st, i) => ({
    language: PG_SQL,
    text: `${i === 0 && head.length > 0 ? `${head.join('\n')}\n` : ''}${comment(`[${st.safety.join(', ')}] ${st.note}`)}\n${maskSecrets(st.sql)};`,
    step: {
      classes: [...st.safety],
      note: st.note,
      warnings: i === 0 ? [...p.warnings] : [],
      statement: maskSecrets(st.sql),
    },
  }))
}

/** A plan that cannot be carried out as asked is an error that says why. */
function checked(p: Plan): Plan {
  if (p.refused.length > 0) refuse(p.refused.join(' '), '0A000')
  return p
}

/** The parents a table form names, as the objects they are. */
function resolveParents(objects: DbObject[], o: DbObject): void {
  if (o.kind !== 'table') return
  o.parents = o.parents.map((p) => {
    if (p.key !== '') return p
    const parent = objects.find((x) => x.kind === 'table' && x.schema === p.schema && x.name === p.name)
    return parent
      ? { schema: p.schema, name: p.name, key: parent.key }
      : refuse(`There is no table ${p.schema}.${p.name}`, '42P01')
  })
}

/** The table an index, constraint, trigger, rule or policy of the form is on. */
function resolveTable(objects: DbObject[], o: DbObject, t: Target): void {
  if (!('tableSchema' in o)) return
  const table = objects.find(
    (x) => x.kind in RELATION_KIND && x.schema === t.address.schema && x.name === t.address.table,
  )
  if (!table) {
    refuse(`There is no table ${t.address.schema}.${t.address.table}`, '42P01')
    return
  }
  if ('tableKey' in o && o.tableKey === '') o.tableKey = table.key
  if (o.kind === 'constraint') o.tableIsPartitioned = table.kind === 'table' && table.relkind === 'p'
  if (!o.deps.includes(table.key)) o.deps = [...o.deps, table.key]
}

/** Whether CREATE OR REPLACE VIEW takes the new query: asked of the server, and taken back. */
async function replaceable(s: PgSession, name: string, query: string): Promise<boolean> {
  if (s.txStatus !== 'I') return false
  await s.rows('BEGIN', [], 'ddl')
  try {
    await s.rows(`CREATE OR REPLACE VIEW ${name} AS\n${query}`, [], 'ddl')
    return true
  } catch (e) {
    // 42P16: the columns do not line up. Anything else is wrong with the query itself.
    if (
      (e as { code?: string; sqlState?: string }).code === '42P16' ||
      /cannot (drop columns from|change (name|data type|collation) of) view/.test(
        String((e as Error).message),
      )
    )
      return false
    rethrowNeutral(e, query)
  } finally {
    await s.rows('ROLLBACK', [], 'ddl').catch(() => {})
  }
}

/** The plan of a change to one of the kinds here. */
export async function planChange(session: Session, change: DdlChange): Promise<Plan> {
  const s = pg(session)
  const t = targetOf(s, change.ref) ?? refuse('The reference names no object kind that has a form')
  for (const side of [change.before, change.after])
    if (side !== null && side.kind !== t.kind.spec.kind)
      refuse(`The properties are not those of a ${t.kind.spec.kind}`)
  const before = await read(s)
  let cur = find(withChecks(before.objects), t)

  if (change.after === null) {
    if (change.before === null) refuse('A change creates, alters or drops')
    if (!cur)
      throw new PgEngineError('not-found', `There is no ${t.kind.spec.kind} "${t.address.name}"`, {
        sqlState: '42704',
      })
    if (cur.key.startsWith(CHECK))
      return checked(
        plan(before.objects, placeConstraint(before.objects, cur, null), { versionNum: before.versionNum }),
      )
    return checked(
      planDrop(before.objects, cur.key, {
        cascade: change.options?.cascade === 'true',
        concurrently: change.options?.concurrently === 'true',
      }),
    )
  }

  const known = new Set(t.kind.spec.properties.map((p) => p.name))
  for (const name of Object.keys(change.after.values))
    if (!known.has(name)) refuse(`A ${t.kind.spec.kind} has no property "${name}"`)
  // a definition sent as the parts of its form is put together here; a new routine is named as the
  // form names it, and its reference gets the arguments its definition says
  const sent = change.after.values
  const built: Record<string, Cell> = { ...sent }
  const creates = change.before === null
  for (const field of partsFields(t.kind.spec.kind)) {
    const shape = shapeOf(t.kind.spec.kind, field)
    const value = sent[field]
    if (shape === undefined || value === undefined) continue
    built[field] = definitionText(
      shape,
      value,
      creates && shape === 'routine' && typeof sent.name === 'string'
        ? {
            routineName: quoteQualified(
              typeof sent.schema === 'string' && sent.schema !== '' ? sent.schema : (t.address.schema ?? ''),
              sent.name,
            ),
          }
        : undefined,
    )
  }
  const values: Values = built
  if (creates && t.kind.spec.kind === 'function' && !t.address.name.includes('(')) {
    t.address.name = `${t.address.name}(${typeof values.definition === 'string' ? identityArguments(values.definition) : ''})`
    cur = find(withChecks(before.objects), t)
  }
  if (change.before === null && cur)
    refuse(`The ${t.kind.spec.kind} "${t.address.name}" exists already`, '42710')
  if (change.before !== null && !cur)
    throw new PgEngineError('not-found', `There is no ${t.kind.spec.kind} "${t.address.name}"`, {
      sqlState: '42704',
    })
  if (
    change.before === null &&
    typeof values.name === 'string' &&
    t.kind.refName({
      name: values.name,
      identityArguments: /\((.*)\)$/s.exec(t.address.name)?.[1] ?? '',
    } as DbObject) !== t.address.name
  )
    refuse('The name of a new object is the name of its reference')

  const w = t.kind.write(cur ?? null, values, t.address, before.versionNum)
  const object = w.object
  resolveParents(before.objects, object)
  resolveTable(before.objects, object, t)
  if (object.kind === 'view' && cur?.kind === 'view' && cur.def !== object.def) {
    // the planner replaces a view in place when its columns are still there: ask the server
    if (
      await replaceable(
        s,
        `"${cur.schema?.replace(/"/g, '""')}"."${cur.name.replace(/"/g, '""')}"`,
        object.def,
      )
    )
      object.columns = cur.columns
  }
  const desired =
    object.kind === 'constraint'
      ? placeConstraint(before.objects, cur, object)
      : cur
        ? before.objects.map((o) => (o.key === cur.key ? object : o))
        : [...before.objects, object]
  const using: Record<string, string> = {}
  for (const [column, expr] of Object.entries(w.using)) if (cur) using[`${cur.key}.${column}`] = expr
  const options = {
    lowLock: values._lowLock === 'true',
    concurrently: values._concurrently === 'true',
    columnRenames: cur ? w.columnRenames.map((r) => ({ object: cur.key, ...r })) : [],
    using,
  }
  // a rename changes how the server prints what names the object: it is tried, and taken back
  const renaming =
    cur !== undefined &&
    (cur.name !== object.name || cur.schema !== object.schema || options.columnRenames.length > 0)
  const planned =
    renaming && s.txStatus === 'I'
      ? await planOnServer(connection(s), desired, { ...options, before })
      : plan(before.objects, desired, { ...options, versionNum: before.versionNum })
  return checked(planned)
}

function failure(report: ApplyReport): never {
  const f = report.failed
  throw new PgEngineError(
    'other',
    `${f?.message ?? 'The change failed'} (statement ${(f?.index ?? 0) + 1}: ${maskSecrets(f?.sql ?? '').split('\n')[0]}). ${report.advice ?? ''}`.trim(),
  )
}

/** The kinds of ./kinds.ts on top of a port for the others. */
export function withObjectKinds(base: DdlPort): DdlPort {
  const mine = (ref: ObjectRef): boolean => {
    const last = ref.path[ref.path.length - 1]
    return last !== undefined && kindAt(last.kind) !== undefined
  }
  return {
    relationChange(session, relation) {
      return relationChange(this, session, relation)
    },
    relationRules: () => RELATION_RULES,
    // what is read of an object is the base port's, whatever form this port has for its kind
    ...(base.facts !== undefined ? { facts: base.facts.bind(base) } : {}),
    ...(base.statement !== undefined ? { statement: base.statement.bind(base) } : {}),
    // a kind of this port replaces the base port's description of it (one that is only read), and
    // so does one that covers it: a procedure has the function's form
    kinds: (s) => [...base.kinds(s).filter((k) => kindAt(k.kind) === undefined), ...KINDS.map((k) => k.spec)],

    async list(session, parent, kind): Promise<ObjectSummary[]> {
      const k = kindOf(kind)
      if (!k) return base.list(session, parent, kind)
      const s = pg(session)
      const [db, schema, rel] = parent.path
      if (db?.kind !== 'database' || db.name !== s.database)
        return refuse(`This connection is to the database "${s.database}"`)
      const below = atDatabase(k) ? null : (schema?.name ?? refuse(`A ${kind} is listed below a schema`))
      const snap = await read(s, below === null ? undefined : [below])
      const out: ObjectSummary[] = []
      for (const o of withChecks(snap.objects)) {
        if (!k.is(o)) continue
        if (
          'tableSchema' in o
            ? o.tableSchema !== below || (rel !== undefined && o.tableName !== rel.name)
            : o.schema !== below
        )
          continue
        const ref = refOf(s, snap.objects, o)
        if (ref) out.push({ ref, kind, label: k.refName(o), summary: k.read(o, snap.objects), features: [] })
      }
      return out.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    },

    async properties(session, ref): Promise<ObjectProperties> {
      const s = pg(session)
      const t = targetOf(s, ref)
      if (!t) return base.properties(session, ref)
      const snap = await read(s, t.address.schema === null ? undefined : [t.address.schema])
      const o = find(withChecks(snap.objects), t)
      if (!o)
        throw new PgEngineError('not-found', `There is no ${t.kind.spec.kind} "${t.address.name}"`, {
          sqlState: '42704',
        })
      return { kind: t.kind.spec.kind, values: t.kind.read(o, snap.objects) }
    },

    async takeApart(session, kind, property, text) {
      const shape = shapeOf(kind, property)
      if (shape === undefined) {
        if (base.takeApart !== undefined) return base.takeApart(session, kind, property, text)
        return refuse(`The ${property} of a ${kind} has no parts`)
      }
      return takeApart(shape, text)
    },

    async putTogether(session, kind, property, parts, named) {
      const shape = shapeOf(kind, property)
      if (shape === undefined) {
        if (base.putTogether !== undefined) return base.putTogether(session, kind, property, parts, named)
        return refuse(`The ${property} of a ${kind} has no parts`)
      }
      return putTogether(
        shape,
        parts,
        named !== undefined && named.name !== ''
          ? {
              routineName:
                named.namespace !== undefined && named.namespace !== ''
                  ? quoteQualified(named.namespace, named.name)
                  : quoteIdent(named.name),
            }
          : undefined,
      )
    },

    async definition(session, ref) {
      const s = pg(session)
      const t = targetOf(s, ref)
      if (!t) return base.definition(session, ref)
      const snap = await read(s, t.address.schema === null ? undefined : [t.address.schema])
      const o = find(withChecks(snap.objects), t)
      if (!o)
        throw new PgEngineError('not-found', `There is no ${t.kind.spec.kind} "${t.address.name}"`, {
          sqlState: '42704',
        })
      return planCreate([o], { versionNum: snap.versionNum }).statements.map((st) => ({
        language: PG_SQL,
        text: `${maskSecrets(st.sql)};`,
      }))
    },

    async script(session, change) {
      if (!mine(change.ref)) return base.script(session, change)
      return preview(await planChange(session, change))
    },

    async apply(session, change) {
      if (!mine(change.ref)) return base.apply(session, change)
      const s = pg(session)
      const planned = await planChange(session, change)
      const alone = planned.statements.find((st) => st.safety.includes('non-transactional'))
      if (s.txStatus !== 'I') {
        // inside the caller's transaction the statements are simply run: the caller ends it
        if (alone)
          refuse(`${alone.sql.split(' ', 3).join(' ')} cannot run inside a transaction block`, '25001')
        for (const st of planned.statements) {
          try {
            await connection(s).query(st.sql)
          } catch (e) {
            rethrowNeutral(e, maskSecrets(st.sql))
          }
        }
      } else {
        const report = await applyPlan(connection(s), planned)
        if (!report.ok) failure(report)
      }
      if (planned.statements.some((st) => / (TYPE|DOMAIN) /.test(st.sql))) s.shared.types = null
      return preview(planned)
    },

    async dependencies(session, ref) {
      const s = pg(session)
      const t = targetOf(s, ref)
      if (!t) return base.dependencies ? base.dependencies(session, ref) : { dependsOn: [], dependents: [] }
      const snap = await read(s)
      const o = find(withChecks(snap.objects), t)
      if (!o)
        throw new PgEngineError('not-found', `There is no ${t.kind.spec.kind} "${t.address.name}"`, {
          sqlState: '42704',
        })
      const refs = (list: DbObject[]) =>
        list.map((d) => refOf(s, snap.objects, d)).filter((r): r is ObjectRef => r !== null)
      const needs = [...o.deps, ...(o.kind === 'table' ? [...o.defaultDeps, ...o.checkDeps] : [])]
      return {
        dependsOn: refs(snap.objects.filter((d) => needs.includes(d.key) && d.kind !== 'schema')),
        dependents: refs(dependentsOf(snap.objects, o.key)),
      }
    },
  }
}
