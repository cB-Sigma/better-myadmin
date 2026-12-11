/**
 * The change planner: the statements that take a database from the state one snapshot describes to
 * the state another describes, in an order that works, each with what it costs.
 *
 * Objects are matched by key (see `align`). What exists on both sides is altered in place where
 * PostgreSQL can; what it cannot alter is dropped and created again together with what depends on
 * it, unless a table would have to go: that is refused with the reason. What is new is written by
 * pg-ddl, the same code that scripts a whole database.
 */
import {
  type CommentEntry,
  type DbObject,
  type SequenceObject,
  type Snapshot,
  type TableObject,
  scriptWithReport,
  topoSort,
} from '@bettermyadmin/pg-ddl'
import { splitScript } from '@bettermyadmin/pg-sql'
import {
  type Entry,
  FUNCTION_WORD,
  KIND_ORDER,
  Phase,
  PlanContext,
  describeObject,
  isEarly,
} from './context.ts'
import { alterServer, alterUserMapping, alterWrapper, renamedForeign } from './foreign.ts'
import {
  alterConstraint,
  alterEventTrigger,
  alterFunction,
  alterIndex,
  alterOther,
  alterPolicy,
  alterRule,
  alterSequence,
  alterStatistics,
  alterTrigger,
  alterType,
  alterView,
  defaultPrivileges,
  sequenceOwner,
} from './objects.ts'
import { pgLit, qi, qn } from './sql.ts'
import { alterTable } from './table.ts'
import type { Plan, PlanOptions, PlannedStatement, Safety } from './types.ts'

const BRIEF = 'ACCESS EXCLUSIVE lock, held for an instant'

// ---- names -----------------------------------------------------------------------------------------

/** The word after ALTER / DROP and the name that follows it. */
export function target(o: DbObject): { word: string; name: string } | null {
  const name = qn(o.schema, o.name)
  switch (o.kind) {
    case 'table':
      return { word: o.relkind === 'f' ? 'FOREIGN TABLE' : 'TABLE', name }
    case 'view':
      return { word: 'VIEW', name }
    case 'materializedView':
      return { word: 'MATERIALIZED VIEW', name }
    case 'sequence':
      return { word: 'SEQUENCE', name }
    case 'index':
      return { word: 'INDEX', name }
    case 'statistics':
      return { word: 'STATISTICS', name }
    case 'type':
      return { word: o.variety === 'd' ? 'DOMAIN' : 'TYPE', name }
    case 'function':
      return {
        word: FUNCTION_WORD[o.variety],
        name: `${name}(${o.variety === 'a' && o.identityArguments === '' ? '*' : o.identityArguments})`,
      }
    case 'schema':
      return { word: 'SCHEMA', name: qi(o.name) }
    case 'eventTrigger':
      return { word: 'EVENT TRIGGER', name: qi(o.name) }
    case 'extension':
      return { word: 'EXTENSION', name: qi(o.name) }
    case 'collation':
      return { word: 'COLLATION', name }
    case 'foreignDataWrapper':
      return { word: 'FOREIGN DATA WRAPPER', name: qi(o.name) }
    case 'server':
      return { word: 'SERVER', name: qi(o.name) }
    default:
      return null
  }
}

const onTable = (o: DbObject): o is Extract<DbObject, { tableSchema: string }> => 'tableSchema' in o

/** The statement that drops one object, without its semicolon; null when it goes with something else. */
export function dropStatement(
  o: DbObject,
  opts: { cascade?: boolean; concurrently?: boolean } = {},
): string | null {
  const cascade = opts.cascade ? ' CASCADE' : ''
  switch (o.kind) {
    case 'constraint':
      return `ALTER TABLE ${qn(o.tableSchema, o.tableName)} DROP CONSTRAINT ${qi(o.name)}${cascade}`
    case 'trigger':
    case 'rule':
    case 'policy':
      return `DROP ${o.kind.toUpperCase()} ${qi(o.name)} ON ${qn(o.tableSchema, o.tableName)}${o.kind === 'policy' ? '' : cascade}`
    case 'index':
      return `DROP INDEX ${opts.concurrently && !opts.cascade ? 'CONCURRENTLY ' : ''}${qn(o.schema, o.name)}${cascade}`
    default: {
      const t = target(o)
      if (t) return `DROP ${t.word} ${t.name}${cascade}`
      const sql = scriptWithReport(miniSnapshot(0, [{ ...o, deps: [] }]), { drop: true }).sql
      for (const item of splitScript(sql))
        if (item.kind === 'sql' && /^\s*(--[^\n]*\n\s*)*DROP /.test(item.text))
          return item.text.replace(/^\s*(--[^\n]*\n\s*)*/, '').replace(/ IF EXISTS /, ' ') + cascade
      return null
    }
  }
}

