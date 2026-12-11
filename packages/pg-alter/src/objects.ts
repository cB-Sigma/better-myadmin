/**
 * What can be altered in place for everything that is not a table: indexes, constraints, views,
 * sequences, functions, triggers, policies, rules and types. Where PostgreSQL has no ALTER for a
 * change, the object is marked to be dropped and created again.
 */
import {
  type ConstraintObject,
  type DbObject,
  type DefaultPrivilegesObject,
  type EventTriggerObject,
  type FunctionObject,
  type IndexObject,
  type PolicyObject,
  type RuleObject,
  type SequenceObject,
  type StatisticsObject,
  type TriggerObject,
  type TypeObject,
  type ViewObject,
  aclStatements,
} from '@bettermyadmin/pg-ddl'
import { Phase, type PlanContext, describeObject } from './context.ts'
import { diffOptions, pgLit, qi, qn } from './sql.ts'
import { outOfBounds } from './table.ts'

const BRIEF = 'ACCESS EXCLUSIVE lock, held for an instant'
const SCAN = 'The rows are read once; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).'

// ---- indexes ---------------------------------------------------------------------------------------

/** `WITH (…)` of an index definition, and the definition without it. */
function indexParts(def: string): { rest: string; options: string[] } {
  const m = / WITH \(([^()]*)\)(?= TABLESPACE | WHERE |$)/.exec(def)
  if (!m) return { rest: def, options: [] }
  const options = (m[1] as string).split(', ').map((o) => o.replace(/^([\w.]+)='(.*)'$/, '$1=$2'))
  return { rest: def.slice(0, m.index) + def.slice(m.index + m[0].length), options }
}

const tableFlags = (
  ctx: PlanContext,
  o: IndexObject | ConstraintObject,
  cur: { clustered: boolean; replicaIdentity: boolean } | null,
  index: string,
) => {
  const table = qn(o.tableSchema, o.tableName)
  if (o.clustered && !cur?.clustered)
    ctx.add(
      Phase.post,
      o,
      `ALTER TABLE ${table} CLUSTER ON ${qi(index)}`,
      'metadata',
      'Only says which index the next CLUSTER orders the table by; no row moves now. SHARE UPDATE EXCLUSIVE lock.',
      null,
    )
  else if (cur?.clustered && !o.clustered)
    ctx.add(
      Phase.post,
      o,
      `ALTER TABLE ${table} SET WITHOUT CLUSTER`,
      'metadata',
      'The next CLUSTER has to name an index. SHARE UPDATE EXCLUSIVE lock.',
      null,
    )
  if (o.replicaIdentity && !cur?.replicaIdentity)
    ctx.add(
      Phase.post,
      o,
      `ALTER TABLE ${table} REPLICA IDENTITY USING INDEX ${qi(index)}`,
      'metadata',
      `Logical replication identifies changed rows by this index's columns. ${BRIEF}.`,
      null,
    )
}

export function alterIndex(ctx: PlanContext, cur: IndexObject, want: IndexObject): void {
  if (cur.def !== want.def) {
    const a = indexParts(cur.def)
    const b = indexParts(want.def)
    if (a.rest !== b.rest) {
      ctx.recreate.set(cur.key, 'an index is built again when its columns, method or condition change')
      return
    }
    const name = qn(want.schema, want.name)
    const o = diffOptions(a.options, b.options)
    if (o.set.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER INDEX ${name} SET (${o.set.join(', ')})`,
        'metadata',
        'Applies to pages written from now on; REINDEX applies it to the whole index. SHARE UPDATE EXCLUSIVE lock for most parameters.',
      )
    if (o.reset.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER INDEX ${name} RESET (${o.reset.join(', ')})`,
        'metadata',
        'Back to the default. SHARE UPDATE EXCLUSIVE lock for most parameters.',
      )
  }
  tableFlags(ctx, want, cur, want.name)
}

// ---- constraints -----------------------------------------------------------------------------------

const DEFERRABLE =
  /( NOT DEFERRABLE| DEFERRABLE)?( INITIALLY DEFERRED| INITIALLY IMMEDIATE)?(?= NOT VALID$| NOT ENFORCED$|$)/

