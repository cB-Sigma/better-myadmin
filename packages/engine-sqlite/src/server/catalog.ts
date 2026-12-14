import {
  type CheckDescription,
  type CompletionSchema,
  type ContainerDescription,
  type FieldDescription,
  type IndexDescription,
  type KeyDescription,
  type ObjectRef,
  type RelationDescription,
  type ScopeSummary,
  type TreeNode,
  type TriggerDescription,
  refChild,
} from '@bettermyadmin/engine-api'
import type { Catalog, ChildrenRequest, Session } from '@bettermyadmin/engine-api/server'
import {
  type ConstraintEntry,
  type ParsedTable,
  constraintEntries,
  indexCondition,
  indexTerms,
  parseCreateTable,
  parseTriggerHead,
  quoteSqliteName,
  readTableDefinition,
} from '@bettermyadmin/sqlite-sql'
import { SqliteEngineError, errorOfFileRule } from './errors.ts'
import { FileRuleError, listDatabaseFiles, resolveDatabase } from './files.ts'
import type { SqlValue } from './protocol.ts'
import { type SqliteSession, sq } from './session.ts'
import { type TypeSpec, affinityOf, sqliteSpecOf } from './types.ts'

const CONTAINER_KINDS: readonly string[] = ['table', 'view']
const LABELS: Readonly<Record<string, string>> = { table: 'Tables', view: 'Views' }

const text = (v: SqlValue | undefined): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
const orNull = (v: SqlValue | undefined): string | null => (v == null ? null : text(v))
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The database, schema and object names of a ref; checks its shape. */
export function sqliteRefParts(r: ObjectRef): {
  db: string
  schema: string | null
  kind: string | null
  name: string | null
  /** An index or a trigger of the container. */
  part: { kind: string; name: string } | null
} {
  const [d, s, o, p, ...rest] = r.path
  if (
    d === undefined ||
    d.kind !== 'database' ||
    (s !== undefined && s.kind !== 'schema') ||
    (o !== undefined && !CONTAINER_KINDS.includes(o.kind)) ||
    (p !== undefined && p.kind !== 'index' && p.kind !== 'trigger') ||
    rest.length > 0
  )
    throw new SqliteEngineError('not-found', 'Not an object of this server')
  return {
    db: d.name,
    schema: s?.name ?? null,
    kind: o?.kind ?? null,
    name: o?.name ?? null,
    part: p === undefined ? null : { kind: p.kind, name: p.name },
  }
}

/**
 * The session that can see a ref: a connection has one database open, so what is asked of another
 * database is asked of the wrong session.
 */
export function sqliteInDatabase(s: Session, db: string): SqliteSession {
  const session = sq(s)
  if (session.database !== db)
    throw new SqliteEngineError(
      'not-found',
      session.database === null
        ? `A session of the server itself has no database open: "${db}" needs a session of its own`
        : `The session is in "${session.database}", not in "${db}"`,
    )
  return session
}

/** The schemas of the session's connection, as they are spelt: main, temp once it is used, and what was attached. */
export async function schemasOf(s: SqliteSession): Promise<string[]> {
  const names = (await s.rows('PRAGMA database_list', [], 'schemas')).map((r) => text(r[1]))
  return names.includes('temp') ? names : [...names.slice(0, 1), 'temp', ...names.slice(1)]
}

async function schemaNamed(s: SqliteSession, name: string): Promise<string | null> {
  return (await schemasOf(s)).find((n) => same(n, name)) ?? null
}

// ── Columns, as both the catalogue and the data port read them ──────────────────────────────────

export interface Column {
  name: string
  /** The type as it was declared; '' when the column has none. */
  declared: string
  spec: TypeSpec
  nullable: boolean
  default: string | null
  /** Its place in the primary key, from 1; 0 when it is not part of it. */
  pk: number
  /** Computed from other columns: 'stored' or 'virtual'. */
  generated: 'stored' | 'virtual' | null
  expression: string | null
  /** INTEGER PRIMARY KEY of a rowid table: the column is the rowid, and SQLite numbers it when no value is given. */
  rowidAlias: boolean
  autoincrement: boolean
  collation: string | null
}