const miniSnapshot = (versionNum: number, objects: DbObject[]): Snapshot => ({
  versionNum,
  database: '',
  scope: 'schemas',
  objects,
  skipped: [],
})

/** Objects in the order they can be created: each after what it needs. */
function creationOrder(objects: DbObject[]): DbObject[] {
  const keys = new Set(objects.map((o) => o.key))
  const byKey = new Map(objects.map((o) => [o.key, o]))
  const nodes = objects.map((o) => ({
    key: o.key,
    priority: KIND_ORDER[o.kind] ?? 30,
    label: `${o.schema ?? ''}\u0000${o.name}`,
    deps: new Set(o.deps.filter((k) => keys.has(k))),
  }))
  return topoSort(
    nodes,
    () => null,
    () => {},
  ).map((n) => byKey.get(n.key) as DbObject)
}

// ---- renames ---------------------------------------------------------------------------------------

/** `old` where a comment's identity names it: at the start or after " on ", up to the end, a dot or a parenthesis. */
function renameIn(identity: string, from: string, to: string): string {
  const at = (i: number) => {
    const end = identity[i + from.length]
    return identity.startsWith(from, i) && (end === undefined || end === '.' || end === '(' || end === ' ')
  }
  if (at(0)) return to + identity.slice(from.length)
  const on = identity.lastIndexOf(' on ')
  if (on >= 0 && at(on + 4)) return identity.slice(0, on + 4) + to + identity.slice(on + 4 + from.length)
  return identity
}

