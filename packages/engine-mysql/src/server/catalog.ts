import {
  type CheckDescription,
  type ChildrenRequest,
  type CompletionSchema,
  type ContainerDescription,
  type FieldDescription,
  type ObjectRef,
  type RelationDescription,
  type TreeNode,
  type TriggerDescription,
  ref,
  refChild,
} from '@bettermyadmin/engine-api'
import type { Catalog } from '@bettermyadmin/engine-api/server'
import { MysqlEngineError } from '../language/engine-error.ts'
import { hostOf } from './connection/connection.ts'
import { mysqlErrorOf } from './connection/session.ts'
import {
  CONTAINER_KINDS,
  type My,
  type TableFacts,
  databaseOf,
  ident,
  loadColumns,
  loadIndexes,
  loadTable,
  my,
  tableAddress,
} from './table.ts'
import { since } from './version.ts'

/**
 * The catalogue of the MySQL-family engine (docs/architecture/18-multi-engine.md#catalogue), read
 * from `information_schema`.
 *
 *   server ─ database ─ table ─ column, index, trigger, partition
 *                     ├ view ─ column
 *                     ├ sequence            (MariaDB)
 *                     ├ function, procedure
 *                     └ event
 *
 * A node's `features` say what its kind of object can do; the user's privileges are not read for
 * them (MySQL has no function that answers "may I", and the grants of an account can be large), so
 * the server refuses what the account may not do.
 */

type Row = Record<string, string | null>

const SYSTEM_DATABASES: ReadonlySet<string> = new Set([
  'information_schema',
  'performance_schema',
  'mysql',
  'sys',
])

const ICONS: Readonly<Record<string, string>> = {
  database: 'database',
  table: 'table',
  view: 'view',
  sequence: 'sequence',
  function: 'function',
  procedure: 'procedure',
  event: 'event',
  column: 'column',
  index: 'index',
  trigger: 'trigger',
  partition: 'partition',
}

const bad = (message: string) => new MysqlEngineError('other', message)

/** `%`, `_` and the escape character, for a pattern that matches the text literally. */
const likeEscape = (text: string): string => text.replace(/[|%_]/g, (c) => `|${c}`)
const nameFilter = (m: My, column: string, text: string | undefined): string =>
  text === undefined || text === ''
    ? ''
    : ` AND ${column} LIKE ${m.quote(`%${likeEscape(text)}%`)} ESCAPE '|'`

const byName = (a: { label: string }, b: { label: string }) =>
  a.label < b.label ? -1 : a.label > b.label ? 1 : 0

function paged(nodes: TreeNode[], req: ChildrenRequest): TreeNode[] {
  const total = nodes.length
  if (!Number.isInteger(req.pos) || req.pos < 0 || !Number.isInteger(req.limit) || req.limit < 0) {
    throw bad('The position and limit of a list must be whole numbers')
  }
  return nodes.slice(req.pos, req.pos + req.limit).map((n) => ({ ...n, page: { pos: req.pos, total } }))
}

const want = (req: Pick<ChildrenRequest, 'kinds'>, kind: string) =>
  req.kinds === undefined || req.kinds.includes(kind)

const node = (
  r: ObjectRef,
  kind: string,
  label: string,
  hasChildren: boolean,
  features: readonly string[],
  badges: readonly string[] = [],
): TreeNode => ({
  ref: r,
  kind,
  label,
  icon: ICONS[kind] ?? 'object',
  hasChildren,
  features,
  ...(badges.length > 0 ? { badges: badges.map((text) => ({ text })) } : {}),
})

const TABLE_FEATURES = ['browse', 'insert', 'update', 'delete', 'alter', 'rename', 'drop', 'comment']
const DATABASE_FEATURES = [
  'create-child:table',
  'create-child:view',
  'create-child:function',
  'create-child:procedure',
  'create-child:event',
  'alter',
  'drop',
]