/** How a record of a container is addressed. */
export type Identity =
  /** A rowid that is a column of the table: it stays what it is until someone changes it. */
  | { kind: 'alias'; expr: string }
  /** A primary key whose columns are never NULL: of a WITHOUT ROWID table always, of a rowid table when declared so. */
  | { kind: 'key'; columns: string[] }
  /**
   * No usable key: the rowid, which addresses exactly one row, with a fingerprint of the row's
   * values (`bma_fingerprint`, worker.ts), which says that the row is still the record that was
   * read. SQLite gives a deleted row's rowid to a later one and VACUUM may renumber them all.
   */
  | { kind: 'row'; expr: string; fingerprint: string }
  /** A view, a virtual table, or a table whose three rowid names are all taken by columns. */
  | { kind: 'none' }

export interface Plan {
  ref: ObjectRef
  kind: 'table' | 'view'
  schema: string
  name: string
  /** `"schema"."name"`. */
  qualified: string
  columns: Column[]
  byName: ReadonlyMap<string, Column>
  withoutRowid: boolean
  strict: boolean
  virtual: boolean
  /** The stored CREATE statement; null for what has none. */
  sql: string | null
  parsed: ParsedTable | null
  identity: Identity
  /** The schema cannot be written to (the main schema of a file opened read-only). */
  readOnly: boolean
}

const ROWID_NAMES = ['rowid', '_rowid_', 'oid']

/** What a container is, read from the pragmas and from its stored definition; 'not-found' when there is none. */
export async function sqliteTablePlan(session: Session, r: ObjectRef): Promise<Plan> {
  const p = sqliteRefParts(r)
  if (p.schema === null || p.name === null || p.kind === null || p.part !== null)
    throw new SqliteEngineError('not-found', 'Not a table or view')
  const s = sqliteInDatabase(session, p.db)
  const [found] = await s.rows(
    'SELECT schema, name, type, wr, strict FROM pragma_table_list(?1) WHERE lower(schema) = lower(?2)',
    [p.name, p.schema],
    'table',
  )
  const type = text(found?.[2])
  if (found === undefined || (type === 'view') !== (p.kind === 'view'))
    throw new SqliteEngineError('not-found', `There is no ${p.kind} "${p.name}" in "${p.schema}"`)
  const schema = text(found[0])
  const name = text(found[1])
  const withoutRowid = found[3] === 1n
  const info = await s.rows(
    `SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?1, ?2) ORDER BY cid`,
    [name, schema],
    'columns',
  )
  const [def] = await s.rows(
    `SELECT sql FROM ${quoteSqliteName(schema)}.sqlite_schema WHERE type IN ('table', 'view') AND lower(name) = lower(?1)`,
    [name],
    'definition',
  )
  const sql = orNull(def?.[0])
  const parsed = sql === null || type !== 'table' ? null : parseCreateTable(sql)
  // a rowid table's primary key has an index of its own unless the key is the rowid itself
  const pkColumns = info.filter((c) => (c[4] as bigint) > 0n)
  let alias: string | null = null
  if (
    type === 'table' &&
    !withoutRowid &&
    pkColumns.length === 1 &&
    same(text(pkColumns[0]?.[1]), 'INTEGER')
  ) {
    const [own] = await s.rows(
      `SELECT count(*) FROM pragma_index_list(?1, ?2) WHERE origin = 'pk'`,
      [name, schema],
      'key index',
    )
    if (own?.[0] === 0n) alias = text(pkColumns[0]?.[0])
  }
  const columns: Column[] = []
  for (const c of info) {
    const hidden = Number(c[5])
    // a hidden column of a virtual table is an argument, not a field
    if (hidden === 1) continue
    const columnName = text(c[0])
    const written = parsed?.columns.find((x) => same(x.name, columnName))
    // the pragma reports the type of a generated column with the words that say it is one
    const declared = text(c[1]).replace(/\s*GENERATED ALWAYS\s*$/i, '')
    const pk = Number(c[4])
    columns.push({
      name: columnName,
      declared,
      spec: sqliteSpecOf(declared),
      nullable: !(c[2] === 1n || columnName === alias || (withoutRowid && pk > 0)),
      default: orNull(c[3]),
      pk,
      generated: hidden === 2 ? 'virtual' : hidden === 3 ? 'stored' : null,
      expression: written?.generated?.expression ?? null,
      rowidAlias: columnName === alias,
      autoincrement: written?.autoincrement === true,
      collation: written?.collation ?? null,
    })
  }
  let identity: Identity = { kind: 'none' }
  if (type === 'table') {
    const key = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)
    // in a rowid table a primary key column takes NULL unless it says NOT NULL: such a key is none
    if (alias !== null) identity = { kind: 'alias', expr: quoteSqliteName(alias) }
    else if (key.length > 0 && key.every((c) => !c.nullable))
      identity = { kind: 'key', columns: key.map((c) => c.name) }
    else if (!withoutRowid) {
      const free = ROWID_NAMES.find((n) => !columns.some((c) => same(c.name, n)))
      if (free !== undefined)
        identity = {
          kind: 'row',
          expr: free,
          // a function takes a limited number of arguments: the first hundred columns say enough
          fingerprint: `bma_fingerprint(${columns
            .slice(0, 100)
            .map((c) => quoteSqliteName(c.name))
            .join(', ')})`,
        }
    }
  }
  return {
    ref: {
      server: r.server,
      path: [...r.path.slice(0, 1), { kind: 'schema', name: schema }, { kind: p.kind, name }],
    },
    kind: p.kind as 'table' | 'view',
    schema,
    name,
    qualified: `${quoteSqliteName(schema)}.${quoteSqliteName(name)}`,
    columns,
    byName: new Map(columns.map((c) => [c.name, c])),
    withoutRowid,
    strict: found[4] === 1n,
    virtual: type === 'virtual',
    sql,
    parsed,
    identity,
    readOnly: s.readOnly && same(schema, 'main'),
  }
}