export function alterConstraint(ctx: PlanContext, cur: ConstraintObject, want: ConstraintObject): void {
  const table = qn(want.tableSchema, want.tableName)
  if (cur.def !== want.def) {
    if (cur.def === `${want.def} NOT VALID`) {
      ctx.add(
        Phase.post,
        want,
        `ALTER TABLE ${table} VALIDATE CONSTRAINT ${qi(want.name)}`,
        'scan',
        `${SCAN} It fails when a row does not pass, and the constraint then stays as it is.`,
      )
    } else if (
      want.variety === 'f' &&
      cur.def.replace(DEFERRABLE, '') === want.def.replace(DEFERRABLE, '') &&
      !want.def.endsWith(' NOT VALID') === !cur.def.endsWith(' NOT VALID')
    ) {
      const mode = (DEFERRABLE.exec(want.def)?.[0] ?? '').trim() || 'NOT DEFERRABLE'
      ctx.add(
        Phase.alter,
        want,
        `ALTER TABLE ${table} ALTER CONSTRAINT ${qi(want.name)} ${mode}`,
        'metadata',
        'When the foreign key is checked: at each statement or at commit. No row is read. SHARE ROW EXCLUSIVE lock.',
      )
    } else {
      ctx.recreate.set(cur.key, 'a constraint is dropped and added again when its definition changes')
      return
    }
  }
  if (want.indexName) tableFlags(ctx, want, cur, want.indexName)
}

// ---- views -----------------------------------------------------------------------------------------