function applyRenames(ctx: PlanContext, cur: DbObject[]): void {
  const note = `Only the name changes; what refers to the object follows, as references are by OID. Functions that name it in their text do not. ${BRIEF}.`
  const everyComment = (fn: (c: CommentEntry) => void) => {
    for (const o of cur) for (const c of o.comments) fn(c)
  }

  // schemas first: everything in them is then addressed by the new name
  for (const o of cur) {
    const w = ctx.desired.get(o.key)
    if (o.kind !== 'schema' || w?.kind !== 'schema' || o.name === w.name) continue
    ctx.add(Phase.rename, w, `ALTER SCHEMA ${qi(o.name)} RENAME TO ${qi(w.name)}`, 'metadata', note)
    const from = o.name
    for (const x of cur) {
      if (x.schema === from && x.kind !== 'schema') x.schema = w.name
      if (onTable(x) && x.tableSchema === from) x.tableSchema = w.name
      if (x.kind === 'table') {
        for (const p of x.parents) if (p.schema === from) p.schema = w.name
        for (const c of x.columns) if (c.identity?.sequenceSchema === from) c.identity.sequenceSchema = w.name
      }
      if (x.kind === 'sequence' && x.ownedBy?.schema === from) x.ownedBy.schema = w.name
    }
    everyComment((c) => {
      c.identity = renameIn(c.identity, qi(from), qi(w.name))
    })
    o.name = w.name
  }

  // what lives in a schema
  for (const o of cur) {
    const w = ctx.desired.get(o.key)
    if (!w || w.kind !== o.kind || o.kind === 'schema' || (onTable(o) && o.kind !== 'index')) continue
    if (o.name === w.name && o.schema === w.schema) continue
    const t = target(o)
    if (!t || o.kind === 'extension' || o.kind === 'eventTrigger' || o.kind === 'collation') continue
    const before = { schema: o.schema, name: o.name, q: qn(o.schema, o.name) }
    if (o.name !== w.name)
      ctx.add(Phase.rename, w, `ALTER ${t.word} ${t.name} RENAME TO ${qi(w.name)}`, 'metadata', note)
    if (o.schema !== w.schema && w.schema !== null && o.kind !== 'index') {
      const moved = target({ ...o, name: w.name } as DbObject)
      ctx.add(
        Phase.rename,
        w,
        `ALTER ${t.word} ${moved?.name} SET SCHEMA ${qi(w.schema)}`,
        'metadata',
        `The object moves with what belongs to it (a table's indexes, constraints and owned sequences). ${BRIEF}.`,
      )
    }
    if (o.kind === 'foreignDataWrapper' || o.kind === 'server') renamedForeign(cur, o.kind, o.name, w.name)
    o.name = w.name
    if (o.kind !== 'index') o.schema = w.schema
    const after = qn(o.schema, o.name)
    if (o.kind === 'function' && o.def !== null) o.def = o.def.replace(` ${before.q}(`, ` ${after}(`)
    if (o.kind === 'index') o.def = o.def.replace(` INDEX ${qi(before.name)} ON `, ` INDEX ${qi(o.name)} ON `)
    if (o.kind === 'table' || o.kind === 'view' || o.kind === 'materializedView') {
      for (const x of cur) {
        if (onTable(x) && x.tableSchema === before.schema && x.tableName === before.name) {
          x.tableSchema = o.schema ?? ''
          x.tableName = o.name
          if (x.kind === 'index') {
            if (o.schema !== before.schema) x.schema = o.schema
            x.def = x.def.replace(
              new RegExp(` ON (ONLY )?${escapeRegExp(before.q)} USING `),
              (_m, only: string | undefined) => ` ON ${only ?? ''}${after} USING `,
            )
          }
          if (x.kind === 'constraint' && o.schema !== before.schema) x.schema = o.schema
        }
        if (x.kind === 'table')
          for (const p of x.parents) if (p.key === o.key) Object.assign(p, { schema: o.schema, name: o.name })
        if (x.kind === 'sequence' && x.ownedBy?.tableKey === o.key)
          Object.assign(x.ownedBy, { schema: o.schema, table: o.name })
      }
    }
    everyComment((c) => {
      c.identity = renameIn(c.identity, before.q, after)
    })
  }

  // columns
  for (const r of ctx.options.columnRenames ?? []) {
    const o = cur.find((x) => x.key === r.object)
    if (o?.kind !== 'table') continue
    const column = o.columns.find((c) => c.name === r.from)
    if (!column || !ctx.desired.has(o.key)) continue
    const q = qn(o.schema, o.name)
    ctx.add(
      Phase.rename,
      o,
      `ALTER ${o.relkind === 'f' ? 'FOREIGN TABLE' : 'TABLE'} ${q} RENAME COLUMN ${qi(r.from)} TO ${qi(r.to)}`,
      'metadata',
      `The values stay where they are; indexes, constraints and views follow. Functions and application queries that name the column do not. ${BRIEF}.`,
    )
    column.name = r.to
    for (const x of cur)
      if (x.kind === 'sequence' && x.ownedBy?.tableKey === o.key && x.ownedBy.column === r.from)
        x.ownedBy.column = r.to
    for (const c of o.comments) if (c.identity === `${q}.${qi(r.from)}`) c.identity = `${q}.${qi(r.to)}`
  }

  // what hangs on a table, and event triggers
  for (const o of cur) {
    const w = ctx.desired.get(o.key)
    if (!w || w.kind !== o.kind || o.name === w.name) continue
    const from = o.name
    if (o.kind === 'eventTrigger')
      ctx.add(
        Phase.rename,
        w,
        `ALTER EVENT TRIGGER ${qi(from)} RENAME TO ${qi(w.name)}`,
        'metadata',
        'Only the name changes.',
      )
    else if (o.kind === 'constraint') {
      ctx.add(
        Phase.rename,
        w,
        `ALTER TABLE ${qn(o.tableSchema, o.tableName)} RENAME CONSTRAINT ${qi(from)} TO ${qi(w.name)}`,
        'metadata',
        `Only the name changes${o.indexName ? ', and the name of the index behind the constraint with it' : ''}. ${BRIEF}.`,
      )
      if (o.indexName === from) o.indexName = w.name
    } else if (o.kind === 'trigger' || o.kind === 'rule' || o.kind === 'policy') {
      ctx.add(
        Phase.rename,
        w,
        `ALTER ${o.kind.toUpperCase()} ${qi(from)} ON ${qn(o.tableSchema, o.tableName)} RENAME TO ${qi(w.name)}`,
        'metadata',
        `Only the name changes. ${BRIEF}.`,
      )
      if (o.kind !== 'policy' && o.def !== null)
        o.def = o.def.replace(
          ` ${o.kind.toUpperCase()} ${qi(from)} `,
          ` ${o.kind.toUpperCase()} ${qi(w.name)} `,
        )
    } else continue
    o.name = w.name
    const table = o.kind === 'eventTrigger' ? '' : qn(o.tableSchema, o.tableName)
    for (const c of o.comments)
      if (c.identity === `${qi(from)} on ${table}`) c.identity = `${qi(w.name)} on ${table}`
      else if (c.identity === qi(from)) c.identity = qi(w.name)
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ---- comments and owners ---------------------------------------------------------------------------

const COMMENT_KEYWORD: Record<string, string> = {
  'composite type': 'TYPE',
  'statistics object': 'STATISTICS',
  'foreign-data wrapper': 'FOREIGN DATA WRAPPER',
}

/** What COMMENT ON names, from the type and identity pg_identify_object gives. */
export function commentTarget(c: Pick<CommentEntry, 'type' | 'identity'>): string {
  if (c.type.endsWith(' column')) return `COLUMN ${c.identity}`
  if (c.type === 'table constraint') return `CONSTRAINT ${c.identity.replace(/ on /, ' ON ')}`
  if (c.type === 'domain constraint') return `CONSTRAINT ${c.identity.replace(/ on /, ' ON DOMAIN ')}`
  if (c.type === 'aggregate') return `AGGREGATE ${c.identity.replace(/\(\)$/, '(*)')}`
  if (c.type === 'trigger' || c.type === 'rule' || c.type === 'policy')
    return `${c.type.toUpperCase()} ${c.identity.replace(/ on /, ' ON ')}`
  return `${COMMENT_KEYWORD[c.type] ?? c.type.toUpperCase()} ${c.identity}`
}

function comments(ctx: PlanContext, cur: DbObject, want: DbObject): void {
  const id = (c: CommentEntry) => `${c.type}\u0000${c.identity}`
  const old = new Map(cur.comments.map((c) => [id(c), c]))
  const now = new Map(want.comments.map((c) => [id(c), c]))
  for (const [k, c] of now)
    if (old.get(k)?.text !== c.text)
      ctx.add(
        Phase.post,
        want,
        `COMMENT ON ${commentTarget(c)} IS ${pgLit(c.text)}`,
        'metadata',
        'A description kept in the catalogs.',
      )
  for (const [k, c] of old)
    if (!now.has(k) && stillThere(want, c))
      ctx.add(
        Phase.post,
        want,
        `COMMENT ON ${commentTarget(c)} IS NULL`,
        'metadata',
        'The description is removed.',
      )
}

/** A comment on a column or constraint that is dropped goes with it. */
function stillThere(want: DbObject, c: CommentEntry): boolean {
  if (want.kind !== 'table') return true
  const q = qn(want.schema, want.name)
  if (c.type === 'table constraint') return want.checks.some((k) => c.identity === `${qi(k.name)} on ${q}`)
  if (!c.type.endsWith(' column')) return true
  return want.columns.some((col) => c.identity === `${q}.${qi(col.name)}`)
}

function owner(ctx: PlanContext, cur: DbObject, want: DbObject): void {
  if (!cur.owner || !want.owner || cur.owner === want.owner) return
  const t = target(want)
  if (!t || want.kind === 'index' || want.kind === 'extension') return
  ctx.add(
    Phase.post,
    want,
    `ALTER ${t.word} ${t.name} OWNER TO ${qi(want.owner)}`,
    'metadata',
    `The new owner may alter and drop the object and grant its privileges. Needs membership in the new role. ${BRIEF}.`,
  )
}

// ---- what pg-ddl writes, with what each statement costs ----------------------------------------------

interface Scripted {
  sql: string
  safety: Safety[]
  note: string
}

function classify(sql: string, ctx: PlanContext, partitioned: ReadonlySet<string>): Scripted[] {
  const low = ctx.options.lowLock ?? false
  const index = /^CREATE (UNIQUE )?INDEX /.exec(sql)
  if (index) {
    if (
      /^CREATE (UNIQUE )?INDEX \S+ ON ONLY /.test(sql) ||
      / ON ONLY /.test(sql.slice(0, sql.indexOf(' USING ')))
    )
      return [
        {
          sql,
          safety: ['metadata'],
          note: 'The index of the partitioned table itself, empty: the indexes of the partitions are attached to it.',
        },
      ]
    if (ctx.options.concurrently)
      return [
        {
          sql: sql.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX CONCURRENTLY '),
          safety: ['non-transactional', 'scan'],
          note: 'The table is read twice while inserts, updates and deletes go on (SHARE UPDATE EXCLUSIVE lock). It takes longer than a plain build and, when it fails, leaves an INVALID index behind that has to be dropped.',
        },
      ]
    return [
      {
        sql,
        safety: ['long-lock'],
        note: 'The table can be read but not written while the index is built (SHARE lock). CONCURRENTLY avoids that at the price of a slower build outside a transaction.',
      },
    ]
  }
  const constraint = /^ALTER TABLE (ONLY )?(.+)\n {4}ADD CONSTRAINT (\S+|"(?:[^"]|"")+") ([\s\S]*)$/.exec(sql)
  if (constraint) {
    const [, , table, name, def] = constraint as unknown as [string, string, string, string, string]
    if (def.endsWith(' NOT VALID'))
      return [
        {
          sql,
          safety: ['metadata'],
          note: `New and updated rows are checked from now on; the rows that exist are not read. ${BRIEF}.`,
        },
      ]
    if (def.startsWith('FOREIGN KEY') || def.startsWith('CHECK')) {
      const fk = def.startsWith('FOREIGN KEY')
      if (low && !/ NOT ENFORCED$/.test(def))
        return [
          {
            sql: `${sql} NOT VALID`,
            safety: ['metadata'],
            note: `New and updated rows are checked from now on; the rows that exist are not read yet. ${fk ? 'SHARE ROW EXCLUSIVE lock on both tables' : BRIEF}, held for an instant.`,
          },
          {
            sql: `ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`,
            safety: ['scan'],
            note: 'The rows are read once to make sure all pass; reads and writes go on (SHARE UPDATE EXCLUSIVE lock).',
          },
        ]
      return [
        {
          sql,
          safety: ['long-lock'],
          note: fk
            ? 'Every row is looked up in the referenced table while both tables are locked against writes (SHARE ROW EXCLUSIVE). NOT VALID followed by VALIDATE CONSTRAINT avoids the long lock.'
            : 'Every row is checked under an ACCESS EXCLUSIVE lock. NOT VALID followed by VALIDATE CONSTRAINT avoids the long lock.',
        },
      ]
    }
    const key = /^(PRIMARY KEY|UNIQUE)( NULLS NOT DISTINCT)? (\([^()]*\))( INCLUDE \([^()]*\))?$/.exec(def)
    if (low && key && !partitioned.has(table)) {
      const [, word, nulls, columns, include] = key
      return [
        {
          sql: `CREATE UNIQUE INDEX CONCURRENTLY ${name} ON ${table} ${columns}${include ?? ''}${nulls ?? ''}`,
          safety: ['non-transactional', 'scan'],
          note: 'The index behind the constraint is built while the table stays writable. When it fails (duplicate values), an INVALID index is left behind that has to be dropped.',
        },
        {
          sql: `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${word} USING INDEX ${name}`,
          safety: ['metadata'],
          note: `The index that was built becomes the constraint. ${BRIEF}${word === 'PRIMARY KEY' ? '; columns that still accept NULL are read once to make them NOT NULL' : ''}.`,
        },
      ]
    }
    return [
      {
        sql,
        safety: ['long-lock'],
        note: 'The index behind the constraint is built under an ACCESS EXCLUSIVE lock: the table can be neither read nor written meanwhile. Building a unique index CONCURRENTLY first and adding the constraint USING INDEX avoids that.',
      },
    ]
  }
  if (/^CREATE MATERIALIZED VIEW /.test(sql) && !/WITH NO DATA$/.test(sql))
    return [{ sql, safety: ['scan'], note: 'The query runs once and its result is stored.' }]
  if (/^REFRESH MATERIALIZED VIEW /.test(sql))
    return [
      {
        sql,
        safety: ['rewrite', 'long-lock'],
        note: 'The query runs and its result replaces the contents; the view cannot be read meanwhile.',
      },
    ]
  if (/^CREATE (UNLOGGED |FOREIGN )?TABLE /.test(sql))
    return [{ sql, safety: ['metadata'], note: 'A new, empty table.' }]
  if (/ATTACH PARTITION /.test(sql))
    return [
      {
        sql,
        safety: ['metadata'],
        note: 'Joins the partition to its partitioned table (or its index to the partitioned index).',
      },
    ]
  if (/^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES) /.test(sql))
    return [{ sql, safety: ['metadata'], note: 'Privileges.' }]
  if (/^COMMENT ON /.test(sql))
    return [{ sql, safety: ['metadata'], note: 'A description kept in the catalogs.' }]
  if (/ OWNER TO /.test(sql)) return [{ sql, safety: ['metadata'], note: 'The owner of the new object.' }]
  return [{ sql, safety: ['metadata'], note: 'Creates the object; nothing that exists is touched.' }]
}

