import {
  type Cell,
  type CompletionSchema,
  type ContainerDescription,
  type FieldDescription,
  type IndexDescription,
  type NodeFacts,
  type ObjectRef,
  type RelationDescription,
  type TreeNode,
  refChild,
} from '@bettermyadmin/engine-api'
import type { Catalog, ChildrenRequest, Session } from '@bettermyadmin/engine-api/server'
import { lexTsql, quoteName, quoteQualifiedName, unquoteName } from '@bettermyadmin/mssql-sql'
import { mssqlServerSettings } from './conn.ts'
import { MssqlEngineError } from './errors.ts'
import { ms } from './session.ts'
import { specOf } from './types.ts'

/**
 * The kinds of object a schema holds, by the type codes of sys.all_objects. 'TY' is not one of
 * them: user-defined types are in sys.types and are listed beside the objects.
 */
const KIND_CODES: Readonly<Record<string, readonly string[]>> = {
  table: ['U'],
  view: ['V'],
  procedure: ['P', 'PC', 'X'],
  function: ['FN', 'IF', 'TF', 'FS', 'FT', 'AF'],
  trigger: ['TR', 'TA'],
  sequence: ['SO'],
  synonym: ['SN'],
  type: ['TY'],
}
const CODE_KIND: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(KIND_CODES).flatMap(([kind, codes]) => codes.map((c) => [c, kind])),
)
export const SCHEMA_KINDS: readonly string[] = Object.keys(KIND_CODES)
const CONTAINER_KINDS: readonly string[] = ['table', 'view']
const LABELS: Readonly<Record<string, string>> = {
  table: 'Tables',
  view: 'Views',
  procedure: 'Procedures',
  function: 'Functions',
  trigger: 'Triggers',
  sequence: 'Sequences',
  synonym: 'Synonyms',
  type: 'Types',
}
const ICONS: Readonly<Record<string, string>> = {
  database: 'database',
  schema: 'schema',
  table: 'table',
  view: 'view',
  procedure: 'procedure',
  function: 'function',
  trigger: 'trigger',
  sequence: 'sequence',
  type: 'type',
}

const text = (c: Cell | undefined): string => (typeof c === 'string' ? c : '')
const orNull = (c: Cell | undefined): string | null => (typeof c === 'string' ? c : null)
const page = (req: Pick<ChildrenRequest, 'pos' | 'limit'>) =>
  `OFFSET ${Math.max(0, Math.trunc(req.pos))} ROWS FETCH NEXT ${Math.max(1, Math.trunc(req.limit))} ROWS ONLY`

/** The database, schema and object names of a ref; checks its shape. */
export function parts(r: ObjectRef): {
  db: string
  schema: string | null
  kind: string | null
  name: string | null
} {
  const [d, s, o, ...rest] = r.path
  if (d === undefined || d.kind !== 'database' || (s !== undefined && s.kind !== 'schema') || rest.length > 0)
    throw new MssqlEngineError('not-found', 'Not an object of this server')
  // a trigger of a database sits beside its schemas
  if (s === undefined && o === undefined) return { db: d.name, schema: null, kind: null, name: null }
  return { db: d.name, schema: s?.name ?? null, kind: o?.kind ?? null, name: o?.name ?? null }
}

/** The object id and kind of a container, or null. Names in another database work on premises, not on Azure SQL Database. */
async function objectOf(s: Session, r: ObjectRef): Promise<{ id: string; kind: string } | null> {
  const p = parts(r)
  if (p.schema === null || p.name === null || p.kind === null) return null
  const codes = KIND_CODES[p.kind]
  if (codes === undefined || p.kind === 'type') return null
  const db = quoteName(p.db)
  const row = await ms(s).row(
    `SELECT CONVERT(nvarchar(20), o.object_id), o.type FROM ${db}.sys.all_objects o
      JOIN ${db}.sys.schemas sc ON sc.schema_id = o.schema_id
     WHERE sc.name = @p0 AND o.name = @p1 AND o.type IN (${codes.map((c) => `'${c}'`).join(', ')})`,
    [p.schema, p.name],
    'object id',
  )
  return row === undefined ? null : { id: text(row[0]), kind: CODE_KIND[text(row[1]).trim()] ?? p.kind }
}

// ── Columns, as both the catalogue and the data port read them ──────────────────────────────────