async function databases(m: My, req: ChildrenRequest): Promise<TreeNode[]> {
  if (!want(req, 'database')) return []
  const rows = await m.conn.rows(
    `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA
      WHERE TRUE${nameFilter(m, 'SCHEMA_NAME', req.search)}`,
    'engine.databases',
  )
  const nodes = rows.map((r) => {
    const name = r.name ?? ''
    const system = SYSTEM_DATABASES.has(name.toLowerCase())
    return node(ref(m.server, ['database', name]), 'database', name, true, system ? [] : DATABASE_FEATURES)
  })
  return paged(nodes.sort(byName), req)
}

/** The kind of a row of information_schema.TABLES, and what marks it. */
function tableKind(tableType: string): { kind: string; badges: string[] } {
  switch (tableType) {
    case 'VIEW':
      return { kind: 'view', badges: [] }
    case 'SYSTEM VIEW':
      return { kind: 'view', badges: ['system'] }
    case 'SEQUENCE':
      return { kind: 'sequence', badges: [] }
    case 'SYSTEM VERSIONED':
      return { kind: 'table', badges: ['system-versioned'] }
    default:
      return { kind: 'table', badges: [] }
  }
}

function tableNode(m: My, db: string, name: string, tableType: string): TreeNode {
  const { kind, badges } = tableKind(tableType)
  const r = ref(m.server, ['database', db], [kind, name])
  const system = SYSTEM_DATABASES.has(db.toLowerCase())
  if (kind === 'sequence') return node(r, kind, name, false, system ? [] : ['alter', 'drop'], badges)
  if (kind === 'view')
    return node(r, kind, name, true, system ? ['browse'] : ['browse', 'alter', 'drop'], badges)
  return node(r, kind, name, true, system ? ['browse'] : TABLE_FEATURES, badges)
}

async function databaseChildren(m: My, db: string, req: ChildrenRequest): Promise<TreeNode[]> {
  const parent = ref(m.server, ['database', db])
  const inDb = (column: string) => `${column} = ${m.quote(db)}`
  const exactDb = (rows: Row[]) => rows.filter((r) => r.db === db)
  const nodes: TreeNode[] = []
  if (want(req, 'table') || want(req, 'view') || want(req, 'sequence')) {
    const rows = exactDb(
      await m.conn.rows(
        `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS table_type
           FROM information_schema.TABLES
          WHERE ${inDb('TABLE_SCHEMA')}${nameFilter(m, 'TABLE_NAME', req.search)}`,
        'engine.tables',
      ),
    )
    const all = rows.map((r) => tableNode(m, db, r.name ?? '', r.table_type ?? '')).sort(byName)
    for (const kind of ['table', 'view', 'sequence']) {
      if (want(req, kind)) nodes.push(...all.filter((n) => n.kind === kind))
    }
  }
  if (want(req, 'function') || want(req, 'procedure')) {
    const rows = exactDb(
      await m.conn.rows(
        `SELECT ROUTINE_SCHEMA AS db, ROUTINE_NAME AS name, ROUTINE_TYPE AS routine_type
           FROM information_schema.ROUTINES
          WHERE ${inDb('ROUTINE_SCHEMA')}${nameFilter(m, 'ROUTINE_NAME', req.search)}`,
        'engine.routines',
      ),
    )
    const all = rows
      .map((r) => {
        const kind = r.routine_type === 'PROCEDURE' ? 'procedure' : 'function'
        return node(refChild(parent, kind, r.name ?? ''), kind, r.name ?? '', false, [
          'execute',
          'alter',
          'drop',
        ])
      })
      .sort(byName)
    for (const kind of ['function', 'procedure']) {
      if (want(req, kind)) nodes.push(...all.filter((n) => n.kind === kind))
    }
  }
  if (want(req, 'event')) {
    const rows = exactDb(
      await m.conn.rows(
        `SELECT EVENT_SCHEMA AS db, EVENT_NAME AS name, STATUS AS status
           FROM information_schema.EVENTS
          WHERE ${inDb('EVENT_SCHEMA')}${nameFilter(m, 'EVENT_NAME', req.search)}`,
        'engine.events',
      ),
    )
    nodes.push(
      ...rows
        .map((r) =>
          node(
            refChild(parent, 'event', r.name ?? ''),
            'event',
            r.name ?? '',
            false,
            ['alter', 'drop'],
            r.status !== null && r.status !== 'ENABLED' ? ['disabled'] : [],
          ),
        )
        .sort(byName),
    )
  }
  return paged(nodes, req)
}