/** The object a scripted statement is about: the one it names first, an object on a table before the table. */
function subject(sql: string, objects: DbObject[]): string | null {
  const head = sql.slice(0, 400)
  const where = (name: string): number => {
    const at = head.indexOf(name)
    return at >= 0 && !/[\w$"]/.test(head.charAt(at + name.length)) && !/[\w$".]/.test(head.charAt(at - 1))
      ? at
      : -1
  }
  let found: DbObject | null = null
  let first = head.length
  for (const o of objects) {
    if ('tableName' in o) {
      if (where(qi(o.name)) >= 0 && head.includes(qn(o.tableSchema, o.tableName))) return describeObject(o)
      continue
    }
    const at = where(o.schema === null ? qi(o.name) : qn(o.schema, o.name))
    if (at >= 0 && at < first) {
      first = at
      found = o
    }
  }
  return found ? describeObject(found) : null
}

function scripted(ctx: PlanContext, objects: DbObject[], phase: number): void {
  if (objects.length === 0) return
  const keys = new Set(objects.map((o) => o.key))
  const prepared = objects.map((o): DbObject => {
    const copy = { ...o, deps: o.deps.filter((k) => keys.has(k)) } as DbObject
    if (copy.kind === 'sequence') copy.ownedBy = null
    if (copy.kind === 'table')
      copy.parents = copy.parents.map((p) => {
        const parent = ctx.desired.get(p.key)
        return keys.has(p.key) || parent?.kind !== 'table' ? p : { ...p, columns: parent.columns }
      })
    return copy
  })
  const { sql, warnings } = scriptWithReport(miniSnapshot(ctx.options.versionNum, prepared), {
    owner: ctx.options.owner ?? true,
    comments: ctx.options.comments ?? true,
    privileges: false,
  })
  ctx.warnings.push(...warnings)
  // a key cannot be built concurrently on a partitioned table, and a partition's is attached to its parent's
  const partitioned = new Set<string>()
  for (const o of ctx.desired.values())
    if (o.kind === 'table' && (o.relkind === 'p' || o.isPartition)) partitioned.add(qn(o.schema, o.name))
  let title = 'new objects'
  for (const item of splitScript(sql)) {
    if (item.kind !== 'sql') continue
    const m = /^((?:\s*--[^\n]*\n)*)\s*([\s\S]*)$/.exec(item.text) as RegExpExecArray
    const comment = (m[1] ?? '').trim()
    const body = (m[2] ?? '').trim()
    if (comment !== '') title = comment.split('\n')[0]?.replace(/^--\s*/, '') ?? title
    if (body === '' || /^SET /.test(body)) continue
    const about = subject(body, objects) ?? title
    for (const s of classify(body, ctx, partitioned)) ctx.add(phase, about, s.sql, s.safety, s.note)
  }
}