export function alterView(ctx: PlanContext, cur: ViewObject, want: ViewObject): void {
  const name = qn(want.schema, want.name)
  if (want.kind === 'materializedView') {
    if (cur.def !== want.def || (cur.accessMethod ?? 'heap') !== (want.accessMethod ?? 'heap')) {
      ctx.recreate.set(cur.key, 'the query of a materialized view cannot be replaced')
      return
    }
    const o = diffOptions(cur.options, want.options)
    if (o.set.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER MATERIALIZED VIEW ${name} SET (${o.set.join(', ')})`,
        'metadata',
        'Storage parameters apply to pages written from now on. SHARE UPDATE EXCLUSIVE lock for most of them.',
      )
    if (o.reset.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER MATERIALIZED VIEW ${name} RESET (${o.reset.join(', ')})`,
        'metadata',
        'Back to the defaults.',
      )
    if (cur.populated !== want.populated)
      ctx.add(
        Phase.post,
        want,
        `REFRESH MATERIALIZED VIEW ${name}${want.populated ? '' : ' WITH NO DATA'}`,
        want.populated ? ['rewrite', 'long-lock'] : 'destructive',
        want.populated
          ? 'The query runs and its result replaces the contents; the view cannot be read meanwhile (ACCESS EXCLUSIVE lock).'
          : 'The contents are thrown away and the view cannot be read until it is refreshed.',
      )
    return
  }
  const options = diffOptions(cur.options, want.options)
  if (cur.def !== want.def) {
    const extends_ = cur.columns.every((c, i) => {
      const w = want.columns[i]
      return (
        w !== undefined &&
        w.name === c.name &&
        w.type === c.type &&
        (w.collation ?? null) === (c.collation ?? null)
      )
    })
    if (!extends_) {
      ctx.recreate.set(
        cur.key,
        'CREATE OR REPLACE VIEW can only add columns at the end: a view whose columns change their name, type or order is dropped and created again',
      )
      return
    }
    const all = diffOptions([], want.options).set
    ctx.add(
      Phase.createLate,
      want,
      `CREATE OR REPLACE VIEW ${name}${all.length > 0 ? ` WITH (${all.join(', ')})` : ''} AS\n${want.def}`,
      'metadata',
      `The query is replaced; what uses the view keeps working, as its columns are the same or more. ${BRIEF}.`,
    )
    if (options.reset.length > 0)
      ctx.add(
        Phase.post,
        want,
        `ALTER VIEW ${name} RESET (${options.reset.join(', ')})`,
        'metadata',
        `Back to the default. ${BRIEF}.`,
      )
  } else {
    if (options.set.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER VIEW ${name} SET (${options.set.join(', ')})`,
        'metadata',
        `security_barrier, security_invoker and check_option decide how the view is run and what may be written through it. ${BRIEF}.`,
      )
    if (options.reset.length > 0)
      ctx.add(
        Phase.alter,
        want,
        `ALTER VIEW ${name} RESET (${options.reset.join(', ')})`,
        'metadata',
        `Back to the default. ${BRIEF}.`,
      )
  }
  for (const w of want.columns) {
    const c = cur.columns.find((x) => x.name === w.name)
    if ((c?.defaultExpr ?? null) === w.defaultExpr) continue
    ctx.add(
      Phase.post,
      want,
      `ALTER VIEW ${name} ALTER COLUMN ${qi(w.name)} ${w.defaultExpr === null ? 'DROP DEFAULT' : `SET DEFAULT ${w.defaultExpr}`}`,
      'metadata',
      `What an INSERT through the view puts in the column when it gives no value. ${BRIEF}.`,
    )
  }
}

// ---- sequences -------------------------------------------------------------------------------------

export function alterSequence(ctx: PlanContext, cur: SequenceObject, want: SequenceObject): void {
  const name = qn(want.schema, want.name)
  const parts: string[] = []
  if (cur.type !== want.type) parts.push(`AS ${want.type}`)
  if (cur.increment !== want.increment) parts.push(`INCREMENT BY ${want.increment}`)
  if (cur.min !== want.min) parts.push(`MINVALUE ${want.min}`)
  if (cur.max !== want.max) parts.push(`MAXVALUE ${want.max}`)
  if (cur.start !== want.start) parts.push(`START WITH ${want.start}`)
  if (cur.cache !== want.cache) parts.push(`CACHE ${want.cache}`)
  if (cur.cycle !== want.cycle) parts.push(want.cycle ? 'CYCLE' : 'NO CYCLE')
  if (outOfBounds(cur, want)) parts.push('RESTART')
  if (parts.length > 0)
    ctx.add(
      Phase.alter,
      want,
      `ALTER SEQUENCE ${name} ${parts.join(' ')}`,
      'metadata',
      'How the next values are made. The current value stays; START only matters at the next RESTART. Values already cached by sessions may still be handed out.',
    )
  if (cur.unlogged !== want.unlogged)
    ctx.add(
      Phase.alter,
      want,
      `ALTER SEQUENCE ${name} SET ${want.unlogged ? 'UNLOGGED' : 'LOGGED'}`,
      'rewrite',
      'The sequence (one row) is written again. An unlogged sequence starts over after a crash.',
    )
  sequenceOwner(ctx, cur, want)
}

export function sequenceOwner(ctx: PlanContext, cur: SequenceObject | null, want: SequenceObject): void {
  const a = cur?.ownedBy
  const b = want.ownedBy
  if ((a?.tableKey ?? null) === (b?.tableKey ?? null) && (a?.column ?? null) === (b?.column ?? null)) return
  ctx.add(
    Phase.post,
    want,
    `ALTER SEQUENCE ${qn(want.schema, want.name)} OWNED BY ${b ? `${qn(b.schema, b.table)}.${qi(b.column)}` : 'NONE'}`,
    'metadata',
    b
      ? 'The sequence is dropped with the column from now on.'
      : 'The sequence stands on its own: dropping the column leaves it.',
    null,
  )
}

// ---- functions -------------------------------------------------------------------------------------

/** The part of pg_get_functiondef OR REPLACE cannot change: names and types of the arguments, the result. */
const signature = (def: string): string => {
  const at = def.indexOf('\n LANGUAGE ')
  return (at < 0 ? def : def.slice(0, at)).replace(/ DEFAULT [^,)\n]+/g, '')
}
const defaults = (def: string): number => {
  const at = def.indexOf('\n LANGUAGE ')
  return (at < 0 ? def : def.slice(0, at)).split(' DEFAULT ').length - 1
}

export function alterFunction(ctx: PlanContext, cur: FunctionObject, want: FunctionObject): void {
  if (
    cur.def === want.def &&
    JSON.stringify(cur.aggregate) === JSON.stringify(want.aggregate) &&
    cur.variety === want.variety
  )
    return
  if (
    cur.def === null ||
    want.def === null ||
    cur.variety !== want.variety ||
    signature(cur.def) !== signature(want.def) ||
    defaults(want.def) < defaults(cur.def)
  ) {
    ctx.recreate.set(
      cur.key,
      'CREATE OR REPLACE cannot change the result type, the names of the arguments or take a default away: the routine is dropped and created again',
    )
    return
  }
  const parsed = !/\nAS /.test(want.def)
  ctx.add(
    parsed ? Phase.createLate : Phase.createEarly,
    want,
    want.def.trimEnd(),
    'metadata',
    'The body and the attributes (volatility, strictness, SECURITY DEFINER, PARALLEL, COST, ROWS, SET) are replaced as one; calls already running finish with the old body. Owner and privileges stay.',
  )
}

// ---- triggers, rules, policies ----------------------------------------------------------------------

const FIRES: Record<string, string> = { O: 'ENABLE', D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' }

export function alterTrigger(ctx: PlanContext, cur: TriggerObject, want: TriggerObject): void {
  if (cur.def !== want.def && cur.def !== null && want.def !== null) {
    ctx.recreate.set(cur.key, 'a trigger is dropped and created again when its definition changes')
    return
  }
  if (cur.enabled !== want.enabled)
    ctx.add(
      Phase.post,
      want,
      `ALTER TABLE ${qn(want.tableSchema, want.tableName)} ${FIRES[want.enabled] ?? 'ENABLE'} TRIGGER ${qi(want.name)}`,
      'metadata',
      'Whether the trigger fires: always, never, or depending on session_replication_role. SHARE ROW EXCLUSIVE lock.',
    )
}

export function alterRule(ctx: PlanContext, cur: RuleObject, want: RuleObject): void {
  if (cur.def !== want.def)
    ctx.add(
      Phase.createLate,
      want,
      want.def.replace(/^CREATE RULE /, 'CREATE OR REPLACE RULE ').replace(/;\s*$/, ''),
      'metadata',
      `The rule is replaced in one step. ${BRIEF}.`,
    )
  if (cur.enabled !== want.enabled)
    ctx.add(
      Phase.post,
      want,
      `ALTER TABLE ${qn(want.tableSchema, want.tableName)} ${FIRES[want.enabled] ?? 'ENABLE'} RULE ${qi(want.name)}`,
      'metadata',
      `Whether the rule is applied. ${BRIEF}.`,
    )
}

const roleList = (roles: string[]) =>
  roles.length === 0 ? 'PUBLIC' : roles.map((r) => (r === 'public' ? 'PUBLIC' : qi(r))).join(', ')

export function alterPolicy(ctx: PlanContext, cur: PolicyObject, want: PolicyObject): void {
  if (
    cur.command !== want.command ||
    cur.permissive !== want.permissive ||
    (cur.using !== null && want.using === null) ||
    (cur.withCheck !== null && want.withCheck === null)
  ) {
    ctx.recreate.set(
      cur.key,
      'ALTER POLICY cannot change the command a policy is for, make it restrictive or permissive, or take an expression away',
    )
    return
  }
  const parts: string[] = []
  if (JSON.stringify(cur.roles) !== JSON.stringify(want.roles)) parts.push(`TO ${roleList(want.roles)}`)
  if (cur.using !== want.using && want.using !== null) parts.push(`USING (${want.using})`)
  if (cur.withCheck !== want.withCheck && want.withCheck !== null)
    parts.push(`WITH CHECK (${want.withCheck})`)
  if (parts.length > 0)
    ctx.add(
      Phase.post,
      want,
      `ALTER POLICY ${qi(want.name)} ON ${qn(want.tableSchema, want.tableName)} ${parts.join(' ')}`,
      'metadata',
      `Which rows the roles see and may write changes at once, for queries started afterwards. ${BRIEF}.`,
    )
}

export function alterEventTrigger(ctx: PlanContext, cur: EventTriggerObject, want: EventTriggerObject): void {
  if (
    cur.event !== want.event ||
    cur.func !== want.func ||
    JSON.stringify(cur.tags) !== JSON.stringify(want.tags)
  ) {
    ctx.recreate.set(
      cur.key,
      'an event trigger is dropped and created again when its event, tags or function change',
    )
    return
  }
  if (cur.enabled !== want.enabled)
    ctx.add(
      Phase.post,
      want,
      `ALTER EVENT TRIGGER ${qi(want.name)} ${FIRES[want.enabled] ?? 'ENABLE'}`,
      'metadata',
      'Whether the trigger fires on DDL commands.',
    )
}

export function alterStatistics(ctx: PlanContext, cur: StatisticsObject, want: StatisticsObject): void {
  if (cur.def !== want.def) {
    ctx.recreate.set(
      cur.key,
      'extended statistics are dropped and created again when their definition changes',
    )
    return
  }
  if (cur.target !== want.target)
    ctx.add(
      Phase.alter,
      want,
      `ALTER STATISTICS ${qn(want.schema, want.name)} SET STATISTICS ${want.target ?? (ctx.version.atLeast(17) ? 'DEFAULT' : '-1')}`,
      'metadata',
      'Used by the next ANALYZE.',
    )
}

// ---- types -----------------------------------------------------------------------------------------

export function alterType(ctx: PlanContext, cur: TypeObject, want: TypeObject): void {
  const name = qn(want.schema, want.name)
  if (cur.variety !== want.variety) {
    ctx.recreate.set(cur.key, 'a type cannot become another kind of type')
    return
  }
  switch (want.variety) {
    case 'e': {
      const a = cur.labels
      const b = want.labels
      if (JSON.stringify(a) === JSON.stringify(b)) return
      const kept = b.filter((l) => a.includes(l))
      if (kept.length === a.length && a.every((l, i) => kept[i] === l)) {
        // every label is still there, in the same order: the new ones go in between
        const now = [...a]
        for (const [i, label] of b.entries()) {
          if (now.includes(label)) continue
          const next = b.slice(i + 1).find((l) => now.includes(l))
          const where =
            next !== undefined
              ? ` BEFORE ${pgLit(next)}`
              : now.length > 0
                ? ` AFTER ${pgLit(now[now.length - 1] as string)}`
                : ''
          ctx.add(
            Phase.createEarly,
            want,
            `ALTER TYPE ${name} ADD VALUE ${pgLit(label)}${where}`,
            'metadata',
            'The label is added where it sorts. It can be used once the transaction that adds it has committed, not before.',
          )
          now.splice(next !== undefined ? now.indexOf(next) : now.length, 0, label)
        }
        return
      }
      if (a.length === b.length) {
        const changed = a.map((l, i) => [l, b[i] as string] as const).filter(([x, y]) => x !== y)
        if (changed.every(([x, y]) => !b.includes(x) && !a.includes(y))) {
          for (const [from, to] of changed)
            ctx.add(
              Phase.rename,
              want,
              `ALTER TYPE ${name} RENAME VALUE ${pgLit(from)} TO ${pgLit(to)}`,
              'metadata',
              'Every row that holds the label reads with the new name: rows store the label by number.',
            )
          return
        }
      }
      const gone = a.filter((l) => !b.includes(l))
      const why =
        gone.length > 0
          ? `PostgreSQL cannot remove a label from an enum (${gone.map(pgLit).join(', ')}): rows may still hold it`
          : 'PostgreSQL cannot change the order of the labels of an enum'
      if (!recreateType(ctx, cur, why))
        ctx.refused.push(
          `${name}: ${why}. The way round is a new type with the labels wanted, each column moved to it with ALTER COLUMN … TYPE … USING, and the old type dropped.`,
        )
      return
    }
    case 'd': {
      if (cur.baseType !== want.baseType || (cur.collation ?? null) !== (want.collation ?? null)) {
        if (!recreateType(ctx, cur, 'the type a domain is over cannot be changed'))
          ctx.refused.push(
            `${name}: the type a domain is over cannot be changed while columns are of the domain.`,
          )
        return
      }
      if (cur.defaultExpr !== want.defaultExpr)
        ctx.add(
          Phase.alter,
          want,
          `ALTER DOMAIN ${name} ${want.defaultExpr === null ? 'DROP DEFAULT' : `SET DEFAULT ${want.defaultExpr}`}`,
          'metadata',
          'For rows inserted from now on.',
        )
      const gone = cur.constraints.filter(
        (k) => !want.constraints.some((w) => w.name === k.name && w.def === k.def),
      )
      const come = want.constraints.filter(
        (k) => !cur.constraints.some((c) => c.name === k.name && c.def === k.def),
      )
      for (const k of gone) {
        const validated = come.find((w) => w.name === k.name && k.def === `${w.def} NOT VALID`)
        const renamed = come.find((w) => w.def === k.def && !cur.constraints.some((c) => c.name === w.name))
        if (validated) {
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} VALIDATE CONSTRAINT ${qi(k.name)}`,
            'scan',
            'Every column of the domain is read once to make sure all values pass (SHARE UPDATE EXCLUSIVE on those tables).',
          )
          come.splice(come.indexOf(validated), 1)
        } else if (renamed && !want.constraints.some((w) => w.name === k.name)) {
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} RENAME CONSTRAINT ${qi(k.name)} TO ${qi(renamed.name)}`,
            'metadata',
            'Only the name changes.',
          )
          come.splice(come.indexOf(renamed), 1)
        } else
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} DROP CONSTRAINT ${qi(k.name)}`,
            'metadata',
            'Values are no longer checked against it.',
          )
      }
      for (const k of come) {
        const notValid = k.def.endsWith(' NOT VALID')
        if (ctx.options.lowLock && !notValid) {
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} ADD CONSTRAINT ${qi(k.name)} ${k.def} NOT VALID`,
            'metadata',
            'New values are checked from now on; the values stored are not read yet.',
          )
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} VALIDATE CONSTRAINT ${qi(k.name)}`,
            'scan',
            'Every column of the domain is read once to make sure all values pass.',
          )
        } else
          ctx.add(
            Phase.alter,
            want,
            `ALTER DOMAIN ${name} ADD CONSTRAINT ${qi(k.name)} ${k.def}`,
            notValid ? 'metadata' : 'long-lock',
            notValid
              ? 'New values are checked from now on; the values stored are not read.'
              : 'Every column of the domain, in every table, is read to make sure all values pass; those tables cannot be written meanwhile.',
          )
      }
      if (cur.notNull !== want.notNull)
        ctx.add(
          Phase.alter,
          want,
          `ALTER DOMAIN ${name} ${want.notNull ? 'SET' : 'DROP'} NOT NULL`,
          want.notNull ? 'long-lock' : 'metadata',
          want.notNull
            ? 'Every column of the domain is read to make sure none holds NULL.'
            : 'NULL is accepted from now on.',
        )
      return
    }
    case 'c': {
      const renames = (ctx.options.columnRenames ?? []).filter((r) => r.object === cur.key)
      const before = cur.attributes.map((a) => ({
        ...a,
        name: renames.find((r) => r.from === a.name)?.to ?? a.name,
      }))
      for (const r of renames)
        ctx.add(
          Phase.rename,
          want,
          `ALTER TYPE ${name} RENAME ATTRIBUTE ${qi(r.from)} TO ${qi(r.to)}`,
          'metadata',
          'Only the name changes; tables of the type follow with CASCADE only.',
        )
      for (const a of before)
        if (!want.attributes.some((w) => w.name === a.name))
          ctx.add(
            Phase.alter,
            want,
            `ALTER TYPE ${name} DROP ATTRIBUTE ${qi(a.name)}`,
            'destructive',
            'Values of the type lose the attribute. It fails while a table has a column of the type.',
          )
      for (const w of want.attributes) {
        const a = before.find((x) => x.name === w.name)
        const type = `${w.type}${w.collation ? ` COLLATE ${w.collation}` : ''}`
        if (!a)
          ctx.add(
            Phase.alter,
            want,
            `ALTER TYPE ${name} ADD ATTRIBUTE ${qi(w.name)} ${type}`,
            'metadata',
            'Values stored before read NULL for the new attribute.',
          )
        else if (a.type !== w.type || (a.collation ?? null) !== (w.collation ?? null))
          ctx.add(
            Phase.alter,
            want,
            `ALTER TYPE ${name} ALTER ATTRIBUTE ${qi(w.name)} TYPE ${type}`,
            'metadata',
            'It fails while a table has a column of the type: stored values would have to be converted.',
          )
      }
      const expected = [
        ...before.filter((a) => want.attributes.some((w) => w.name === a.name)).map((a) => a.name),
        ...want.attributes.filter((w) => !before.some((a) => a.name === w.name)).map((w) => w.name),
      ]
      if (expected.some((n, i) => want.attributes[i]?.name !== n))
        ctx.warnings.push(
          `${name}: attributes cannot be moved; new ones come last (${expected.map(qi).join(', ')}).`,
        )
      return
    }
    default: {
      const strip = (t: TypeObject) =>
        JSON.stringify({
          ...t,
          key: '',
          deps: [],
          comments: [],
          owner: null,
          acl: null,
          defaultAcl: [],
          name: '',
          schema: '',
          multirangeName: t.multirangeName,
        })
      if (strip(cur) !== strip(want) && !recreateType(ctx, cur, 'a range or base type cannot be altered'))
        ctx.refused.push(`${name}: a range or base type cannot be altered while something is of that type.`)
    }
  }
}