export interface Column {
  name: string
  /** As it is shown: a system type with its length or precision, an alias type as `schema.name`. */
  nativeType: string
  /** The system type under an alias type; the same as the type otherwise. */
  baseType: string
  /** The type as an object of the catalogue, when it is one the user defined. */
  typeRef: ObjectRef | null
  nullable: boolean
  identity: boolean
  computed: boolean
  rowversion: boolean
  default: string | null
  computedAs: string | null
  persisted: boolean
  comment: string | null
  collation: string | null
}

export function declaredType(name: string, maxLength: number, precision: number, scale: number): string {
  switch (name) {
    case 'nvarchar':
    case 'nchar':
      return `${name}(${maxLength === -1 ? 'max' : maxLength / 2})`
    case 'varchar':
    case 'char':
    case 'varbinary':
    case 'binary':
      return `${name}(${maxLength === -1 ? 'max' : maxLength})`
    case 'decimal':
    case 'numeric':
      return `${name}(${precision},${scale})`
    case 'datetime2':
    case 'time':
    case 'datetimeoffset':
      return `${name}(${scale})`
    default:
      return name
  }
}

export interface Plan {
  ref: ObjectRef
  objectId: string
  kind: string
  /** `[db].[schema].[name]` */
  qualified: string
  columns: Column[]
  byName: Map<string, Column>
  keys: { name: string; primary: boolean; columns: string[] }[]
  /** How a record is addressed: by a key, by all comparable columns (no key), or not at all (a view without one). */
  identity: { kind: 'key'; columns: string[] } | { kind: 'row'; columns: string[] } | { kind: 'none' }
  /** The column the server stamps on every change of a row, when the container has one. */
  rowversion: string | null
}