// ---- the plan --------------------------------------------------------------------------------------

function alterOne(ctx: PlanContext, cur: DbObject, want: DbObject): void {
  if (cur.kind !== want.kind) {
    ctx.recreate.set(cur.key, `${describeObject(cur)} becomes ${describeObject(want)}`)
    return
  }
  switch (want.kind) {
    case 'table':
      alterTable(ctx, cur as TableObject, want)
      return
    case 'index':
      alterIndex(ctx, cur as typeof want, want)
      return
    case 'constraint':
      alterConstraint(ctx, cur as typeof want, want)
      return
    case 'view':
    case 'materializedView':
      alterView(ctx, cur as typeof want, want)
      return
    case 'sequence':
      alterSequence(ctx, cur as typeof want, want)
      return
    case 'function':
      alterFunction(ctx, cur as typeof want, want)
      return
    case 'trigger':
      alterTrigger(ctx, cur as typeof want, want)
      return
    case 'rule':
      alterRule(ctx, cur as typeof want, want)
      return
    case 'policy':
      alterPolicy(ctx, cur as typeof want, want)
      return
    case 'eventTrigger':
      alterEventTrigger(ctx, cur as typeof want, want)
      return
    case 'statistics':
      alterStatistics(ctx, cur as typeof want, want)
      return
    case 'type':
      alterType(ctx, cur as typeof want, want)
      return
    case 'defaultPrivileges':
      defaultPrivileges(ctx, cur as typeof want, want)
      return
    case 'schema':
      return
    case 'foreignDataWrapper':
      alterWrapper(ctx, cur as typeof want, want)
      return
    case 'server':
      alterServer(ctx, cur as typeof want, want)
      return
    case 'userMapping':
      alterUserMapping(ctx, cur as typeof want, want)
      return
    default:
      alterOther(ctx, cur, want)
      return
  }
}