export function sqliteFieldOf(c: Column): FieldDescription {
  return {
    path: [c.name],
    nativeType: c.declared,
    rep: c.spec.rep,
    nullable: c.nullable,
    default: c.default,
    generated: c.generated !== null,
    comment: null,
    identity: c.rowidAlias ? 'by-default' : null,
    generatedKind: c.generated,
    generationExpression: c.expression,
    native: {
      affinity: affinityOf(c.declared),
      ...(c.pk > 0 ? { primaryKey: c.pk } : {}),
      ...(c.autoincrement ? { autoincrement: true } : {}),
      ...(c.collation !== null ? { collation: c.collation } : {}),
    },
  }
}

function node(ref: ObjectRef, kind: string, label: string, hasChildren: boolean): TreeNode {
  return {
    ref,
    kind,
    label,
    icon: ['database', 'schema', 'table', 'view', 'index', 'trigger', 'column'].includes(kind)
      ? kind
      : 'object',
    hasChildren,
    features: CONTAINER_KINDS.includes(kind) ? ['browse'] : [],
  }
}

const window = <T>(items: readonly T[], req: { pos: number; limit: number }): T[] =>
  items.slice(
    Math.max(0, Math.trunc(req.pos)),
    Math.max(0, Math.trunc(req.pos)) + Math.max(1, Math.trunc(req.limit)),
  )

const matches = (name: string, search: string | null) =>
  search === null || name.toLowerCase().includes(search.toLowerCase())