async function tableChildren(m: My, parent: ObjectRef, req: ChildrenRequest): Promise<TreeNode[]> {
  const a = tableAddress(m, parent)
  const facts = await loadTable(m, a)
  const container = ref(m.server, ['database', a.db], [facts.isView ? 'view' : 'table', a.name])
  const matches = (name: string) =>
    req.search === undefined || req.search === '' || name.toLowerCase().includes(req.search.toLowerCase())
  const nodes: TreeNode[] = []
  if (want(req, 'column')) {
    for (const c of await loadColumns(m, a)) {
      if (matches(c.name))
        nodes.push(node(refChild(container, 'column', c.name), 'column', c.name, false, [], [c.nativeType]))
    }
  }
  if (!facts.isView && want(req, 'index')) {
    for (const i of await loadIndexes(m, a)) {
      if (!matches(i.name)) continue
      const badge = i.primary ? 'primary' : i.unique ? 'unique' : null
      nodes.push(node(refChild(container, 'index', i.name), 'index', i.name, false, [], badge ? [badge] : []))
    }
  }
  if (!facts.isView && want(req, 'trigger')) {
    const rows = (
      await m.conn.rows(
        `SELECT EVENT_OBJECT_TABLE AS t, TRIGGER_NAME AS name, ACTION_TIMING AS timing,
                EVENT_MANIPULATION AS event
           FROM information_schema.TRIGGERS
          WHERE EVENT_OBJECT_SCHEMA = ${m.quote(a.db)} AND EVENT_OBJECT_TABLE = ${m.quote(a.name)}
          ORDER BY TRIGGER_NAME`,
        'engine.triggers',
      )
    ).filter((r) => r.t === a.name)
    for (const r of rows) {
      if (!matches(r.name ?? '')) continue
      nodes.push(
        node(
          refChild(container, 'trigger', r.name ?? ''),
          'trigger',
          r.name ?? '',
          false,
          ['alter', 'drop'],
          [`${(r.timing ?? '').toLowerCase()} ${(r.event ?? '').toLowerCase()}`.trim()],
        ),
      )
    }
  }
  if (!facts.isView && want(req, 'partition')) {
    for (const p of await partitions(m, a)) {
      if (matches(p.name))
        nodes.push(node(refChild(container, 'partition', p.name), 'partition', p.name, false, []))
    }
  }
  return paged(nodes, req)
}

interface Partition {
  name: string
  method: string | null
  expression: string | null
  description: string | null
  rows: string | null
  subpartition: string | null
}

async function partitions(m: My, a: { db: string; name: string }): Promise<Partition[]> {
  const rows = (
    await m.conn.rows(
      `SELECT TABLE_NAME AS t, PARTITION_NAME AS name, SUBPARTITION_NAME AS sub,
              PARTITION_METHOD AS method, PARTITION_EXPRESSION AS expression,
              PARTITION_DESCRIPTION AS description, TABLE_ROWS AS table_rows
         FROM information_schema.PARTITIONS
        WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}
          AND PARTITION_NAME IS NOT NULL
        ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION`,
      'engine.partitions',
    )
  ).filter((r) => r.t === a.name)
  const seen = new Set<string>()
  const out: Partition[] = []
  for (const r of rows) {
    const name = r.name ?? ''
    if (seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      method: r.method ?? null,
      expression: r.expression ?? null,
      description: r.description ?? null,
      rows: r.table_rows ?? null,
      subpartition: r.sub ?? null,
    })
  }
  return out
}