/** The table (or view) an index, constraint, trigger, rule or policy is on. */
function tableOf(objects: Iterable<DbObject>, o: DbObject): DbObject | undefined {
  if (!onTable(o)) return undefined
  for (const t of objects)
    if (
      (t.kind === 'table' || t.kind === 'view' || t.kind === 'materializedView') &&
      t.schema === o.tableSchema &&
      t.name === o.tableName
    )
      return t
  return undefined
}

const DATA_KINDS = new Set(['table', 'materializedView', 'sequence', 'schema', 'type', 'extension'])

export function plan(current: DbObject[], desired: DbObject[], options: PlanOptions): Plan {
  const ctx = new PlanContext(options)
  for (const o of desired) ctx.desired.set(o.key, o)
  const cur = structuredClone(current)
  applyRenames(ctx, cur)
  for (const o of cur) ctx.current.set(o.key, o)
  const allowRecreate = options.recreate !== false

  // ---- what exists on both sides ----
  for (const want of creationOrder(desired)) {
    const c = ctx.current.get(want.key)
    if (c) alterOne(ctx, c, want)
  }

  // ---- what stands in the way of a drop goes first and comes back afterwards ----
  const removed = cur.filter((o) => !ctx.desired.has(o.key) && !ctx.consumed.has(o.key))
  for (const o of removed) {
    if (onTable(o)) continue
    for (const d of ctx.dependents(o.key))
      if (ctx.desired.has(d.key) && d.kind !== 'table' && !ctx.recreate.has(d.key))
        ctx.recreate.set(d.key, `${describeObject(o)}, which it needs, is dropped`)
  }

  // ---- what is recreated takes what depends on it along ----
  for (const [root, reason] of [...ctx.recreate]) {
    const rootObject = ctx.current.get(root) as DbObject
    const closure = new Map<string, DbObject>()
    let blocked: DbObject | null = null
    const stack = [root]
    while (stack.length > 0 && !blocked) {
      const key = stack.pop() as string
      for (const d of ctx.dependents(key)) {
        if (closure.has(d.key) || d.key === root) continue
        if (d.kind === 'table') {
          // a table only needs a constraint or an index of another table through its own foreign keys
          if (rootObject.kind === 'constraint' || rootObject.kind === 'index') continue
          blocked = d
          break
        }
        closure.set(d.key, d)
        stack.push(d.key)
      }
    }
    if (blocked || !allowRecreate) {
      ctx.recreate.delete(root)
      ctx.refused.push(
        `${describeObject(rootObject)}: ${reason}${blocked ? `, and ${describeObject(blocked)} depends on it: dropping it would take the table's data along` : '; dropping and creating again was not allowed'}.`,
      )
      continue
    }
    for (const d of closure.values())
      if (!ctx.recreate.has(d.key) && ctx.desired.has(d.key))
        ctx.recreate.set(d.key, `${describeObject(rootObject)}, which it depends on, is created again`)
  }

  // ---- drops ----
  const dropping = [...removed, ...[...ctx.recreate.keys()].map((k) => ctx.current.get(k) as DbObject)]
  const gone = new Set(removed.map((o) => o.key))
  for (const o of creationOrder(dropping).reverse()) {
    const again = ctx.recreate.has(o.key)
    if (o.kind === 'defaultPrivileges') {
      if (!again) defaultPrivileges(ctx, o, null)
      continue
    }
    if (!again) {
      const table = tableOf(cur, o)
      if (table && gone.has(table.key)) continue
      if ((o.kind === 'index' || o.kind === 'constraint') && o.parentIndex) continue
      if (o.kind === 'trigger' && o.parentKey) continue
      if (o.kind === 'sequence' && o.ownedBy) {
        const t = ctx.desired.get(o.ownedBy.tableKey)
        if (t?.kind !== 'table' || !t.columns.some((c) => c.name === o.ownedBy?.column)) continue
      }
      if (o.kind === 'table' && o.isPartition && o.parents.some((p) => gone.has(p.key))) continue
    }
    const concurrently = (options.concurrently ?? false) && o.kind === 'index'
    const sql = dropStatement(o, { concurrently })
    if (sql === null) {
      ctx.warnings.push(`${describeObject(o)}: no statement drops it on its own.`)
      continue
    }
    const data = DATA_KINDS.has(o.kind)
    const safety: Safety[] = again
      ? o.kind === 'materializedView'
        ? ['long-lock']
        : ['metadata']
      : ['destructive']
    if (concurrently) safety.push('non-transactional')
    const note = again
      ? `Dropped to be created again below: ${ctx.recreate.get(o.key)}. Privileges granted on it are not kept.`
      : o.kind === 'table'
        ? 'The table is gone with its rows, indexes, constraints, triggers and policies.'
        : data
          ? `The ${o.kind === 'materializedView' ? 'materialized view and its stored result are' : `${o.kind} is`} gone for good.`
          : `It is removed; the data it was about stays. ${BRIEF}${o.kind === 'index' ? ' on the table' : ''}.`
    // a routine that makes room for one of the same name and arguments (an argument renamed) goes first
    const replaced =
      o.kind === 'function' &&
      desired.some(
        (d) =>
          d.kind === 'function' &&
          !ctx.current.has(d.key) &&
          d.schema === o.schema &&
          d.name === o.name &&
          d.identityArguments.split(',').length === o.identityArguments.split(',').length,
      )
    const late = !again && !replaced && (o.kind === 'table' || isEarly(o))
    ctx.add(late ? Phase.dropLast : Phase.drop, o, sql, safety, note, null)
  }

  // ---- creates ----
  const creating: DbObject[] = []
  for (const want of desired) {
    const isNew = !ctx.current.has(want.key)
    if (!isNew && !ctx.recreate.has(want.key)) continue
    if (want.kind === 'defaultPrivileges') {
      if (isNew) defaultPrivileges(ctx, null, want)
      continue
    }
    // what PostgreSQL makes itself when a partition is created under a parent that has it
    const table = tableOf(desired, want)
    const tableCur = table ? ctx.current.get(table.key) : undefined
    const freshPartition =
      table?.kind === 'table' &&
      table.isPartition &&
      (tableCur?.kind !== 'table' ||
        !tableCur.isPartition ||
        tableCur.parents[0]?.key !== table.parents[0]?.key)
    if (isNew && freshPartition) {
      if ((want.kind === 'index' || want.kind === 'constraint') && want.parentIndex) {
        const p = want.parentIndex
        const parent = desired.find(
          (d) =>
            (d.kind === 'index' && d.schema === p.schema && d.name === p.name) ||
            (d.kind === 'constraint' && d.schema === p.schema && d.indexName === p.name),
        )
        if (parent && ctx.current.has(parent.key) && !ctx.recreate.has(parent.key)) continue
      }
      if (
        want.kind === 'trigger' &&
        want.parentKey &&
        ctx.current.has(want.parentKey) &&
        !ctx.recreate.has(want.parentKey)
      )
        continue
    }
    creating.push(want)
    if (want.kind === 'sequence') sequenceOwner(ctx, null, want as SequenceObject)
  }
  scripted(ctx, creating.filter(isEarly), Phase.createEarly)
  scripted(
    ctx,
    creating.filter((o) => !isEarly(o)),
    Phase.createLate,
  )

  // ---- comments and owners of what stays ----
  for (const want of desired) {
    const c = ctx.current.get(want.key)
    if (!c || ctx.recreate.has(want.key)) continue
    if (options.comments !== false) comments(ctx, c, want)
    if (options.owner !== false) owner(ctx, c, want)
  }

  // ---- the order ----
  const kept = ctx.entries.filter(
    (e) => e.phase === Phase.rename || e.owner === null || !ctx.recreate.has(e.owner),
  )
  if (
    kept.some(
      (e) =>
        (e.phase === Phase.createEarly || e.phase === Phase.createLate) &&
        /^CREATE (OR REPLACE )?(FUNCTION|PROCEDURE) /.test(e.sql),
    )
  )
    kept.push({
      phase: Phase.createEarly - 1,
      sql: 'SET LOCAL check_function_bodies = false',
      safety: ['metadata'],
      note: 'Function bodies are checked when they are called, not when they are created: a body may name what a later statement of the plan creates. Lasts until the end of the transaction.',
      object: 'session',
      owner: null,
    })
  const ordered = kept.map((e, i) => [e, i] as const).sort((a, b) => a[0].phase - b[0].phase || a[1] - b[1])
  const statements: PlannedStatement[] = []
  const seen = new Set<string>()
  for (const [e] of ordered) {
    if (seen.has(e.sql) && e.phase === Phase.post) continue
    seen.add(e.sql)
    statements.push({ sql: e.sql, safety: e.safety, note: e.note, object: e.object })
  }
  return { statements, warnings: [...new Set(ctx.warnings)], refused: ctx.refused }
}

export type { Entry }