/** The system type under an alias type `schema.name` in the scope's database; null for anything else. */
export async function aliasBase(s: Session, scope: ObjectRef, nativeType: string): Promise<string | null> {
  const m = /^([^.]+)\.([^.]+)$/.exec(nativeType)
  const db = scope.path.find((x) => x.kind === 'database')?.name
  if (m === null || db === undefined) return null
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT bt.name, CONVERT(nvarchar(10), t.max_length), CONVERT(nvarchar(10), t.precision), CONVERT(nvarchar(10), t.scale)
       FROM ${d}.sys.types t
       JOIN ${d}.sys.schemas sc ON sc.schema_id = t.schema_id
       JOIN ${d}.sys.types bt ON bt.user_type_id = t.system_type_id
      WHERE t.is_user_defined = 1 AND t.is_table_type = 0 AND sc.name = @p0 AND t.name = @p1`,
    [m[1] as string, m[2] as string],
    'alias type',
  )
  return r === undefined ? null : declaredType(text(r[0]), Number(r[1]), Number(r[2]), Number(r[3]))
}

/** What the data port and `describe` both need of a container: its columns, keys and identity. */
export async function tablePlan(s: Session, r: ObjectRef): Promise<Plan> {
  const p = parts(r)
  const obj = CONTAINER_KINDS.includes(p.kind ?? '') ? await objectOf(s, r) : null
  if (obj === null || p.schema === null || p.name === null)
    throw new MssqlEngineError('not-found', `There is no ${p.kind ?? 'object'} "${p.name ?? ''}"`)
  const db = quoteName(p.db)
  const rows = await ms(s).rows(
    `SELECT c.name, t.name, bt.name, CONVERT(nvarchar(10), c.max_length), CONVERT(nvarchar(10), c.precision),
            CONVERT(nvarchar(10), c.scale), CONVERT(nvarchar(1), c.is_nullable), CONVERT(nvarchar(1), c.is_identity),
            CONVERT(nvarchar(1), c.is_computed), dc.definition, cc.definition, CONVERT(nvarchar(max), ep.value),
            CONVERT(nvarchar(1), t.is_user_defined), ts.name, CONVERT(nvarchar(1), cc.is_persisted), c.collation_name
       FROM ${db}.sys.all_columns c
       JOIN ${db}.sys.types t ON t.user_type_id = c.user_type_id
       JOIN ${db}.sys.schemas ts ON ts.schema_id = t.schema_id
       LEFT JOIN ${db}.sys.types bt ON bt.user_type_id = t.system_type_id AND t.is_user_defined = 1
       LEFT JOIN ${db}.sys.default_constraints dc ON dc.object_id = c.default_object_id
       LEFT JOIN ${db}.sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN ${db}.sys.extended_properties ep
              ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
      WHERE c.object_id = @p0
      ORDER BY c.column_id`,
    [obj.id],
    'columns',
  )
  const columns: Column[] = rows.map((x) => {
    // an alias type over a system type; a CLR or table type has no base and is its own
    const alias = x[12] === '1' && typeof x[2] === 'string'
    const system = alias ? text(x[2]) : text(x[1])
    const base = declaredType(system, Number(x[3]), Number(x[4]), Number(x[5]))
    return {
      name: text(x[0]),
      // the catalogue still calls rowversion by its deprecated name, timestamp
      nativeType: alias ? `${text(x[13])}.${text(x[1])}` : system === 'timestamp' ? 'rowversion' : base,
      baseType: base,
      typeRef:
        x[12] === '1'
          ? refChild(
              refChild({ server: r.server, path: r.path.slice(0, 1) }, 'schema', text(x[13])),
              'type',
              text(x[1]),
            )
          : null,
      nullable: x[6] === '1',
      identity: x[7] === '1',
      computed: x[8] === '1',
      rowversion: system === 'timestamp',
      default: orNull(x[9]),
      computedAs: orNull(x[10]),
      persisted: x[14] === '1',
      comment: orNull(x[11]),
      collation: orNull(x[15]),
    }
  })
  const keyRows = await ms(s).rows(
    `SELECT i.name, CONVERT(nvarchar(1), i.is_primary_key), CONVERT(nvarchar(1), i.has_filter),
            CONVERT(nvarchar(10), i.index_id), c.name, CONVERT(nvarchar(1), c.is_nullable)
       FROM ${db}.sys.indexes i
       JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
       JOIN ${db}.sys.all_columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE i.object_id = @p0 AND i.is_unique = 1 AND i.is_disabled = 0 AND i.is_hypothetical = 0
      ORDER BY i.is_primary_key DESC, i.index_id, ic.key_ordinal`,
    [obj.id],
    'keys',
  )
  const byIndex = new Map<
    string,
    { name: string; primary: boolean; filtered: boolean; columns: string[]; nullable: boolean }
  >()
  for (const k of keyRows) {
    const id = text(k[3])
    const entry = byIndex.get(id) ?? {
      name: text(k[0]),
      primary: k[1] === '1',
      filtered: k[2] === '1',
      columns: [],
      nullable: false,
    }
    entry.columns.push(text(k[4]))
    if (k[5] === '1') entry.nullable = true
    byIndex.set(id, entry)
  }
  const keys = [...byIndex.values()]
  // a unique index over a nullable column or with a filter does not find every row
  const usable = keys.find((k) => k.primary) ?? keys.find((k) => !k.filtered && !k.nullable)
  const comparable = columns.filter((c) => specOf(c.baseType).comparable).map((c) => c.name)
  return {
    ref: r,
    objectId: obj.id,
    kind: obj.kind,
    qualified: quoteQualifiedName(p.db, p.schema, p.name),
    columns,
    byName: new Map(columns.map((c) => [c.name, c])),
    keys: keys
      .filter((k) => !k.filtered)
      .map((k) => ({ name: k.name, primary: k.primary, columns: k.columns })),
    identity:
      usable !== undefined
        ? { kind: 'key', columns: usable.columns }
        : obj.kind === 'table' && comparable.length > 0
          ? { kind: 'row', columns: comparable }
          : { kind: 'none' },
    rowversion: columns.find((c) => c.rowversion)?.name ?? null,
  }
}

export function fieldOf(c: Column): FieldDescription {
  const spec = specOf(c.baseType)
  return {
    path: [c.name],
    nativeType: c.nativeType,
    rep: spec.rep,
    nullable: c.nullable,
    default: c.default,
    generated: c.computed || c.rowversion,
    comment: c.comment,
    // the server numbers the column and refuses a value, unless the insert switches IDENTITY_INSERT on
    identity: c.identity ? 'on-request' : null,
    generatedKind: c.computed ? (c.persisted ? 'stored' : 'virtual') : null,
    generationExpression: c.computedAs,
    ...(c.typeRef !== null ? { typeRef: c.typeRef } : {}),
    native: { baseType: c.baseType, rowversion: c.rowversion, collation: c.collation },
  }
}

// ── The catalogue port ──────────────────────────────────────────────────────────────────────────

/** `[db].[schema].[name]` or a shorter form, as sys.synonyms stores it: the parts, unquoted. */
export function nameParts(base: string): string[] | null {
  const out: string[] = []
  let expectName = true
  for (const t of lexTsql(base)) {
    if (t.kind === 'whitespace') continue
    if (expectName && (t.kind === 'bracketed' || t.kind === 'quoted' || t.kind === 'word')) {
      out.push(unquoteName(t.text))
      expectName = false
    } else if (!expectName && t.kind === 'punctuation' && t.text === '.') expectName = true
    else return null
  }
  return expectName || out.length === 0 ? null : out
}

function node(ref: ObjectRef, kind: string, label: string, hasChildren: boolean): TreeNode {
  return {
    ref,
    kind,
    label,
    icon: ICONS[kind] ?? 'object',
    hasChildren,
    features: CONTAINER_KINDS.includes(kind) ? ['browse'] : [],
  }
}

interface ListOptions {
  kinds?: readonly string[]
  search?: string
  pos: number
  limit: number
  facts?: boolean
}

export function createMssqlCatalog(): Catalog {
  const showSystem = (s: Session) => mssqlServerSettings(s.server).showSystemObjects

  /** The objects of a schema as one list: what sys.all_objects has, and the user-defined types. */
  function objectsOf(s: Session, nsRef: ObjectRef, kinds: readonly string[] | undefined) {
    const p = parts(nsRef)
    const db = quoteName(p.db)
    // of one schema, or (a search of the database) of every schema
    const inSchema = (alias: string) =>
      p.schema === null
        ? '1 = 1'
        : `${alias}.schema_id = (SELECT schema_id FROM ${db}.sys.schemas WHERE name = @p0)`
    const wanted = (kinds ?? SCHEMA_KINDS).filter((k) => KIND_CODES[k] !== undefined)
    const codes = wanted.flatMap((k) => KIND_CODES[k] as readonly string[]).filter((c) => c !== 'TY')
    const shipped = showSystem(s) ? '' : ' AND o.is_ms_shipped = 0'
    const sources: string[] = []
    if (codes.length > 0) {
      sources.push(
        `SELECT o.name, RTRIM(o.type) AS code, o.object_id, sn.base_object_name AS base, sc.name AS sch
           FROM ${db}.sys.all_objects o
           JOIN ${db}.sys.schemas sc ON sc.schema_id = o.schema_id
           LEFT JOIN ${db}.sys.synonyms sn ON sn.object_id = o.object_id
          WHERE ${inSchema('o')}
            AND o.type IN (${codes.map((c) => `'${c}'`).join(', ')})${shipped}`,
      )
    }
    if (wanted.includes('type')) {
      sources.push(
        `SELECT t.name, 'TY' AS code, NULL AS object_id, NULL AS base, sc.name AS sch
           FROM ${db}.sys.types t
           JOIN ${db}.sys.schemas sc ON sc.schema_id = t.schema_id
          WHERE ${inSchema('t')} AND t.is_user_defined = 1`,
      )
    }
    return { p, db, from: sources.length === 0 ? null : `(${sources.join('\n UNION ALL\n')}) x` }
  }

  async function objects(s: Session, nsRef: ObjectRef, opts: ListOptions): Promise<TreeNode[]> {
    const { p, db, from } = objectsOf(s, nsRef, opts.kinds)
    if (from === null) return []
    // @p0 is the schema; a search of the whole database has none and the parameter is not read
    const params: string[] = [p.schema ?? '']
    let where = ''
    if (opts.search !== undefined && opts.search !== '') {
      params.push(opts.search)
      // CHARINDEX: the characters of LIKE are text here
      where = ` WHERE CHARINDEX(@p${params.length - 1}, x.name) > 0`
    }
    // a synonym's target is resolved by the server only in the session's own database
    const sameDb = ms(s).database.toLowerCase() === p.db.toLowerCase()
    const facts = opts.facts === true
    const rows = await ms(s).rows(
      `SELECT x.name, x.code, x.base, x.sch,
              ${sameDb ? "CONVERT(nvarchar(4), OBJECTPROPERTYEX(OBJECT_ID(x.base), 'BaseType'))" : 'NULL'},
              ${
                facts
                  ? `(SELECT CONVERT(nvarchar(20), SUM(pt.rows)) FROM ${db}.sys.partitions pt WHERE pt.object_id = x.object_id AND pt.index_id IN (0, 1)),
              (SELECT CONVERT(nvarchar(max), ep.value) FROM ${db}.sys.extended_properties ep
                WHERE ep.class = 1 AND ep.major_id = x.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')`
                  : 'NULL, NULL'
              }
         FROM ${from}${where}
        ORDER BY x.name, x.sch, x.code ${page(opts)}`,
      params,
      'objects',
    )
    const dbRef: ObjectRef = { server: nsRef.server, path: nsRef.path.slice(0, 1) }
    return rows.map((x) => {
      const kind = CODE_KIND[text(x[1])] ?? 'table'
      const schema = text(x[3])
      const n = node(refChild(refChild(dbRef, 'schema', schema), kind, text(x[0])), kind, text(x[0]), false)
      if (kind === 'synonym') {
        // one, two or three parts: a name with a server before it is not an object of this server
        const names = typeof x[2] === 'string' ? nameParts(x[2]) : null
        const targetKind = CODE_KIND[text(x[4]).trim()]
        let target: ObjectRef | null = null
        if (names !== null && names.length <= 3 && targetKind !== undefined && targetKind !== 'synonym') {
          const [name, targetSchema = schema, database = p.db] = [...names].reverse() as [string, ...string[]]
          const base =
            database === p.db ? dbRef : { server: nsRef.server, path: [{ kind: 'database', name: database }] }
          target = refChild(refChild(base, 'schema', targetSchema), targetKind, name)
        }
        n.target = target
        if (target !== null && CONTAINER_KINDS.includes(targetKind as string)) n.features = ['browse']
      }
      if (facts) {
        const f: NodeFacts = { comment: orNull(x[6]) }
        if (kind === 'table') f.rows = x[5] == null ? null : Number(x[5])
        n.facts = f
      }
      return n
    })
  }

  /** One heading per kind that has objects, with how many. */
  async function headings(s: Session, nsRef: ObjectRef, req: ChildrenRequest): Promise<TreeNode[]> {
    const { p, from } = objectsOf(s, nsRef, req.kinds)
    if (from === null) return []
    const rows = await ms(s).rows(
      `SELECT x.code, CONVERT(nvarchar(20), COUNT(*)) FROM ${from}${
        req.search !== undefined && req.search !== '' ? ' WHERE CHARINDEX(@p1, x.name) > 0' : ''
      } GROUP BY x.code`,
      req.search !== undefined && req.search !== '' ? [p.schema as string, req.search] : [p.schema as string],
      'object counts',
    )
    const counts = new Map<string, number>()
    for (const r of rows) {
      const kind = CODE_KIND[text(r[0])]
      if (kind !== undefined) counts.set(kind, (counts.get(kind) ?? 0) + Number(r[1]))
    }
    return SCHEMA_KINDS.filter((k) => (counts.get(k) ?? 0) > 0)
      .slice(Math.max(0, req.pos), Math.max(0, req.pos) + Math.max(1, req.limit))
      .map((kind) => ({
        ref: nsRef,
        kind: 'group',
        label: LABELS[kind] ?? kind,
        icon: 'group',
        hasChildren: true,
        features: [],
        group: { kinds: [kind], count: counts.get(kind) as number },
      }))
  }

  async function databases(s: Session, server: number, req: ChildrenRequest, search: string | null) {
    const facts = req.facts === true
    const rows = await ms(s).rows(
      `SELECT d.name, ${facts ? 'd.collation_name, SUSER_SNAME(d.owner_sid)' : 'NULL, NULL'}
         FROM sys.databases d
        WHERE HAS_DBACCESS(d.name) = 1${search === null ? '' : ' AND CHARINDEX(@p0, d.name) > 0'}
        ORDER BY d.name ${page(req)}`,
      search === null ? [] : [search],
      'databases',
    )
    return rows.map((x) => {
      const n = node({ server, path: [{ kind: 'database', name: text(x[0]) }] }, 'database', text(x[0]), true)
      if (facts) n.facts = { collation: orNull(x[1]), owner: orNull(x[2]) }
      return n
    })
  }

  /** The schemas of a database, then the triggers on the database itself. */
  async function inDatabase(s: Session, parent: ObjectRef, req: ChildrenRequest, search: string | null) {
    const p = parts(parent)
    const db = quoteName(p.db)
    const want = (kind: string) => req.kinds === undefined || req.kinds.includes(kind)
    const sources: string[] = []
    if (want('schema')) {
      // the schemas of the fixed database roles (db_owner, …) hold nothing and cannot
      const system = showSystem(s) ? '' : " AND sc.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')"
      sources.push(
        `SELECT sc.name, 0 AS rank FROM ${db}.sys.schemas sc WHERE (sc.schema_id < 16384 OR sc.schema_id > 16399)${system}`,
      )
    }
    if (want('trigger'))
      sources.push(
        `SELECT tr.name, 1 AS rank FROM ${db}.sys.triggers tr WHERE tr.parent_class = 0 AND tr.is_ms_shipped = 0`,
      )
    if (sources.length === 0) return []
    const rows = await ms(s).rows(
      `SELECT x.name, CONVERT(nvarchar(1), x.rank) FROM (${sources.join(' UNION ALL ')}) x${
        search === null ? '' : ' WHERE CHARINDEX(@p0, x.name) > 0'
      } ORDER BY x.rank, x.name ${page(req)}`,
      search === null ? [] : [search],
      'schemas',
    )
    return rows.map((x) =>
      x[1] === '0'
        ? node(refChild(parent, 'schema', text(x[0])), 'schema', text(x[0]), true)
        : node(refChild(parent, 'trigger', text(x[0])), 'trigger', text(x[0]), false),
    )
  }

  async function exists(s: Session, r: ObjectRef): Promise<boolean> {
    if (r.path.length === 0) return true
    const [d, second, third, ...rest] = r.path
    if (d === undefined || d.kind !== 'database' || rest.length > 0) return false
    const [dbRow] = await ms(s).rows('SELECT CONVERT(nvarchar(20), DB_ID(@p0))', [d.name], 'database id')
    if (dbRow?.[0] == null) return false
    if (second === undefined) return true
    const db = quoteName(d.name)
    const one = async (sql: string, params: string[]) => (await ms(s).rows(sql, params, 'exists')).length > 0
    if (second.kind === 'trigger' && third === undefined)
      return one(`SELECT 1 FROM ${db}.sys.triggers WHERE parent_class = 0 AND name = @p0`, [second.name])
    if (second.kind !== 'schema') return false
    if (third === undefined) return one(`SELECT 1 FROM ${db}.sys.schemas WHERE name = @p0`, [second.name])
    if (third.kind === 'type') {
      return one(
        `SELECT 1 FROM ${db}.sys.types t JOIN ${db}.sys.schemas sc ON sc.schema_id = t.schema_id
          WHERE sc.name = @p0 AND t.name = @p1 AND t.is_user_defined = 1`,
        [second.name, third.name],
      )
    }
    return (await objectOf(s, r)) !== null
  }

  return {
    async children(s, parent, req) {
      if (req.kinds !== undefined && req.kinds.length === 0) return []
      const search = req.search !== undefined && req.search !== '' ? req.search : null
      if (parent === null || parent.path.length === 0) {
        if (req.kinds !== undefined && !req.kinds.includes('database')) return []
        return databases(s, parent?.server ?? s.server.index, req, search)
      }
      const p = parts(parent)
      if (p.schema === null) return p.kind === null ? inDatabase(s, parent, req, search) : []
      if (p.name !== null) return []
      if (req.grouped === true && (req.kinds === undefined || req.kinds.length > 1))
        return headings(s, parent, req)
      return objects(s, parent, {
        ...req,
        ...(search === null ? { search: undefined } : { search }),
      } as ListOptions)
    },

    exists,

    async resolveContainer(s, namespace, name) {
      const p = parts(namespace)
      if (p.schema === null || p.name !== null) return null
      const db = quoteName(p.db)
      const row = await ms(s).row(
        `SELECT o.name, o.type FROM ${db}.sys.all_objects o JOIN ${db}.sys.schemas sc ON sc.schema_id = o.schema_id
          WHERE sc.name = @p0 AND o.name = @p1 AND o.type IN ('U', 'V')`,
        [p.schema, name],
        'container',
      )
      if (row === undefined) return null
      return refChild(namespace, CODE_KIND[text(row[1]).trim()] ?? 'table', text(row[0]))
    },

    async describe(s, r) {
      const pl = await tablePlan(s, r)
      const self = parts(r)
      const db = quoteName(self.db)
      const fk = await ms(s).rows(
        `SELECT fk.name, pc.name, rs.name, ro.name, rc.name, fk.update_referential_action_desc, fk.delete_referential_action_desc,
                ps.name, po.name, CONVERT(nvarchar(20), fk.object_id), CONVERT(nvarchar(1), fk.is_disabled),
                CONVERT(nvarchar(1), fk.is_not_trusted)
           FROM ${db}.sys.foreign_keys fk
           JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
           JOIN ${db}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
           JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
           JOIN ${db}.sys.objects ro ON ro.object_id = fk.referenced_object_id
           JOIN ${db}.sys.schemas rs ON rs.schema_id = ro.schema_id
           JOIN ${db}.sys.objects po ON po.object_id = fk.parent_object_id
           JOIN ${db}.sys.schemas ps ON ps.schema_id = po.schema_id
          WHERE fk.parent_object_id = @p0 OR fk.referenced_object_id = @p0
          ORDER BY fk.name, fk.object_id, fkc.constraint_column_id`,
        [pl.objectId],
        'references',
      )
      const dbRef: ObjectRef = { server: r.server, path: r.path.slice(0, 1) }
      const tableRef = (schema: string, name: string) =>
        refChild(refChild(dbRef, 'schema', schema), 'table', name)
      const relations = new Map<string, { rel: RelationDescription; outgoing: boolean; incoming: boolean }>()
      const action = (a: Cell | undefined) => text(a).replace(/_/g, ' ')
      for (const x of fk) {
        const id = text(x[9])
        const entry = relations.get(id) ?? {
          rel: {
            name: text(x[0]),
            fields: [],
            target: tableRef(text(x[2]), text(x[3])),
            targetFields: [],
            onUpdate: action(x[5]),
            onDelete: action(x[6]),
            // SQL Server checks a reference with each statement and has no deferred form
            deferrable: null,
            source: tableRef(text(x[7]), text(x[8])),
            native: { disabled: x[10] === '1', notTrusted: x[11] === '1' },
          },
          outgoing: text(x[7]) === self.schema && text(x[8]) === self.name,
          incoming: text(x[2]) === self.schema && text(x[3]) === self.name,
        }
        entry.rel.fields.push([text(x[1])])
        entry.rel.targetFields.push([text(x[4])])
        relations.set(id, entry)
      }
      const indexRows = await ms(s).rows(
        `SELECT i.name, CONVERT(nvarchar(10), i.index_id), i.type_desc, CONVERT(nvarchar(1), i.is_unique),
                CONVERT(nvarchar(1), i.is_primary_key), CONVERT(nvarchar(1), i.is_unique_constraint),
                CONVERT(nvarchar(1), i.is_disabled), i.filter_definition, c.name,
                CONVERT(nvarchar(1), ic.is_included_column), CONVERT(nvarchar(1), ic.is_descending_key)
           FROM ${db}.sys.indexes i
           LEFT JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
           LEFT JOIN ${db}.sys.all_columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
          WHERE i.object_id = @p0 AND i.index_id > 0 AND i.is_hypothetical = 0
          ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
        [pl.objectId],
        'indexes',
      )
      const indexes = new Map<
        string,
        IndexDescription & { native: { included: string[]; descending: string[] } }
      >()
      for (const x of indexRows) {
        const id = text(x[1])
        const index = indexes.get(id) ?? {
          name: text(x[0]),
          unique: x[3] === '1',
          method: text(x[2]).toLowerCase().replace(/_/g, ' '),
          fields: [],
          native: {
            primaryKey: x[4] === '1',
            uniqueConstraint: x[5] === '1',
            disabled: x[6] === '1',
            filter: orNull(x[7]),
            included: [] as string[],
            descending: [] as string[],
          },
        }
        if (typeof x[8] === 'string') {
          if (x[9] === '1') index.native.included.push(x[8])
          else {
            index.fields.push([x[8]])
            if (x[10] === '1') index.native.descending.push(x[8])
          }
        }
        indexes.set(id, index)
      }
      const checks = await ms(s).rows(
        `SELECT name, definition FROM ${db}.sys.check_constraints WHERE parent_object_id = @p0 ORDER BY name`,
        [pl.objectId],
        'checks',
      )
      const [est] = await ms(s).rows(
        `SELECT CONVERT(nvarchar(20), SUM(rows)) FROM ${db}.sys.partitions WHERE object_id = @p0 AND index_id IN (0, 1)`,
        [pl.objectId],
        'estimate',
      )
      const triggers = await ms(s).rows(
        `SELECT t.name, CONVERT(nvarchar(1), t.is_instead_of_trigger), CONVERT(nvarchar(1), t.is_disabled), m.definition,
                STUFF((SELECT ',' + LOWER(te.type_desc) FROM ${db}.sys.trigger_events te
                        WHERE te.object_id = t.object_id ORDER BY te.type FOR XML PATH('')), 1, 1, '')
           FROM ${db}.sys.triggers t LEFT JOIN ${db}.sys.sql_modules m ON m.object_id = t.object_id
          WHERE t.parent_id = @p0 AND t.parent_class = 1 ORDER BY t.name`,
        [pl.objectId],
        'triggers',
      )
      const [comment] = await ms(s).rows(
        `SELECT CONVERT(nvarchar(max), value) FROM ${db}.sys.extended_properties
          WHERE class = 1 AND major_id = @p0 AND minor_id = 0 AND name = 'MS_Description'`,
        [pl.objectId],
        'comment',
      )
      // what this login may write: a table of a database that takes writes. A view's records have
      // no identity the data port could address, so a view is browsed only.
      const features = ['browse']
      const p = parts(r)
      const securable =
        p.db === ms(s).database
          ? `${quoteName(p.schema as string)}.${quoteName(p.name as string)}`
          : `${db}.${quoteName(p.schema as string)}.${quoteName(p.name as string)}`
      if (pl.kind === 'table') {
        const [may] = await ms(s).rows(
          `SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(@p0, 'OBJECT', 'INSERT'), 0)),
                  CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(@p0, 'OBJECT', 'UPDATE'), 0)),
                  CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(@p0, 'OBJECT', 'DELETE'), 0)),
                  CONVERT(nvarchar(60), DATABASEPROPERTYEX(@p1, 'Updateability'))`,
          [securable, p.db],
          'permissions',
        )
        if (may !== undefined && may[3] !== 'READ_ONLY') {
          if (may[0] === '1') features.push('insert')
          if (may[1] === '1') features.push('update')
          if (may[2] === '1') features.push('delete')
        }
      }
      // what the forms of the ddl port may do to it: the server's ALTER permission on the object
      const [alter] = await ms(s).rows(
        `SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(@p0, 'OBJECT', 'ALTER'), 0))`,
        [securable],
        'permissions',
      )
      if (alter?.[0] === '1') features.push('alter', 'rename', 'drop', 'comment')
      const description: ContainerDescription = {
        ref: r,
        kind: pl.kind,
        provenance: 'declared',
        comment: orNull(comment?.[0]),
        fields: pl.columns.map(fieldOf),
        keys: pl.keys.map((k) => ({ name: k.name, primary: k.primary, fields: k.columns.map((c) => [c]) })),
        indexes: [...indexes.values()],
        relations: [...relations.values()].filter((x) => x.outgoing).map((x) => x.rel),
        referencedBy: [...relations.values()].filter((x) => x.incoming).map((x) => x.rel),
        checks: checks.map((c) => ({ name: text(c[0]), expression: text(c[1]) })),
        rowEstimate: est?.[0] == null ? null : { value: Number(est[0]), quality: 'estimated' },
        features,
        triggers: triggers.map((t) => ({
          name: text(t[0]),
          timing: t[1] === '1' ? 'instead of' : 'after',
          events: text(t[4])
            .split(',')
            .filter((e) => e !== ''),
          // a trigger runs once per statement; `inserted` and `deleted` hold all its rows
          forEachRow: false,
          enabled: t[2] !== '1',
          routine: null,
          definition: orNull(t[3]),
          comment: null,
        })),
        partitioning: null,
      }
      return description
    },

    async search(s, scope, req) {
      // in a schema, or in every schema of a database: the result's refs say where each one is
      return objects(
        s,
        { server: scope.server, path: scope.path.slice(0, 2) },
        {
          ...(req.kinds !== undefined ? { kinds: req.kinds } : {}),
          search: req.text,
          pos: req.pos ?? 0,
          limit: req.limit,
        },
      )
    },

    async completion(s, scope): Promise<CompletionSchema> {
      if (scope.path.length === 0) return { containers: [], words: [] }
      const p = parts(scope)
      const db = quoteName(p.db)
      const dbRef: ObjectRef = { server: scope.server, path: scope.path.slice(0, 1) }
      // of one schema, or of every schema of the database that is not the system's: a console at
      // the database writes `schema.name`
      const rows = await ms(s).rows(
        `SELECT TOP (20000) o.name, o.type, c.name, sc.name
           FROM ${db}.sys.all_objects o
           JOIN ${db}.sys.schemas sc ON sc.schema_id = o.schema_id
           JOIN ${db}.sys.all_columns c ON c.object_id = o.object_id
          WHERE o.type IN ('U', 'V')
            AND ((@p0 IS NOT NULL AND sc.name = @p0) OR (@p0 IS NULL AND o.is_ms_shipped = 0))
          ORDER BY sc.name, o.name, o.object_id, c.column_id`,
        [p.schema],
        'completion',
      )
      const out = new Map<string, CompletionSchema['containers'][number]>()
      for (const x of rows) {
        const kind = CODE_KIND[text(x[1]).trim()] ?? 'table'
        const schema = text(x[3])
        const key = `${schema}\u0000${kind}\u0000${text(x[0])}`
        const entry = out.get(key) ?? {
          ref: refChild(refChild(dbRef, 'schema', schema), kind, text(x[0])),
          kind,
          fields: [],
        }
        entry.fields.push(text(x[2]))
        out.set(key, entry)
      }
      return { containers: [...out.values()], words: [] }
    },
  }
}