async function children(m: My, parent: ObjectRef | null, req: ChildrenRequest): Promise<TreeNode[]> {
  if (parent === null || parent.path.length === 0) return databases(m, req)
  const db = databaseOf(m, parent)
  if (parent.path.length === 1) return databaseChildren(m, db, req)
  const second = parent.path[1]
  if (parent.path.length === 2 && second !== undefined && CONTAINER_KINDS.has(second.kind)) {
    return tableChildren(m, parent, req)
  }
  return []
}

// ── Describing a table or view ─────────────────────────────────────────────────────────────────

/** The facts of a table the engine's own pages read; the neutral part is in the description itself. */
export interface MysqlTableNative {
  tableType: string
  engine: string | null
  collation: string | null
  rowFormat: string | null
  createOptions: string | null
  autoIncrement: string | null
  dataLength: string | null
  indexLength: string | null
  /** Whether rows can be changed through it; always true for a base table. */
  updatable: boolean
  systemVersioned: boolean
  partitioning: {
    method: string | null
    expression: string | null
    count: number
    names: string[]
  } | null
  [key: string]: unknown
}

export type MysqlContainerDescription = ContainerDescription & { native: MysqlTableNative }

const hasCheckConstraints = since({ mysql: 80016, mariadb: 100201 })
/** Storage engines whose stored row count is the count. */
const EXACT_ROW_COUNT: ReadonlySet<string> = new Set(['myisam', 'memory', 'aria', 'archive', 'csv'])