export function createSqliteCatalog(): Catalog {
  /** The tables and views of a schema, or of every schema of the connection. */
  async function containers(
    s: SqliteSession,
    schema: string | null,
    opts: { kinds?: readonly string[] | undefined; search: string | null },
  ): Promise<{ schema: string; name: string; kind: string; type: string }[]> {
    const rows = await s.rows(
      `SELECT schema, name, type FROM pragma_table_list
        WHERE (?1 IS NULL OR lower(schema) = lower(?1))
          AND (?2 IS NULL OR instr(lower(name), lower(?2)) > 0)
        ORDER BY name COLLATE NOCASE, name, schema`,
      [schema, opts.search],
      'objects',
    )
    const out: { schema: string; name: string; kind: string; type: string }[] = []
    for (const r of rows) {
      const name = text(r[1])
      const type = text(r[2])
      const kind = type === 'view' ? 'view' : 'table'
      if (opts.kinds !== undefined && !opts.kinds.includes(kind)) continue
      // SQLite's own tables and the tables a virtual table keeps its data in
      if (!s.showSystemObjects && (type === 'shadow' || /^sqlite_/i.test(name))) continue
      out.push({ schema: text(r[0]), name, kind, type })
    }
    return out
  }

  const containerNode = (
    dbRef: ObjectRef,
    c: { schema: string; name: string; kind: string; type: string },
  ) => {
    const n = node(refChild(refChild(dbRef, 'schema', c.schema), c.kind, c.name), c.kind, c.name, false)
    if (c.type === 'virtual') n.badges = [{ text: 'virtual', title: 'A virtual table' }]
    if (c.type === 'shadow')
      n.badges = [{ text: 'shadow', title: 'A table a virtual table keeps its data in' }]
    return n
  }

  function databases(s: Session, server: number, req: ChildrenRequest, search: string | null): TreeNode[] {
    const all = listDatabaseFiles(sq(s).files).filter((d) => matches(d.name, search))
    return window(all, req).map((d) => {
      const n = node({ server, path: [{ kind: 'database', name: d.name }] }, 'database', d.name, true)
      if (d.readOnly) n.badges = [{ text: 'read-only' }]
      if (req.facts === true) n.facts = { bytes: String(d.bytes) }
      return n
    })
  }

  async function exists(session: Session, r: ObjectRef): Promise<boolean> {
    if (r.path.length === 0) return true
    let p: ReturnType<typeof sqliteRefParts>
    try {
      p = sqliteRefParts(r)
    } catch {
      return false
    }
    try {
      resolveDatabase(sq(session).files, p.db)
    } catch (e) {
      if (e instanceof FileRuleError) return false
      throw e
    }
    if (p.schema === null) return true
    const s = sqliteInDatabase(session, p.db)
    const schema = await schemaNamed(s, p.schema)
    if (schema === null) return false
    if (p.name === null || p.kind === null) return true
    const [found] = await s.rows(
      'SELECT name, type FROM pragma_table_list(?1) WHERE lower(schema) = lower(?2)',
      [p.name, schema],
      'exists',
    )
    if (found === undefined || (text(found[1]) === 'view') !== (p.kind === 'view')) return false
    if (p.part === null) return true
    const [part] = await s.rows(
      `SELECT 1 FROM ${quoteSqliteName(schema)}.sqlite_schema WHERE type = ?1 AND lower(name) = lower(?2) AND lower(tbl_name) = lower(?3)`,
      [p.part.kind, p.part.name, text(found[0])],
      'exists',
    )
    return part !== undefined
  }

  const catalog: Catalog = {
    async children(session, parent, req) {
      if (req.kinds !== undefined && req.kinds.length === 0) return []
      const search = req.search !== undefined && req.search !== '' ? req.search : null
      const want = (kind: string) => req.kinds === undefined || req.kinds.includes(kind)
      if (parent === null || parent.path.length === 0) {
        if (!want('database')) return []
        return databases(session, parent?.server ?? session.server.index, req, search)
      }
      const p = sqliteRefParts(parent)
      if (p.name !== null) return []
      const s = sqliteInDatabase(session, p.db)
      const dbRef: ObjectRef = { server: parent.server, path: parent.path.slice(0, 1) }
      if (p.schema === null) {
        if (!want('schema')) return []
        const names: string[] = []
        for (const name of await schemasOf(s)) {
          if (!matches(name, search)) continue
          // the temp schema is every connection's: listed when it holds something
          if (name === 'temp' && !s.showSystemObjects) {
            const [n] = await s.rows('SELECT count(*) FROM temp.sqlite_schema', [], 'temp')
            if (n?.[0] === 0n) continue
          }
          names.push(name)
        }
        return window(names, req).map((name) => node(refChild(dbRef, 'schema', name), 'schema', name, true))
      }
      const schema = await schemaNamed(s, p.schema)
      if (schema === null) throw new SqliteEngineError('not-found', `There is no schema "${p.schema}"`)
      const all = await containers(s, schema, { kinds: req.kinds, search })
      if (req.grouped === true && (req.kinds === undefined || req.kinds.length > 1)) {
        const kinds = CONTAINER_KINDS.filter((k) => all.some((c) => c.kind === k))
        return window(kinds, req).map((kind) => ({
          ref: parent,
          kind: 'group',
          label: LABELS[kind] ?? kind,
          icon: 'group',
          hasChildren: true,
          features: [],
          group: { kinds: [kind], count: all.filter((c) => c.kind === kind).length },
        }))
      }
      return window(all, req).map((c) => {
        const n = containerNode(dbRef, c)
        // SQLite keeps no comments and no statistics a list could show without reading the table
        if (req.facts === true) n.facts = { comment: null, rows: null }
        return n
      })
    },

    exists,

    async resolveContainer(session, namespace, name) {
      const p = sqliteRefParts(namespace)
      if (p.schema === null || p.name !== null) return null
      const s = sqliteInDatabase(session, p.db)
      const [found] = await s.rows(
        'SELECT schema, name, type FROM pragma_table_list(?1) WHERE lower(schema) = lower(?2)',
        [name, p.schema],
        'container',
      )
      if (found === undefined) return null
      return {
        server: namespace.server,
        path: [
          ...namespace.path.slice(0, 1),
          { kind: 'schema', name: text(found[0]) },
          { kind: text(found[2]) === 'view' ? 'view' : 'table', name: text(found[1]) },
        ],
      }
    },

    async describe(session, r) {
      const pl = await sqliteTablePlan(session, r)
      const s = sq(session)
      const dbRef: ObjectRef = { server: r.server, path: r.path.slice(0, 1) }
      const schemaRef = refChild(dbRef, 'schema', pl.schema)
      const sch = quoteSqliteName(pl.schema)

      const primary = pl.columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk)
      const keys: KeyDescription[] =
        primary.length > 0 ? [{ name: null, primary: true, fields: primary.map((c) => [c.name]) }] : []

      const indexRows =
        pl.kind === 'view'
          ? []
          : await s.rows(
              `SELECT il.name, il."unique", il.origin, il.partial, ix.name, ix."desc", ix.key, m.sql
                 FROM pragma_index_list(?1, ?2) il
                 JOIN pragma_index_xinfo(il.name, ?2) ix
                 LEFT JOIN ${sch}.sqlite_schema m ON m.type = 'index' AND m.name = il.name
                ORDER BY il.seq, ix.seqno`,
              [pl.name, pl.schema],
              'indexes',
            )
      const indexes = new Map<string, IndexDescription & { native: { descending: string[] } }>()
      for (const x of indexRows) {
        const name = text(x[0])
        const sql = orNull(x[7])
        const index = indexes.get(name) ?? {
          name,
          unique: x[1] === 1n,
          method: null,
          fields: [],
          native: {
            // 'c': CREATE INDEX; 'u': a UNIQUE constraint; 'pk': the primary key
            origin: text(x[2]),
            partial: x[3] === 1n,
            // the condition of a partial index, under the name the neutral pages read
            predicate: sql === null ? null : indexCondition(sql),
            // the indexed terms as written: what an expression (a field of null) is
            terms: sql === null ? null : indexTerms(sql),
            definition: sql,
            descending: [] as string[],
          },
        }
        // the columns of the key; what the index carries beside them is not part of it
        if (x[6] === 1n) {
          index.fields.push(x[4] === null ? null : [text(x[4])])
          if (x[5] === 1n && x[4] !== null) index.native.descending.push(text(x[4]))
        }
        indexes.set(name, index)
      }
      for (const index of indexes.values()) {
        const fields = index.fields
        if (
          index.unique &&
          index.native.origin !== 'pk' &&
          index.native.partial !== true &&
          fields.every((f): f is string[] => f !== null)
        )
          keys.push({ name: index.name, primary: false, fields })
      }

      const pkOf = async (table: string): Promise<string[]> =>
        (
          await s.rows(
            'SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE pk > 0 ORDER BY pk',
            [table, pl.schema],
            'referenced key',
          )
        ).map((x) => text(x[0]))
      const relationsOf = async (rows: SqlValue[][], outgoing: boolean): Promise<RelationDescription[]> => {
        const out = new Map<string, RelationDescription>()
        const targetKey = new Map<string, string[]>()
        const written = new Map<string, ParsedTable | null>()
        // a reference without a name is listed under the one the `ddl` port addresses it by
        const names = new Map<string, ConstraintEntry[]>()
        for (const x of rows) {
          const source = text(x[0])
          const target = text(x[3])
          const id = `${source}\u0000${text(x[1])}`
          let rel = out.get(id)
          if (rel === undefined) {
            if (!written.has(source)) {
              const [def] = outgoing
                ? [[pl.sql]]
                : await s.rows(
                    `SELECT sql FROM ${sch}.sqlite_schema WHERE type = 'table' AND name = ?1`,
                    [source],
                    'definition',
                  )
              const sql = orNull(def?.[0])
              written.set(source, sql === null ? null : parseCreateTable(sql))
              const read = sql === null ? null : readTableDefinition(sql)
              names.set(source, read === null ? [] : constraintEntries(read))
            }
            rel = {
              name: null,
              fields: [],
              target: refChild(schemaRef, 'table', target),
              targetFields: [],
              onUpdate: text(x[6]),
              onDelete: text(x[7]),
              // checked with each statement unless the transaction defers it (PRAGMA defer_foreign_keys)
              deferrable: 'immediate',
              source: refChild(schemaRef, 'table', source),
            }
            out.set(id, rel)
          }
          rel.fields.push([text(x[4])])
          if (x[5] !== null) rel.targetFields.push([text(x[5])])
          else {
            // no column named: the parent's primary key, in its order
            if (!targetKey.has(target)) targetKey.set(target, await pkOf(target))
            const at = rel.fields.length - 1
            rel.targetFields.push([targetKey.get(target)?.[at] ?? ''])
          }
        }
        for (const [id, rel] of out) {
          const source = id.split('\u0000')[0] as string
          const fk = written
            .get(source)
            ?.foreignKeys.find(
              (f) =>
                same(f.table, rel.target.path[2]?.name ?? '') &&
                f.columns.length === rel.fields.length &&
                f.columns.every((c, i) => same(c, rel.fields[i]?.[0] ?? '')),
            )
          if (fk !== undefined) {
            rel.name = fk.name
            if (fk.deferred) rel.deferrable = 'deferred'
          }
          const entry = names
            .get(source)
            ?.find(
              (e) =>
                e.references !== null &&
                same(e.references.table, rel.target.path[2]?.name ?? '') &&
                e.columns.length === rel.fields.length &&
                e.columns.every((c, i) => same(c, rel.fields[i]?.[0] ?? '')),
            )
          if (entry !== undefined) rel.name = entry.name
        }
        return [...out.values()]
      }
      const FK = 'f.id, f.seq, f."table", f."from", f."to", f.on_update, f.on_delete'
      const outgoing =
        pl.kind === 'view'
          ? []
          : await s.rows(
              `SELECT ?1, ${FK} FROM pragma_foreign_key_list(?1, ?2) f ORDER BY f.id, f.seq`,
              [pl.name, pl.schema],
              'references',
            )
      const incoming =
        pl.kind === 'view'
          ? []
          : await s.rows(
              `SELECT m.name, ${FK} FROM ${sch}.sqlite_schema m JOIN pragma_foreign_key_list(m.name, ?2) f
                WHERE m.type = 'table' AND lower(f."table") = lower(?1) ORDER BY m.name, f.id, f.seq`,
              [pl.name, pl.schema],
              'referenced by',
            )

      const triggerRows = await s.rows(
        `SELECT name, sql FROM ${sch}.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) = lower(?1) ORDER BY name`,
        [pl.name],
        'triggers',
      )
      const triggers: TriggerDescription[] = triggerRows.map((t) => {
        const head = parseTriggerHead(text(t[1]))
        return {
          name: text(t[0]),
          timing: head?.timing ?? null,
          events: head === null ? [] : [head.event],
          // SQLite has row triggers only
          forEachRow: true,
          enabled: true,
          routine: null,
          definition: orNull(t[1]),
          comment: null,
          ...(head?.columns != null ? { native: { columns: head.columns } } : {}),
        }
      })

      const checks: CheckDescription[] = (pl.parsed?.checks ?? []).map((c) => ({
        name: c.name,
        expression: c.expression,
      }))

      const features = ['browse']
      // views and virtual tables are browsed only (a virtual table's module decides what a write means)
      if (pl.kind === 'table' && !pl.virtual && !pl.readOnly) {
        features.push('insert')
        if (pl.identity.kind !== 'none') features.push('update', 'delete')
      }
      // what the forms of the ddl port change: where the file is open for writing
      if (!pl.virtual && !pl.readOnly) features.push('alter', 'rename', 'drop')
      const description: ContainerDescription = {
        ref: pl.ref,
        kind: pl.kind,
        provenance: 'declared',
        comment: null,
        fields: pl.columns.map(sqliteFieldOf),
        keys,
        indexes: [...indexes.values()],
        relations: await relationsOf(outgoing, true),
        referencedBy: await relationsOf(incoming, false),
        checks,
        // SQLite keeps no row count: only counting tells
        rowEstimate: null,
        features,
        triggers,
        partitioning: null,
        native: {
          withoutRowid: pl.withoutRowid,
          strict: pl.strict,
          virtual: pl.virtual,
          autoincrement: pl.parsed?.autoincrement === true,
          // how a record is addressed: 'alias' by the rowid its key is, 'key' by the primary key, 'row' by its rowid
          identity: pl.identity.kind,
          definition: pl.sql,
        },
      }
      return description
    },

    async search(session, scope, req) {
      const p = sqliteRefParts({ server: scope.server, path: scope.path.slice(0, 2) })
      const s = sqliteInDatabase(session, p.db)
      const dbRef: ObjectRef = { server: scope.server, path: scope.path.slice(0, 1) }
      const schema = p.schema === null ? null : await schemaNamed(s, p.schema)
      if (p.schema !== null && schema === null) return []
      const out: TreeNode[] = []
      const containerKinds = req.kinds?.filter((k) => CONTAINER_KINDS.includes(k))
      if (req.kinds === undefined || (containerKinds?.length ?? 0) > 0) {
        for (const c of await containers(s, schema, { kinds: containerKinds, search: req.text }))
          out.push({ ...containerNode(dbRef, c), match: 'name' })
      }
      if (req.parts === true) {
        for (const name of schema === null ? await schemasOf(s) : [schema]) {
          const sch = quoteSqliteName(name)
          const rows = await s.rows(
            `SELECT m.type, m.name, m.tbl_name, t.type FROM ${sch}.sqlite_schema m
               JOIN pragma_table_list(m.tbl_name) t ON lower(t.schema) = lower(?2)
              WHERE m.type IN ('index', 'trigger') AND instr(lower(m.name), lower(?1)) > 0
             UNION ALL
             SELECT 'column', c.name, m.name, t.type FROM ${sch}.sqlite_schema m
               JOIN pragma_table_list(m.name) t ON lower(t.schema) = lower(?2)
               JOIN pragma_table_xinfo(m.name, ?2) c
              WHERE m.type IN ('table', 'view') AND c.hidden <> 1 AND instr(lower(c.name), lower(?1)) > 0
              ORDER BY 2, 3`,
            [req.text, name],
            'search',
          )
          for (const x of rows) {
            const owner = refChild(
              refChild(dbRef, 'schema', name),
              text(x[3]) === 'view' ? 'view' : 'table',
              text(x[2]),
            )
            if (!s.showSystemObjects && /^sqlite_/i.test(text(x[1]))) continue
            out.push({
              ...node(refChild(owner, text(x[0]), text(x[1])), text(x[0]), text(x[1]), false),
              match: 'name',
            })
          }
        }
      }
      return window(out, { pos: req.pos ?? 0, limit: req.limit })
    },

    async completion(session, scope): Promise<CompletionSchema> {
      if (scope.path.length === 0) return { containers: [], words: [] }
      const p = sqliteRefParts({ server: scope.server, path: scope.path.slice(0, 2) })
      const s = sqliteInDatabase(session, p.db)
      const dbRef: ObjectRef = { server: scope.server, path: scope.path.slice(0, 1) }
      const schema = p.schema === null ? null : await schemaNamed(s, p.schema)
      if (p.schema !== null && schema === null) return { containers: [], words: [] }
      const out: CompletionSchema['containers'] = []
      for (const c of (await containers(s, schema, { search: null })).slice(0, 2000)) {
        const fields = await s.rows(
          'SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE hidden <> 1 ORDER BY cid',
          [c.name, c.schema],
          'completion',
        )
        out.push({
          ref: refChild(refChild(dbRef, 'schema', c.schema), c.kind, c.name),
          kind: c.kind,
          fields: fields.map((f) => text(f[0])),
        })
      }
      return { containers: out, words: [] }
    },

    async summary(session, r): Promise<ScopeSummary> {
      const p = sqliteRefParts(r)
      const leaf = r.path[r.path.length - 1] as { kind: string; name: string }
      if (r.path.length === 1) return databaseSummary(session, r, p.db)
      if (p.kind !== null && p.part === null) {
        const d = await catalog.describe(session, r)
        return {
          ref: r,
          kind: d.kind,
          label: leaf.name,
          features: d.features,
          facts: { comment: null, rows: null },
        }
      }
      if (!(await exists(session, r)))
        throw new SqliteEngineError('not-found', `There is no ${leaf.kind} "${leaf.name}"`)
      return { ref: r, kind: leaf.kind, label: leaf.name, features: [], facts: {} }
    },
  }
  return catalog
}