/** A type can be dropped and created again as long as no table (and so no stored value) is of it. */
function recreateType(ctx: PlanContext, cur: TypeObject, why: string): boolean {
  if (ctx.options.recreate === false) return false
  const seen = new Set<string>()
  const stack = [cur.key]
  while (stack.length > 0) {
    const key = stack.pop() as string
    for (const d of ctx.dependents(key)) {
      if (seen.has(d.key)) continue
      if (d.kind === 'table' || d.kind === 'materializedView') return false
      seen.add(d.key)
      stack.push(d.key)
    }
  }
  ctx.recreate.set(cur.key, why)
  return true
}

// ---- default privileges ----------------------------------------------------------------------------

const DEFAULT_PRIVILEGE_KINDS: Record<string, string> = {
  r: 'TABLES',
  S: 'SEQUENCES',
  f: 'FUNCTIONS',
  T: 'TYPES',
  n: 'SCHEMAS',
  L: 'LARGE OBJECTS',
}

export function defaultPrivileges(
  ctx: PlanContext,
  cur: DefaultPrivilegesObject | null,
  want: DefaultPrivilegesObject | null,
): void {
  const o = (want ?? cur) as DefaultPrivilegesObject
  const on = DEFAULT_PRIVILEGE_KINDS[o.objectType]
  if (!on) return
  const prefix = `ALTER DEFAULT PRIVILEGES FOR ROLE ${qi(o.role)} ${o.schema !== null ? `IN SCHEMA ${qi(o.schema)} ` : ''}`
  const statements = aclStatements({
    on,
    acl: want ? want.entries : o.defaults,
    defaults: cur ? cur.entries : o.defaults,
    owner: o.role,
    prefix,
  })
  for (const s of statements)
    ctx.add(
      Phase.post,
      o,
      s.replace(/;\s*$/, ''),
      'metadata',
      `Applies to ${on.toLowerCase()} that ${qi(o.role)} creates from now on${o.schema !== null ? ` in ${qi(o.schema)}` : ''}; what exists keeps its privileges.`,
    )
}

/** Any other kind: the same or not. */
export function alterOther(ctx: PlanContext, cur: DbObject, want: DbObject): void {
  const strip = (o: DbObject) =>
    JSON.stringify({ ...o, key: '', deps: [], comments: [], owner: null, acl: null, defaultAcl: [] })
  if (strip(cur) !== strip(want))
    ctx.recreate.set(cur.key, `PostgreSQL has no ALTER for this change to ${describeObject(want)}`)
}