async function relations(m: My, facts: TableFacts, direction: 'from' | 'to'): Promise<RelationDescription[]> {
  const own = direction === 'from'
  const where = own
    ? `k.TABLE_SCHEMA = ${m.quote(facts.db)} AND k.TABLE_NAME = ${m.quote(facts.name)}
       AND k.REFERENCED_TABLE_NAME IS NOT NULL`
    : `k.REFERENCED_TABLE_SCHEMA = ${m.quote(facts.db)} AND k.REFERENCED_TABLE_NAME = ${m.quote(facts.name)}`
  const rows = (
    await m.conn.rows(
      `SELECT k.CONSTRAINT_NAME AS name, k.TABLE_SCHEMA AS db, k.TABLE_NAME AS t, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_SCHEMA AS ref_db, k.REFERENCED_TABLE_NAME AS ref_t,
              k.REFERENCED_COLUMN_NAME AS ref_col, r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
         FROM information_schema.KEY_COLUMN_USAGE k
         LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          AND r.TABLE_NAME = k.TABLE_NAME
        WHERE ${where}
        ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      own ? 'engine.relations' : 'engine.referenced-by',
    )
  ).filter((r) =>
    own ? r.db === facts.db && r.t === facts.name : r.ref_db === facts.db && r.ref_t === facts.name,
  )
  const out = new Map<string, RelationDescription>()
  for (const r of rows) {
    const key = JSON.stringify([r.db, r.t, r.name])
    let rel = out.get(key)
    if (rel === undefined) {
      rel = {
        name: r.name ?? null,
        fields: [],
        target: ref(m.server, ['database', r.ref_db ?? ''], ['table', r.ref_t ?? '']),
        targetFields: [],
        onUpdate: r.on_update ?? null,
        onDelete: r.on_delete ?? null,
        // a foreign key of MySQL is checked with each statement, never later
        deferrable: null,
        ...(own ? {} : { source: ref(m.server, ['database', r.db ?? ''], ['table', r.t ?? '']) }),
      }
      out.set(key, rel)
    }
    rel.fields.push([r.col ?? ''])
    rel.targetFields.push([r.ref_col ?? ''])
  }
  return [...out.values()]
}

async function checks(m: My, facts: TableFacts): Promise<CheckDescription[]> {
  if (facts.isView || !hasCheckConstraints(m.identity)) return []
  // MariaDB lists the constraints of every table of the schema under one name space per table
  const sameTable = m.isMariaDb ? ' AND c.TABLE_NAME = t.TABLE_NAME' : ''
  const rows = (
    await m.conn.rows(
      `SELECT t.TABLE_NAME AS t, c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause
         FROM information_schema.TABLE_CONSTRAINTS t
         JOIN information_schema.CHECK_CONSTRAINTS c
           ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME${sameTable}
        WHERE t.TABLE_SCHEMA = ${m.quote(facts.db)} AND t.TABLE_NAME = ${m.quote(facts.name)}
          AND t.CONSTRAINT_TYPE = 'CHECK'
        ORDER BY c.CONSTRAINT_NAME`,
      'engine.checks',
    )
  ).filter((r) => r.t === facts.name)
  return rows.map((r) => ({ name: r.name ?? null, expression: r.clause ?? '' }))
}

/**
 * The triggers of a table, each with the statement that creates it as the server writes it
 * (`SHOW CREATE TRIGGER`). The server lists them to an account with the TRIGGER privilege on the
 * table; MariaDB names them to others too and keeps the statement back, so `definition` is null
 * there, and on MySQL an empty list may mean that there are none the account may see.
 */
async function triggers(m: My, a: { db: string; name: string }): Promise<TriggerDescription[]> {
  const rows = (
    await m.conn.rows(
      `SELECT EVENT_OBJECT_TABLE AS t, TRIGGER_NAME AS name, ACTION_TIMING AS timing,
              EVENT_MANIPULATION AS event, ACTION_ORIENTATION AS orientation
         FROM information_schema.TRIGGERS
        WHERE EVENT_OBJECT_SCHEMA = ${m.quote(a.db)} AND EVENT_OBJECT_TABLE = ${m.quote(a.name)}
        ORDER BY EVENT_MANIPULATION, ACTION_TIMING, ACTION_ORDER, TRIGGER_NAME`,
      'engine.triggers',
    )
  ).filter((r) => r.t === a.name)
  const out: TriggerDescription[] = []
  for (const r of rows) {
    const name = r.name ?? ''
    const statement = await m.conn
      .query(`SHOW CREATE TRIGGER ${ident(a.db)}.${ident(name)}`, 'engine.triggers', false)
      .then((res) => res.resultSets[0]?.rows[0]?.[2])
      .catch((e: unknown) => {
        // MariaDB lists a trigger to an account that may not read its statement
        if (hostOf(m.conn).isMysqlError(e) && mysqlErrorOf(e)?.kind === 'permission') return null
        throw e
      })
    out.push({
      name,
      timing: r.timing?.toLowerCase() ?? null,
      events: r.event === null || r.event === undefined ? [] : [r.event.toLowerCase()],
      forEachRow: (r.orientation ?? 'ROW').toUpperCase() === 'ROW',
      // the server has no switch that leaves a trigger in place and stops it
      enabled: true,
      routine: null,
      definition: statement === null || statement === undefined ? null : statement.toString('utf8'),
      comment: null,
    })
  }
  return out
}

/** Fields, keys, indexes, relations, checks and triggers of a table or view. */
export async function describeMysqlTable(m: My, r: ObjectRef): Promise<MysqlContainerDescription> {
  const a = tableAddress(m, r)
  const facts = await loadTable(m, a)
  const kind = tableKind(facts.tableType).kind
  if (kind === 'sequence') throw bad('A sequence holds no records')
  const container = ref(m.server, ['database', a.db], [kind, a.name])
  const columns = await loadColumns(m, a)
  const indexes = facts.isView ? [] : await loadIndexes(m, a)
  const checkList = await checks(m, facts)
  // MariaDB's JSON is LONGTEXT with a check of the column's own name
  const jsonChecked = new Set(
    m.isMariaDb
      ? checkList
          .filter((c) => /^json_valid\(`.*`\)$/i.test(c.expression.trim()))
          .map((c) => c.name)
          .filter((n): n is string => n !== null)
      : [],
  )
  const fields = columns.map(
    (c): FieldDescription => ({
      path: [c.name],
      nativeType: c.nativeType,
      rep: c.type.rep,
      nullable: c.nullable,
      default: c.default,
      generated: c.generated !== '',
      comment: c.comment === '' ? null : c.comment,
      native: {
        collation: c.collation,
        extra: c.extra,
        autoIncrement: c.autoIncrement,
        generatedKind: c.generated === '' ? null : c.generated,
        generation: c.generation,
        unsigned: c.type.unsigned,
        zerofill: c.type.zerofill,
        ...(jsonChecked.has(c.name) ? { json: true } : {}),
      },
    }),
  )
  let updatable = !facts.isView
  if (facts.isView) {
    const v = (
      await m.conn.rows(
        `SELECT TABLE_NAME AS t, IS_UPDATABLE AS updatable FROM information_schema.VIEWS
          WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}`,
        'engine.view',
      )
    ).find((x) => x.t === a.name)
    updatable = v?.updatable === 'YES'
  }
  const parts = facts.isView ? [] : await partitions(m, a)
  const system = SYSTEM_DATABASES.has(a.db.toLowerCase())
  const features = facts.isView
    ? ['browse', ...(updatable ? ['insert', 'update', 'delete'] : []), ...(system ? [] : ['alter', 'drop'])]
    : system
      ? ['browse']
      : TABLE_FEATURES
  const rows = facts.rows !== null && /^\d+$/.test(facts.rows) ? Number(facts.rows) : null
  return {
    ref: container,
    kind,
    provenance: 'declared',
    comment: facts.comment === '' ? null : facts.comment,
    fields,
    keys: indexes
      .filter((i) => i.unique && i.parts.every((p) => p.column !== null))
      .map((i) => ({
        name: i.primary ? null : i.name,
        primary: i.primary,
        fields: i.parts.map((p) => [p.column as string]),
      })),
    indexes: indexes.map((i) => ({
      name: i.name,
      unique: i.unique,
      method: i.method === '' ? null : i.method,
      fields: i.parts.map((p) => (p.column === null ? null : [p.column])),
      native: {
        primary: i.primary,
        comment: i.comment,
        visible: i.visible,
        subParts: i.parts.map((p) => p.subPart),
        expressions: i.parts.map((p) => p.expression),
      },
    })),
    relations: facts.isView ? [] : await relations(m, facts, 'from'),
    referencedBy: facts.isView ? [] : await relations(m, facts, 'to'),
    // a column's own JSON check is the column's type, not a condition of the table
    checks: checkList.filter((c) => c.name === null || !jsonChecked.has(c.name)),
    rowEstimate:
      facts.isView || rows === null
        ? null
        : {
            value: rows,
            quality: EXACT_ROW_COUNT.has((facts.engine ?? '').toLowerCase()) ? 'exact' : 'estimated',
          },
    features,
    // a view has none: the server refuses a trigger on one
    triggers: facts.isView ? [] : await triggers(m, a),
    native: {
      tableType: facts.tableType,
      engine: facts.engine,
      collation: facts.collation,
      rowFormat: facts.rowFormat,
      createOptions: facts.createOptions,
      autoIncrement: facts.autoIncrement,
      dataLength: facts.dataLength,
      indexLength: facts.indexLength,
      updatable,
      systemVersioned: facts.tableType === 'SYSTEM VERSIONED',
      partitioning:
        parts.length === 0
          ? null
          : {
              method: parts[0]?.method ?? null,
              expression: parts[0]?.expression ?? null,
              count: parts.length,
              names: parts.map((p) => p.name),
            },
    },
  }
}

// ── Existence, search, completion ──────────────────────────────────────────────────────────────

async function has(m: My, sql: string, label: string, column: string, name: string): Promise<boolean> {
  return (await m.conn.rows(sql, label)).some((r) => r[column] === name)
}

async function exists(m: My, r: ObjectRef): Promise<boolean> {
  if (r.server !== m.server) return false
  if (r.path.length === 0) return true
  const [first, second, third] = r.path
  if (first === undefined || first.kind !== 'database') return false
  const db = first.name
  if (second === undefined) {
    return has(
      m,
      `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${m.quote(db)}`,
      'engine.exists',
      'name',
      db,
    )
  }
  const inDb = (schema: string, name: string) =>
    `${schema} = ${m.quote(db)} AND ${name} = ${m.quote(second.name)}`
  if (third === undefined) {
    switch (second.kind) {
      case 'table':
      case 'view':
      case 'sequence': {
        const rows = await m.conn.rows(
          `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS table_type
             FROM information_schema.TABLES WHERE ${inDb('TABLE_SCHEMA', 'TABLE_NAME')}`,
          'engine.exists',
        )
        return rows.some(
          (x) => x.db === db && x.name === second.name && tableKind(x.table_type ?? '').kind === second.kind,
        )
      }
      case 'function':
      case 'procedure':
        return (
          await m.conn.rows(
            `SELECT ROUTINE_SCHEMA AS db, ROUTINE_NAME AS name FROM information_schema.ROUTINES
              WHERE ${inDb('ROUTINE_SCHEMA', 'ROUTINE_NAME')}
                AND ROUTINE_TYPE = ${m.quote(second.kind.toUpperCase())}`,
            'engine.exists',
          )
        ).some((x) => x.db === db && x.name === second.name)
      case 'event':
        return (
          await m.conn.rows(
            `SELECT EVENT_SCHEMA AS db, EVENT_NAME AS name FROM information_schema.EVENTS
              WHERE ${inDb('EVENT_SCHEMA', 'EVENT_NAME')}`,
            'engine.exists',
          )
        ).some((x) => x.db === db && x.name === second.name)
      default:
        return false
    }
  }
  if (r.path.length !== 3 || !CONTAINER_KINDS.has(second.kind)) return false
  const a = { db, name: second.name }
  switch (third.kind) {
    case 'column':
      return (await loadColumns(m, a)).some((c) => c.name === third.name)
    case 'index':
      return (await loadIndexes(m, a)).some((i) => i.name === third.name)
    case 'partition':
      return (await partitions(m, a)).some((p) => p.name === third.name)
    case 'trigger':
      return (
        await m.conn.rows(
          `SELECT EVENT_OBJECT_TABLE AS t, TRIGGER_NAME AS name FROM information_schema.TRIGGERS
            WHERE EVENT_OBJECT_SCHEMA = ${m.quote(db)} AND EVENT_OBJECT_TABLE = ${m.quote(second.name)}`,
          'engine.exists',
        )
      ).some((x) => x.t === second.name && x.name === third.name)
    default:
      return false
  }
}

/** The table or view of a name in a database; a sequence is not a record container. */
async function resolveContainer(m: My, namespace: ObjectRef, name: string): Promise<ObjectRef | null> {
  const db = databaseOf(m, namespace)
  if (namespace.path.length !== 1) return null
  const rows = await m.conn.rows(
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS table_type
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ${m.quote(db)} AND TABLE_NAME = ${m.quote(name)}`,
    'engine.resolve',
  )
  const row = rows.find((x) => x.db === db && x.name === name)
  if (row === undefined) return null
  const { kind } = tableKind(row.table_type ?? '')
  return CONTAINER_KINDS.has(kind) ? ref(m.server, ['database', db], [kind, name]) : null
}