/**
 * A database as a page scope: the file (where it is, its size, whether it can be written) and what
 * its header says (page size, journal mode, encoding, user_version), read on the session's own
 * connection to it.
 */
async function databaseSummary(session: Session, r: ObjectRef, db: string): Promise<ScopeSummary> {
  let file: ReturnType<typeof resolveDatabase>
  try {
    file = resolveDatabase(sq(session).files, db)
  } catch (e) {
    if (e instanceof FileRuleError) throw errorOfFileRule(e)
    throw e
  }
  const s = sqliteInDatabase(session, db)
  const [h] = await s.rows(
    `SELECT (SELECT page_size FROM pragma_page_size), (SELECT page_count FROM pragma_page_count),
            (SELECT freelist_count FROM pragma_freelist_count), (SELECT journal_mode FROM pragma_journal_mode),
            (SELECT encoding FROM pragma_encoding), (SELECT user_version FROM pragma_user_version),
            (SELECT application_id FROM pragma_application_id), (SELECT auto_vacuum FROM pragma_auto_vacuum)`,
    [],
    'file',
  )
  const num = (v: SqlValue | undefined) => (typeof v === 'bigint' || typeof v === 'number' ? Number(v) : null)
  const str = (v: SqlValue | undefined) => (v === null || v === undefined ? null : text(v))
  const autoVacuum = ['none', 'full', 'incremental'][num(h?.[7]) ?? 0] ?? null
  return {
    ref: r,
    kind: 'database',
    label: db,
    features: ['open'],
    facts: {
      bytes: String(file.bytes),
      encoding: str(h?.[4]),
      native: {
        path: file.path,
        fileBytes: String(file.bytes),
        readOnly: s.readOnly,
        pageSize: num(h?.[0]),
        pageCount: num(h?.[1]),
        freePages: num(h?.[2]),
        journalMode: str(h?.[3]),
        encoding: str(h?.[4]),
        userVersion: num(h?.[5]),
        applicationId: num(h?.[6]),
        autoVacuum,
      },
    },
  }
}