/** Objects whose name contains the text: databases from the server, everything below from a database. */
async function search(
  m: My,
  scope: ObjectRef,
  req: { text: string; kinds?: string[]; limit: number },
): Promise<TreeNode[]> {
  if (req.text === '' || req.limit <= 0) return []
  const limit = Math.floor(req.limit)
  const list: ChildrenRequest = {
    search: req.text,
    pos: 0,
    limit,
    ...(req.kinds !== undefined ? { kinds: req.kinds } : {}),
  }
  const strip = (nodes: TreeNode[]) => nodes.map(({ page: _page, ...n }) => n)
  if (scope.path.length === 0) {
    const nodes = strip(await databases(m, list))
    if (nodes.length >= limit || !(want(list, 'table') || want(list, 'view'))) return nodes
    // tables and views of every database, by name
    const rows = await m.conn.rows(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS table_type
         FROM information_schema.TABLES
        WHERE TRUE${nameFilter(m, 'TABLE_NAME', req.text)}
        ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${limit}`,
      'engine.search',
    )
    for (const r of rows) {
      const n = tableNode(m, r.db ?? '', r.name ?? '', r.table_type ?? '')
      if (want(list, n.kind)) nodes.push(n)
    }
    return nodes.slice(0, limit)
  }
  const db = databaseOf(m, scope)
  const nodes = strip(await databaseChildren(m, db, list))
  if (nodes.length < limit && want(list, 'column')) {
    const rows = (
      await m.conn.rows(
        `SELECT c.TABLE_SCHEMA AS db, c.TABLE_NAME AS t, c.COLUMN_NAME AS name, c.COLUMN_TYPE AS type,
                t.TABLE_TYPE AS table_type
           FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES t
             ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = ${m.quote(db)}${nameFilter(m, 'c.COLUMN_NAME', req.text)}
          ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION LIMIT ${limit}`,
        'engine.search',
      )
    ).filter((r) => r.db === db)
    for (const r of rows) {
      const kind = tableKind(r.table_type ?? '').kind
      const container = ref(m.server, ['database', db], [kind, r.t ?? ''])
      nodes.push(
        node(
          refChild(container, 'column', r.name ?? ''),
          'column',
          r.name ?? '',
          false,
          [],
          [`${r.t ?? ''} · ${r.type ?? ''}`],
        ),
      )
    }
  }
  return nodes.slice(0, limit)
}

/** The most containers a completion schema lists: the editor completes names, it does not page. */
const COMPLETION_LIMIT = 1000

async function completion(m: My, scope: ObjectRef): Promise<CompletionSchema> {
  if (scope.path.length === 0) return { containers: [], words: [] }
  const db = databaseOf(m, scope)
  const tables = (
    await m.conn.rows(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS table_type
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${m.quote(db)}
        ORDER BY TABLE_NAME LIMIT ${COMPLETION_LIMIT}`,
      'engine.completion',
    )
  ).filter((r) => r.db === db && tableKind(r.table_type ?? '').kind !== 'sequence')
  const fields = new Map<string, string[]>()
  if (tables.length > 0) {
    const columns = await m.conn.rows(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS t, COLUMN_NAME AS name
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${m.quote(db)}
        ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      'engine.completion',
    )
    for (const c of columns) {
      if (c.db !== db) continue
      const list = fields.get(c.t ?? '') ?? []
      list.push(c.name ?? '')
      fields.set(c.t ?? '', list)
    }
  }
  const routines = (
    await m.conn.rows(
      `SELECT ROUTINE_SCHEMA AS db, ROUTINE_NAME AS name FROM information_schema.ROUTINES
        WHERE ROUTINE_SCHEMA = ${m.quote(db)} ORDER BY ROUTINE_NAME LIMIT ${COMPLETION_LIMIT}`,
      'engine.completion',
    )
  ).filter((r) => r.db === db)
  return {
    containers: tables.map((t) => {
      const kind = tableKind(t.table_type ?? '').kind
      return {
        ref: ref(m.server, ['database', db], [kind, t.name ?? '']),
        kind,
        fields: fields.get(t.name ?? '') ?? [],
      }
    }),
    words: [...new Set(routines.map((r) => r.name ?? ''))],
  }
}

export function createMysqlCatalog(): Catalog {
  return {
    children: (s, parent, req) => children(my(s), parent, req),
    exists: (s, r) => exists(my(s), r),
    resolveContainer: (s, namespace, name) => resolveContainer(my(s), namespace, name),
    describe: (s, r) => describeMysqlTable(my(s), r),
    search: (s, scope, req) => search(my(s), scope, req),
    completion: (s, scope) => completion(my(s), scope),
  }
}
