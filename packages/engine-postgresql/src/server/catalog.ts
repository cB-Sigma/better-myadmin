import {
  type CheckDescription,
  type ChildrenRequest,
  type CompletionSchema,
  type ContainerDescription,
  type FieldDescription,
  type IndexDescription,
  type KeyDescription,
  type NodeFacts,
  type ObjectRef,
  type PartitioningDescription,
  type RelationDescription,
  type ScopeSummary,
  type SearchRequest,
  type TreeIcon,
  type TreeNode,
  type TriggerDescription,
  ref,
  refChild,
} from '@bettermyadmin/engine-api'
import type { Catalog, Session } from '@bettermyadmin/engine-api/server'
import { PG_CONTAINER_KINDS } from '../descriptor/index.ts'
import { likeEscape } from '../like.ts'
import { GROUP_KIND, databaseGroups, schemaGroups as moreSchemaGroups } from './catalog-more.ts'
import { serverSettings } from './connector.ts'
import { PgEngineError } from './errors.ts'
import { type PgSession, RELKIND_KIND, pg } from './session.ts'
import { qualifiedTypeName, repOfOid, typeRefMember } from './types.ts'
import { atLeast, major } from './version.ts'

const t = (v: string | null | undefined): boolean => v === 't'
const json = <T>(v: string | null | undefined, fallback: T): T =>
  v == null ? fallback : (JSON.parse(v) as T)

/** Schemas that belong to the system: hidden from the tree unless `show_system_schemas` is on. */
export const SYSTEM_SCHEMA = `(n.nspname OPERATOR(pg_catalog.~) '^pg_' OR n.nspname = 'information_schema')`

/** A reference taken apart, after checking that it is addressed to this session's server and database. */
export interface PgAddress {
  database: string | null
  schema: string | null
  /** The object below the schema, if any. */
  kind: string | null
  name: string | null
  /** A part of that object (column, index, trigger), if any. */
  subKind: string | null
  subName: string | null
}

export function address(s: PgSession, r: ObjectRef): PgAddress {
  if (r.server !== s.serverIndex) throw new PgEngineError('other', 'The reference belongs to another server')
  const [db, schema, obj, sub, ...rest] = r.path
  if (
    (db !== undefined && db.kind !== 'database') ||
    (schema !== undefined && schema.kind !== 'schema') ||
    rest.length > 0
  ) {
    throw new PgEngineError('other', 'A PostgreSQL object is addressed as database, schema, object')
  }
  if (db !== undefined && db.name !== s.database) {
    throw new PgEngineError(
      'other',
      `This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`,
    )
  }
  return {
    database: db?.name ?? null,
    schema: schema?.name ?? null,
    kind: obj?.kind ?? null,
    name: obj?.name ?? null,
    subKind: sub?.kind ?? null,
    subName: sub?.name ?? null,
  }
}

export interface RelationId {
  oid: string
  relkind: string
  schema: string
  name: string
}

/** The relation a reference names; throws `not-found` when there is none of that kind. */
export async function relation(s: PgSession, r: ObjectRef): Promise<RelationId> {
  const a = address(s, r)
  if (a.schema === null || a.name === null || a.kind === null) {
    throw new PgEngineError('other', 'The reference does not name a relation')
  }
  const row = await s.row(
    `SELECT c.oid, c.relkind
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name`,
    [a.schema, a.name],
    'relation',
  )
  if (row === null || RELKIND_KIND[row[1] as string] !== a.kind) {
    throw new PgEngineError('not-found', `There is no ${a.kind} "${a.schema}"."${a.name}"`, {
      sqlState: '42P01',
    })
  }
  return { oid: row[0] as string, relkind: row[1] as string, schema: a.schema, name: a.name }
}

const ICONS: Record<string, TreeIcon> = {
  database: 'database',
  schema: 'schema',
  table: 'table',
  view: 'view',
  matview: 'matview',
  'foreign-table': 'foreign-table',
  sequence: 'sequence',
  function: 'function',
  procedure: 'procedure',
  type: 'type',
  column: 'column',
  index: 'index',
  trigger: 'trigger',
  group: 'group',
}

/** The headings of a schema's objects, in the order of the tree. */
const GROUPS: readonly (readonly [kind: string, label: string])[] = [
  ['table', 'Tables'],
  ['view', 'Views'],
  ['matview', 'Materialized views'],
  ['foreign-table', 'Foreign tables'],
  ['sequence', 'Sequences'],
  ['function', 'Functions'],
  ['procedure', 'Procedures'],
  ['type', 'Types'],
]

const like = (text: string | undefined): string | null =>
  text === undefined || text === '' ? null : `%${likeEscape(text)}%`
const kindsParam = (kinds: readonly string[] | undefined): string | null =>
  kinds === undefined ? null : JSON.stringify(kinds)

/** Objects of a schema: relations (partitions are listed under their parent), routines and types. */
const SCHEMA_OBJECTS = `
SELECT * FROM (
  SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview'
                        WHEN 'f' THEN 'foreign-table' ELSE 'sequence' END AS kind,
         c.relname::pg_catalog.text AS name,
         CASE c.relkind WHEN 'r' THEN 1 WHEN 'p' THEN 1 WHEN 'v' THEN 2 WHEN 'm' THEN 3 WHEN 'f' THEN 4 ELSE 5 END AS ord,
         c.relkind = 'p' AS has_children,
         pg_catalog.has_table_privilege(c.oid, 'SELECT') AS can_select,
         pg_catalog.pg_has_role(c.relowner, 'USAGE') AS owned,
         CASE WHEN c.relkind = 'p' THEN 'partitioned' WHEN c.relpersistence = 'u' THEN 'unlogged'
              WHEN c.relpersistence = 't' THEN 'temporary' END AS badge,
         n.nspname::pg_catalog.text AS schema,
         (SELECT e.extname::pg_catalog.text FROM pg_catalog.pg_depend x
            JOIN pg_catalog.pg_extension e ON e.oid = x.refobjid
           WHERE x.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND x.objid = c.oid AND x.deptype = 'e'
             AND x.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass LIMIT 1) AS extension,
         c.oid AS oid, 'pg_class'::pg_catalog.text AS cat, pg_catalog.pg_get_userbyid(c.relowner) AS owner
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND NOT c.relispartition
  UNION ALL
  SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END,
         p.proname::pg_catalog.text || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')',
         CASE p.prokind WHEN 'p' THEN 7 ELSE 6 END, false, pg_catalog.has_function_privilege(p.oid, 'EXECUTE'),
         pg_catalog.pg_has_role(p.proowner, 'USAGE'),
         CASE p.prokind WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' END, n.nspname::pg_catalog.text,
         (SELECT e.extname::pg_catalog.text FROM pg_catalog.pg_depend x
            JOIN pg_catalog.pg_extension e ON e.oid = x.refobjid
           WHERE x.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND x.objid = p.oid AND x.deptype = 'e'
             AND x.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass LIMIT 1),
         p.oid, 'pg_proc', pg_catalog.pg_get_userbyid(p.proowner)
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   -- not the functions a type brings with it (the constructors of a range type)
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
                      WHERE dep.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND dep.objid = p.oid
                        AND dep.deptype = 'i')
  UNION ALL
  SELECT 'type', ty.typname::pg_catalog.text, 8, false, true, pg_catalog.pg_has_role(ty.typowner, 'USAGE'),
         CASE ty.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range' ELSE 'composite' END,
         n.nspname::pg_catalog.text,
         (SELECT e.extname::pg_catalog.text FROM pg_catalog.pg_depend x
            JOIN pg_catalog.pg_extension e ON e.oid = x.refobjid
           WHERE x.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND x.objid = ty.oid AND x.deptype = 'e'
             AND x.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass LIMIT 1),
         ty.oid, 'pg_type', pg_catalog.pg_get_userbyid(ty.typowner)
    FROM pg_catalog.pg_type ty JOIN pg_catalog.pg_namespace n ON n.oid = ty.typnamespace
   WHERE ty.typtype IN ('e', 'd', 'r')
      OR (ty.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = ty.typrelid AND c.relkind = 'c'))
) o`

/**
 * 't' when the listings show every object ('show_inaccessible'), 'f' when they show what the
 * signed-in role can use: the server's own privilege functions decide, which know about owners,
 * memberships and superusers.
 */
const every = (s: PgSession): string => (s.server.show_inaccessible === true ? 't' : 'f')

const REL_USABLE = (oid: string) =>
  `(pg_catalog.has_table_privilege(${oid}, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
    OR pg_catalog.has_any_column_privilege(${oid}, 'SELECT, INSERT, UPDATE, REFERENCES'))`
/**
 * Whether the signed-in role can use a row of SCHEMA_OBJECTS (or of PARTITIONS): a condition.
 *
 * It is a scalar sub-select on purpose. The planner leaves one where it is written, so the
 * privileges are asked of the rows the other conditions (the schema, the kind, the name searched
 * for) left over, and the listing is planned as it is without the filter. Written as a plain
 * condition it moves down into the scans of the catalogues, is asked of every relation, routine and
 * type of the database before anything else, and changes the plan for the worse (measured on 200
 * schemas of 100 tables: a search of the database took five times as long).
 */
const usable = (o: string) => `(SELECT pg_catalog.has_schema_privilege(${o}.schema, 'USAGE') AND CASE
    WHEN ${o}.cat = 'pg_proc' THEN pg_catalog.has_function_privilege(${o}.oid, 'EXECUTE')
    WHEN ${o}.cat = 'pg_type' THEN pg_catalog.has_type_privilege(${o}.oid, 'USAGE')
    WHEN ${o}.kind = 'sequence' THEN pg_catalog.has_sequence_privilege(${o}.oid, 'USAGE, SELECT, UPDATE')
    ELSE ${REL_USABLE(`${o}.oid`)} END)`

interface ObjRow {
  kind: string
  name: string
  hasChildren: boolean
  canUse: boolean
  owned: boolean
  badge: string | null
  schema: string
  /** The extension the object is a member of: it is dropped and altered with the extension only. */
  extension: string | null
  owner: string | null
  facts?: NodeFacts
}

/** Partitions, which the list of a schema leaves to their parent: in the shape of SCHEMA_OBJECTS. */
const PARTITIONS = `
  SELECT 'table', c.relname::pg_catalog.text, 1, c.relkind = 'p', pg_catalog.has_table_privilege(c.oid, 'SELECT'),
         pg_catalog.pg_has_role(c.relowner, 'USAGE'), 'partition', n.nspname::pg_catalog.text,
         NULL::pg_catalog.text, c.oid, 'pg_class'::pg_catalog.text, pg_catalog.pg_get_userbyid(c.relowner)
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relispartition AND c.relkind IN ('r', 'p', 'f')`

/** Comment, row estimate and size of a row of SCHEMA_OBJECTS: three more columns. */
const objectFacts = (o: string) => `
  pg_catalog.obj_description(${o}.oid, ${o}.cat),
  (SELECT CASE WHEN c.relkind IN ('r', 'p', 'm') AND c.reltuples >= 0 THEN c.reltuples::pg_catalog.int8 END
     FROM pg_catalog.pg_class c WHERE ${o}.cat = 'pg_class' AND c.oid = ${o}.oid),
  CASE WHEN ${o}.kind IN ('table', 'matview') AND ${o}.can_select THEN pg_catalog.pg_total_relation_size(${o}.oid) END`
const objFacts = (r: (string | null)[], at: number): NodeFacts => ({
  owner: r[11] ?? null,
  comment: r[at] ?? null,
  ...((PG_CONTAINER_KINDS as readonly string[]).includes(r[0] as string)
    ? { rows: r[at + 1] == null ? null : Number(r[at + 1]), bytes: r[at + 2] ?? null }
    : {}),
})
const objRow = (r: (string | null)[]): ObjRow => ({
  kind: r[0] as string,
  name: r[1] as string,
  hasChildren: t(r[3]),
  canUse: t(r[4]),
  owned: t(r[5]),
  badge: r[6] ?? null,
  schema: r[7] as string,
  extension: r[8] ?? null,
  owner: r[11] ?? null,
})

function objNode(s: PgSession, o: ObjRow, page?: TreeNode['page']): TreeNode {
  const features: string[] = []
  const browsable = (PG_CONTAINER_KINDS as readonly string[]).includes(o.kind)
  if (browsable && o.canUse) features.push('browse')
  if ((o.kind === 'function' || o.kind === 'procedure') && o.canUse) features.push('execute')
  if (o.extension !== null) features.push('extension-member')
  else if (o.owned) features.push('alter', 'rename', 'drop', 'comment')
  const badges = [
    ...(o.badge !== null ? [{ text: o.badge }] : []),
    ...(o.extension !== null ? [{ text: 'extension', title: o.extension }] : []),
  ]
  return {
    ref: ref(s.serverIndex, ['database', s.database], ['schema', o.schema], [o.kind, o.name]),
    kind: o.kind,
    label: o.name,
    icon: ICONS[o.kind] ?? 'object',
    hasChildren: o.kind === 'table' || o.hasChildren,
    features,
    ...(badges.length > 0 ? { badges } : {}),
    ...(page ? { page } : {}),
    ...(o.facts !== undefined ? { facts: o.facts } : {}),
  }
}

/** Owner, encoding, collation, comment and size of a database: five more columns. */
const DATABASE_FACTS = `
  pg_catalog.pg_get_userbyid(d.datdba), pg_catalog.pg_encoding_to_char(d.encoding), d.datcollate,
  pg_catalog.shobj_description(d.oid, 'pg_database'),
  CASE WHEN d.datallowconn AND pg_catalog.has_database_privilege(d.oid, 'CONNECT')
       THEN pg_catalog.pg_database_size(d.oid) END`
const databaseFacts = (r: (string | null)[], at: number): NodeFacts => ({
  owner: r[at] ?? null,
  encoding: r[at + 1] ?? null,
  collation: r[at + 2] ?? null,
  comment: r[at + 3] ?? null,
  bytes: r[at + 4] ?? null,
})

async function databases(s: PgSession, req: ChildrenRequest): Promise<TreeNode[]> {
  // templates and databases that refuse connections only when asked for by kind
  const all = req.kinds?.includes('template') === true
  const rows = await s.rows(
    `SELECT d.datname, d.datistemplate, d.datallowconn,
            pg_catalog.has_database_privilege(d.oid, 'CONNECT'),
            pg_catalog.pg_has_role(d.datdba, 'USAGE'),
            pg_catalog.count(*) OVER ()${req.facts === true ? `, ${DATABASE_FACTS}` : ''}
       FROM pg_catalog.pg_database d
      WHERE ($1::pg_catalog.bool OR (d.datallowconn AND NOT d.datistemplate))
        AND ($2::pg_catalog.text IS NULL OR d.datname ILIKE $2)
        AND ($5::pg_catalog.bool OR pg_catalog.has_database_privilege(d.oid, 'CONNECT'))
      ORDER BY d.datname LIMIT $3 OFFSET $4`,
    [all ? 't' : 'f', like(req.search), String(req.limit), String(req.pos), every(s)],
    'databases',
  )
  return rows.map((r) => {
    const connectable = t(r[2]) && t(r[3])
    const badges = [
      ...(t(r[1]) ? [{ text: 'template' }] : []),
      ...(!connectable ? [{ text: 'no access', title: 'This role cannot connect to the database' }] : []),
    ]
    return {
      ref: ref(s.serverIndex, ['database', r[0] as string]),
      kind: 'database',
      label: r[0] as string,
      icon: ICONS.database as string,
      hasChildren: connectable,
      features: [
        ...(connectable ? ['open'] : []),
        ...(t(r[4]) ? ['alter', 'rename', 'drop', 'comment'] : []),
        'create-child:schema',
      ],
      ...(badges.length > 0 ? { badges } : {}),
      page: { pos: req.pos, total: Number(r[5]) },
      ...(req.facts === true ? { facts: databaseFacts(r, 6) } : {}),
    }
  })
}

async function schemas(
  s: PgSession,
  parent: ObjectRef,
  req: ChildrenRequest & { comments?: boolean },
): Promise<TreeNode[]> {
  const system = serverSettings(s.server).showSystemSchemas || req.kinds?.includes('system-schema') === true
  const rows = await s.rows(
    `SELECT n.nspname, pg_catalog.pg_has_role(n.nspowner, 'USAGE'),
            pg_catalog.has_schema_privilege(n.oid, 'CREATE'), pg_catalog.has_schema_privilege(n.oid, 'USAGE'),
            ${SYSTEM_SCHEMA}, pg_catalog.count(*) OVER (),
            pg_catalog.pg_get_userbyid(n.nspowner), pg_catalog.obj_description(n.oid, 'pg_namespace'),
            $2::pg_catalog.text IS NULL OR n.nspname ILIKE $2
       FROM pg_catalog.pg_namespace n
      WHERE ($1::pg_catalog.bool OR NOT ${SYSTEM_SCHEMA})
        AND ($2::pg_catalog.text IS NULL OR n.nspname ILIKE $2
             OR ($5::pg_catalog.bool AND pg_catalog.obj_description(n.oid, 'pg_namespace') ILIKE $2))
        AND ($6::pg_catalog.bool OR pg_catalog.has_schema_privilege(n.oid, 'USAGE'))
      ORDER BY ${SYSTEM_SCHEMA}, n.nspname LIMIT $3 OFFSET $4`,
    [
      system ? 't' : 'f',
      like(req.search),
      String(req.limit),
      String(req.pos),
      req.comments === true ? 't' : 'f',
      every(s),
    ],
    'schemas',
  )
  // what lies in the database beside its schemas (foreign servers, publications, casts of its own,
  // …) follows the last schema, one node per kind that has any (./catalog-more.ts). A page that
  // ends the schemas carries them; the total counts them from the first page on.
  const groups = await databaseGroups(s, parent, req)
  const schemaTotal = rows.length > 0 ? Number(rows[0]?.[5]) : req.pos
  const last = req.pos + rows.length >= schemaTotal
  const total = schemaTotal + groups.length
  const nodes: TreeNode[] = rows.map((r) => ({
    ref: ref(s.serverIndex, ['database', s.database], ['schema', r[0] as string]),
    kind: 'schema',
    label: r[0] as string,
    icon: ICONS.schema as string,
    hasChildren: t(r[3]),
    features: [
      ...(t(r[1]) ? ['alter', 'rename', 'drop', 'comment'] : []),
      ...(t(r[2])
        ? [
            'create-child:table',
            'create-child:view',
            'create-child:sequence',
            'create-child:function',
            'create-child:type',
          ]
        : []),
    ],
    ...(t(r[4]) ? { badges: [{ text: 'system' }] } : {}),
    page: { pos: req.pos, total },
    ...(req.facts === true || req.comments === true
      ? { facts: { owner: r[6] ?? null, comment: r[7] ?? null } }
      : {}),
    ...(t(r[8]) ? {} : { match: 'comment' as const }),
  }))
  return last ? [...nodes, ...groups.map((g) => ({ ...g, page: { pos: req.pos, total } }))] : nodes
}

async function schemaObjects(
  s: PgSession,
  parent: ObjectRef,
  schema: string,
  req: ChildrenRequest,
): Promise<TreeNode[]> {
  if (req.grouped === true) {
    // the kinds few schemas have are one more heading, shown only where there are any; below it,
    // one node per kind (./catalog-more.ts)
    const more = await moreSchemaGroups(s, parent, schema, req)
    const headings = await schemaGroups(s, schema, req)
    if (more.length === 0) return headings
    return [
      ...headings,
      {
        ref: parent,
        kind: 'group',
        label: 'More objects',
        icon: ICONS.group as string,
        hasChildren: true,
        features: [],
        group: { kinds: [GROUP_KIND], count: more.length },
      },
    ]
  }
  const rows = await s.rows(
    `SELECT x.*${req.facts === true ? `, ${objectFacts('x')}` : ''} FROM (
       SELECT o.*, pg_catalog.count(*) OVER () AS total FROM (${SCHEMA_OBJECTS}) o
        WHERE o.schema = $1::pg_catalog.text
          AND ($2::pg_catalog.text IS NULL OR o.kind IN (SELECT pg_catalog.json_array_elements_text($2::pg_catalog.json)))
          AND ($3::pg_catalog.text IS NULL OR o.name ILIKE $3)
          AND ($6::pg_catalog.bool OR ${usable('o')})
        ORDER BY o.ord, o.name LIMIT $4 OFFSET $5) x
      ORDER BY x.ord, x.name`,
    [schema, kindsParam(req.kinds), like(req.search), String(req.limit), String(req.pos), every(s)],
    'schema objects',
  )
  // the kinds few schemas have come last, one node per kind that has any (./catalog-more.ts): the
  // page that ends the objects carries them, and the total counts them from the first page on
  const groups = await moreSchemaGroups(s, parent, schema, req)
  const objects = rows.length > 0 ? Number(rows[0]?.[12]) : req.pos
  const page = { pos: req.pos, total: objects + groups.length }
  const nodes = rows.map((r) =>
    objNode(s, { ...objRow(r), ...(req.facts === true ? { facts: objFacts(r, 13) } : {}) }, page),
  )
  return req.pos + rows.length >= objects ? [...nodes, ...groups.map((g) => ({ ...g, page }))] : nodes
}

/** One heading per kind of object a schema holds, with the number of objects under it. */
async function schemaGroups(s: PgSession, schema: string, req: ChildrenRequest): Promise<TreeNode[]> {
  const rows = await s.rows(
    `SELECT o.kind, pg_catalog.count(*) FROM (${SCHEMA_OBJECTS}) o
      WHERE o.schema = $1::pg_catalog.text AND ($2::pg_catalog.text IS NULL OR o.name ILIKE $2)
        AND ($3::pg_catalog.bool OR ${usable('o')})
      GROUP BY o.kind`,
    [schema, like(req.search), every(s)],
    'schema groups',
  )
  const counts = new Map(rows.map((r) => [r[0] as string, Number(r[1])]))
  const parent = ref(s.serverIndex, ['database', s.database], ['schema', schema])
  return GROUPS.filter(([kind]) => req.kinds === undefined || req.kinds.includes(kind)).map(
    ([kind, label]): TreeNode => {
      const count = counts.get(kind) ?? 0
      return {
        ref: parent,
        kind: 'group',
        label,
        icon: ICONS.group as string,
        hasChildren: count > 0,
        features: [],
        group: { kinds: [kind], count },
      }
    },
  )
}

async function relationChildren(s: PgSession, parent: ObjectRef, req: ChildrenRequest): Promise<TreeNode[]> {
  const rel = await relation(s, parent)
  const want = (kind: string) => req.kinds === undefined || req.kinds.includes(kind)
  const pattern = like(req.search)
  const nodes: TreeNode[] = []
  if (rel.relkind === 'p' && want('table')) {
    const rows = await s.rows(
      `SELECT 'table', c.relname, 1, c.relkind = 'p', pg_catalog.has_table_privilege(c.oid, 'SELECT'),
              pg_catalog.pg_has_role(c.relowner, 'USAGE'),
              CASE WHEN c.relkind = 'p' THEN 'partitioned' ELSE 'partition' END, n.nspname
         FROM pg_catalog.pg_inherits i
         JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE i.inhparent = $1::pg_catalog.oid AND c.relispartition
          AND ($2::pg_catalog.text IS NULL OR c.relname ILIKE $2)
        ORDER BY c.relname`,
      [rel.oid, pattern],
      'partitions',
    )
    nodes.push(...rows.map((r) => objNode(s, objRow(r))))
  }
  const part = (kind: string, name: string, badge: string | null): TreeNode => ({
    ref: refChild(parent, kind, name),
    kind,
    label: name,
    icon: ICONS[kind] ?? 'object',
    hasChildren: false,
    features: [],
    ...(badge ? { badges: [{ text: badge }] } : {}),
  })
  if (want('column')) {
    const rows = await s.rows(
      `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)
         FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND ($2::pg_catalog.text IS NULL OR a.attname ILIKE $2)
        ORDER BY a.attnum`,
      [rel.oid, pattern],
      'columns',
    )
    nodes.push(...rows.map((r) => part('column', r[0] as string, r[1] ?? null)))
  }
  if (want('index') && rel.relkind !== 'v') {
    const rows = await s.rows(
      `SELECT c.relname, CASE WHEN i.indisprimary THEN 'primary' WHEN i.indisunique THEN 'unique' END
         FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = $1::pg_catalog.oid AND ($2::pg_catalog.text IS NULL OR c.relname ILIKE $2)
        ORDER BY c.relname`,
      [rel.oid, pattern],
      'indexes',
    )
    nodes.push(...rows.map((r) => part('index', r[0] as string, r[1] ?? null)))
  }
  if (want('trigger')) {
    const rows = await s.rows(
      `SELECT tg.tgname, CASE WHEN tg.tgenabled = 'D' THEN 'disabled' END
         FROM pg_catalog.pg_trigger tg
        WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal
          AND ($2::pg_catalog.text IS NULL OR tg.tgname ILIKE $2)
        ORDER BY tg.tgname`,
      [rel.oid, pattern],
      'triggers',
    )
    nodes.push(...rows.map((r) => part('trigger', r[0] as string, r[1] ?? null)))
  }
  const total = nodes.length
  return nodes.slice(req.pos, req.pos + req.limit).map((n) => ({ ...n, page: { pos: req.pos, total } }))
}

/** Engine-specific facts of a relation that the neutral description has no field for. */
export type PgRelationNative = {
  oid: number
  relkind: string
  owner: string
  persistence: string
  tablespace: string | null
  accessMethod: string | null
  options: string[]
  /** Bytes; null when the role may not ask. */
  totalBytes: string | null
  tableBytes: string | null
  indexBytes: string | null
  /** `reltuples` and `relpages` as stored: -1 before the first VACUUM or ANALYZE. */
  reltuples: string
  relpages: string
  rowSecurity: boolean
  forceRowSecurity: boolean
  /** `PARTITION BY …` of a partitioned table. */
  partitionKey: string | null
  /** `FOR VALUES …` of a partition, and its parent. */
  partitionBound: string | null
  partitionOf: ObjectRef | null
  /** The query of a view or materialised view. */
  definition: string | null
  /** A bit mask as pg_relation_is_updatable returns it: 4 UPDATE, 8 INSERT, 16 DELETE. */
  updatable: number
  privileges: { select: boolean; insert: boolean; update: boolean; delete: boolean }
}
/**
 * The description of a relation. Check constraints are `checks` (`native.validated`), foreign keys
 * of other tables that reference this one are `referencedBy`; a foreign key's `native` has
 * `validated`, `match` and `definition`.
 */
export type PgContainerDescription = ContainerDescription & { native: PgRelationNative }

const FK_ACTION: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
}

const colNames = (rel: string, keys: string) =>
  `(SELECT pg_catalog.to_json(pg_catalog.array_agg(a.attname ORDER BY k.n))
      FROM pg_catalog.unnest(${keys}) WITH ORDINALITY AS k(attnum, n)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.attnum)`

export async function describeRelation(s: PgSession, r: ObjectRef): Promise<PgContainerDescription> {
  const rel = await relation(s, r)
  if (!'rpvmf'.includes(rel.relkind)) throw new PgEngineError('other', 'Only tables and views have columns')
  const oid = [rel.oid]
  const v = s.identity
  const info = (await s.row(
    `SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relpersistence, ts.spcname, am.amname,
            pg_catalog.to_json(COALESCE(c.reloptions, '{}')), c.reltuples, c.relpages,
            c.relrowsecurity, c.relforcerowsecurity,
            CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) END,
            CASE WHEN c.relispartition THEN pg_catalog.pg_get_expr(c.relpartbound, c.oid) END,
            (SELECT pg_catalog.json_build_array(pn.nspname, pc.relname)
               FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent
               JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
              WHERE i.inhrelid = c.oid AND c.relispartition LIMIT 1),
            CASE WHEN c.relkind IN ('v', 'm') THEN pg_catalog.pg_get_viewdef(c.oid, true) END,
            pg_catalog.pg_relation_is_updatable(c.oid, false),
            pg_catalog.obj_description(c.oid, 'pg_class'),
            pg_catalog.has_table_privilege(c.oid, 'SELECT'), pg_catalog.has_table_privilege(c.oid, 'INSERT'),
            pg_catalog.has_table_privilege(c.oid, 'UPDATE'), pg_catalog.has_table_privilege(c.oid, 'DELETE'),
            pg_catalog.pg_has_role(c.relowner, 'USAGE'),
            CASE WHEN c.relkind IN ('r', 'm', 'p') AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
                 THEN pg_catalog.pg_total_relation_size(c.oid) END,
            CASE WHEN c.relkind IN ('r', 'm', 'p') AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
                 THEN pg_catalog.pg_table_size(c.oid) END,
            CASE WHEN c.relkind IN ('r', 'm', 'p') AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
                 THEN pg_catalog.pg_indexes_size(c.oid) END,
            (SELECT pt.partstrat FROM pg_catalog.pg_partitioned_table pt WHERE pt.partrelid = c.oid)
       FROM pg_catalog.pg_class c
       LEFT JOIN pg_catalog.pg_tablespace ts ON ts.oid = c.reltablespace
       LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
      WHERE c.oid = $1::pg_catalog.oid`,
    oid,
    'relation info',
  )) as (string | null)[]

  let types = await s.types()
  const colRows = await s.rows(
    `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.atttypid, a.attnotnull,
            pg_catalog.pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated,
            CASE WHEN a.attcollation <> ty.typcollation THEN co.collname END,
            pg_catalog.col_description(a.attrelid, a.attnum), a.attnum, a.atttypmod,
            pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT'),
            a.attstorage, a.attstattarget
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
      WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    oid,
    'relation columns',
  )
  // a type made after the type map was read (a domain, an enum of this session's own script)
  if (colRows.some((c) => !types.byOid.has(Number(c[2])))) types = await s.types(true)
  const fields: FieldDescription[] = colRows.map((c) => {
    const identity = c[5] === 'a' ? 'always' : c[5] === 'd' ? 'by default' : null
    const generated = c[6] === 's' ? 'stored' : c[6] === 'v' ? 'virtual' : null
    return {
      path: [c[0] as string],
      nativeType: qualifiedTypeName(s, types, Number(c[2]), c[1] as string),
      rep: repOfOid(types, Number(c[2])),
      nullable: !t(c[3]),
      // a generated column's expression is not a default: it is `generationExpression`
      default: generated === null ? (c[4] ?? null) : null,
      generated: generated !== null,
      comment: c[8] ?? null,
      identity: c[5] === 'a' ? 'always' : c[5] === 'd' ? 'by-default' : null,
      generatedKind: generated,
      generationExpression: generated !== null ? (c[4] ?? null) : null,
      ...typeRefMember(s, types, Number(c[2])),
      native: {
        attnum: Number(c[9]),
        typeOid: Number(c[2]),
        typmod: Number(c[10]),
        identity,
        generatedKind: generated,
        generationExpression: generated !== null ? c[4] : null,
        collation: c[7],
        selectable: t(c[11]),
        storage: c[12],
      },
    }
  })

  // primary, unique, foreign (both directions) and check constraints in one read
  const conRows = await s.rows(
    `SELECT con.contype, con.conname, con.conrelid = $1::pg_catalog.oid AS outgoing,
            ${colNames('con.conrelid', 'con.conkey')},
            ${colNames('con.confrelid', 'con.confkey')},
            fn.nspname, fc.relname, fc.relkind, con.confupdtype, con.confdeltype,
            con.condeferrable, con.condeferred, con.convalidated,
            pg_catalog.pg_get_constraintdef(con.oid, true),
            sn.nspname, sc.relname, sc.relkind, con.confmatchtype,
            CASE WHEN con.contype = 'c' THEN pg_catalog.pg_get_expr(con.conbin, con.conrelid, true) END
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class sc ON sc.oid = con.conrelid
       JOIN pg_catalog.pg_namespace sn ON sn.oid = sc.relnamespace
       LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
       LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
      WHERE (con.conrelid = $1::pg_catalog.oid AND con.contype IN ('p', 'u', 'f', 'c'))
         OR (con.confrelid = $1::pg_catalog.oid AND con.contype = 'f')
      ORDER BY con.contype, con.conname`,
    oid,
    'relation constraints',
  )
  const keys: KeyDescription[] = []
  const relations: RelationDescription[] = []
  const referencedBy: RelationDescription[] = []
  const checks: CheckDescription[] = []
  const relRef = (schema: string, name: string, relkind: string) =>
    ref(s.serverIndex, ['database', s.database], ['schema', schema], [RELKIND_KIND[relkind] ?? 'table', name])
  for (const c of conRows) {
    const cols = json<string[]>(c[3], []).map((n) => [n])
    if (c[0] === 'p' || c[0] === 'u') keys.push({ name: c[1] ?? null, primary: c[0] === 'p', fields: cols })
    else if (c[0] === 'c')
      // the definition is `CHECK (…)`, with NOT VALID and NO INHERIT after it when they apply
      checks.push({
        name: c[1] ?? null,
        expression: c[18] as string,
        native: { validated: t(c[12]), definition: c[13] },
      })
    else if (c[0] === 'f') {
      const outgoing = t(c[2])
      const fk: RelationDescription = {
        name: c[1] ?? null,
        fields: cols,
        target: relRef(c[5] as string, c[6] as string, c[7] as string),
        targetFields: json<string[]>(c[4], []).map((n) => [n]),
        onUpdate: FK_ACTION[c[8] as string] ?? null,
        onDelete: FK_ACTION[c[9] as string] ?? null,
        deferrable: !t(c[10]) ? null : t(c[11]) ? 'deferred' : 'immediate',
        // for a foreign key of another table: the table that holds it
        ...(outgoing ? {} : { source: relRef(c[14] as string, c[15] as string, c[16] as string) }),
        native: {
          validated: t(c[12]),
          match: c[17] === 'f' ? 'FULL' : c[17] === 'p' ? 'PARTIAL' : 'SIMPLE',
          definition: c[13],
        },
      }
      // a self-referencing key is both; it is listed once, as outgoing
      if (outgoing) relations.push(fk)
      else referencedBy.push(fk)
    }
  }

  const nullsNotDistinct = atLeast(v, major(15)) ? 'i.indnullsnotdistinct' : 'false'
  const idxRows =
    rel.relkind === 'v'
      ? []
      : await s.rows(
          `SELECT c.relname, i.indisunique, i.indisprimary, am.amname,
                  (SELECT pg_catalog.to_json(pg_catalog.array_agg(a.attname ORDER BY k.n))
                     FROM pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, n)
                     LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum <> 0),
                  i.indnkeyatts, i.indisvalid, i.indisready, i.indpred IS NOT NULL, i.indexprs IS NOT NULL,
                  pg_catalog.pg_get_indexdef(i.indexrelid), ${nullsNotDistinct},
                  pg_catalog.pg_get_expr(i.indpred, i.indrelid),
                  EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = i.indexrelid AND con.contype IN ('p', 'u', 'x')),
                  i.indisclustered, i.indimmediate,
                  pg_catalog.obj_description(i.indexrelid, 'pg_class')
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
             JOIN pg_catalog.pg_am am ON am.oid = c.relam
            WHERE i.indrelid = $1::pg_catalog.oid
            ORDER BY i.indisprimary DESC, c.relname`,
          oid,
          'relation indexes',
        )
  const indexes: IndexDescription[] = idxRows.map((i) => {
    const all = json<(string | null)[]>(i[4], [])
    const nkeys = Number(i[5])
    return {
      name: i[0] as string,
      unique: t(i[1]),
      method: i[3] ?? null,
      fields: all.slice(0, nkeys).map((n) => (n === null ? null : [n])),
      native: {
        primary: t(i[2]),
        include: all.slice(nkeys).filter((n): n is string => n !== null),
        valid: t(i[6]),
        ready: t(i[7]),
        partial: t(i[8]),
        hasExpressions: t(i[9]),
        definition: i[10],
        nullsNotDistinct: t(i[11]),
        predicate: i[12],
        constraint: t(i[13]),
        clustered: t(i[14]),
        immediate: t(i[15]),
        comment: i[16],
      },
    }
  })

  // triggers; the tables below it (partitions and heirs) and above it
  const trgRows = await s.rows(
    `SELECT tg.tgname, tg.tgtype, tg.tgenabled, tg.tgfoid::pg_catalog.regprocedure::pg_catalog.text,
            pg_catalog.pg_get_triggerdef(tg.oid, true), pg_catalog.obj_description(tg.oid, 'pg_trigger'),
            tg.tgconstraint <> 0
       FROM pg_catalog.pg_trigger tg
      WHERE tg.tgrelid = $1::pg_catalog.oid AND NOT tg.tgisinternal
      ORDER BY tg.tgname`,
    oid,
    'relation triggers',
  )
  const triggers: TriggerDescription[] = trgRows.map((g) => {
    const bits = Number(g[1])
    const events = [
      ...((bits & 4) !== 0 ? ['insert'] : []),
      ...((bits & 16) !== 0 ? ['update'] : []),
      ...((bits & 8) !== 0 ? ['delete'] : []),
      ...((bits & 32) !== 0 ? ['truncate'] : []),
    ]
    return {
      name: g[0] as string,
      timing: (bits & 64) !== 0 ? 'instead of' : (bits & 2) !== 0 ? 'before' : 'after',
      events,
      forEachRow: (bits & 1) !== 0,
      // 'D' is disabled; 'R' and 'A' fire depending on session_replication_role
      enabled: g[2] !== 'D',
      routine: g[3] ?? null,
      definition: g[4] ?? null,
      comment: g[5] ?? null,
      native: { enabledMode: g[2], constraint: t(g[6]) },
    }
  })
  const heritable = 'rpf'.includes(rel.relkind)
  const below = heritable
    ? await s.rows(
        `SELECT n.nspname, c.relname, c.relkind, c.relispartition, pg_catalog.pg_get_expr(c.relpartbound, c.oid)
           FROM pg_catalog.pg_inherits i
           JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE i.inhparent = $1::pg_catalog.oid
          ORDER BY n.nspname, c.relname`,
        oid,
        'relation children',
      )
    : []
  const isPartition = info[10] != null
  const above =
    heritable && !isPartition
      ? await s.rows(
          `SELECT n.nspname, c.relname, c.relkind
             FROM pg_catalog.pg_inherits i
             JOIN pg_catalog.pg_class c ON c.oid = i.inhparent
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE i.inhrelid = $1::pg_catalog.oid
            ORDER BY i.inhseqno`,
          oid,
          'relation parents',
        )
      : []

  const updatable = Number(info[13])
  const priv = { select: t(info[15]), insert: t(info[16]), update: t(info[17]), delete: t(info[18]) }
  const features: string[] = []
  if (priv.select) features.push('browse')
  if (priv.insert && (updatable & 8) !== 0) features.push('insert')
  if (priv.update && (updatable & 4) !== 0) features.push('update')
  if (priv.delete && (updatable & 16) !== 0) features.push('delete')
  if (t(info[19])) features.push('alter', 'rename', 'drop', 'comment')
  const reltuples = Number(info[5])
  const parent = json<[string, string] | null>(info[11], null)
  const partitioning: PartitioningDescription | null =
    rel.relkind === 'p' || isPartition
      ? {
          strategy: { h: 'hash', l: 'list', r: 'range' }[info[23] ?? ''] ?? null,
          key: info[9] ?? null,
          parent: parent === null ? null : relRef(parent[0], parent[1], 'p'),
          bound: info[10] ?? null,
          children: below
            .filter((c) => t(c[3]))
            .map((c) => ({
              ref: relRef(c[0] as string, c[1] as string, c[2] as string),
              bound: c[4] ?? null,
            })),
        }
      : null
  const persistence = info[1] === 'u' ? 'unlogged' : info[1] === 't' ? 'temporary' : 'permanent'
  return {
    ref: r,
    kind: RELKIND_KIND[rel.relkind] as string,
    provenance: 'declared',
    comment: info[14] ?? null,
    fields,
    keys,
    indexes,
    relations,
    referencedBy,
    checks,
    // -1: never analysed, nothing is known. A view has no stored rows.
    rowEstimate:
      'rpm'.includes(rel.relkind) && reltuples >= 0
        ? { value: Math.round(reltuples), quality: 'estimated' }
        : null,
    features,
    triggers,
    partitioning,
    inheritance: {
      parents: above.map((c) => relRef(c[0] as string, c[1] as string, c[2] as string)),
      children: below
        .filter((c) => !t(c[3]))
        .map((c) => relRef(c[0] as string, c[1] as string, c[2] as string)),
    },
    storage: {
      owner: info[0] ?? null,
      persistence,
      tablespace: info[2] ?? null,
      method: info[3] ?? null,
      totalBytes: info[20] ?? null,
      dataBytes: info[21] ?? null,
      indexBytes: info[22] ?? null,
      options: json<string[]>(info[4], []),
    },
    native: {
      oid: Number(rel.oid),
      relkind: rel.relkind,
      owner: info[0] as string,
      persistence,
      tablespace: info[2] ?? null,
      accessMethod: info[3] ?? null,
      options: json<string[]>(info[4], []),
      totalBytes: info[20] ?? null,
      tableBytes: info[21] ?? null,
      indexBytes: info[22] ?? null,
      reltuples: info[5] as string,
      relpages: info[6] as string,
      rowSecurity: t(info[7]),
      forceRowSecurity: t(info[8]),
      partitionKey: info[9] ?? null,
      partitionBound: info[10] ?? null,
      partitionOf: parent === null ? null : relRef(parent[0], parent[1], 'p'),
      definition: info[12] ?? null,
      updatable,
      privileges: priv,
    },
  }
}

async function exists(s: PgSession, r: ObjectRef): Promise<boolean> {
  if (r.path.length === 0) return true
  const [db] = r.path
  if (r.path.length === 1 && db?.kind === 'database') {
    return (
      (await s.value(
        'SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1::pg_catalog.name',
        [db.name],
        'exists',
      )) !== null
    )
  }
  const a = address(s, r)
  if (a.schema === null) return false
  if (a.kind === null) {
    return (
      (await s.value(
        'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1::pg_catalog.name',
        [a.schema],
        'exists',
      )) !== null
    )
  }
  if (a.subKind === null) {
    return (
      (await s.value(
        `${SCHEMA_OBJECTS} WHERE o.schema = $1::pg_catalog.text AND o.kind = $2::pg_catalog.text AND o.name = $3::pg_catalog.text
         UNION ALL
         SELECT 'table', c.relname, 1, false, true, true, NULL, n.nspname, NULL, c.oid, 'pg_class', NULL
           FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1::pg_catalog.text AND $2::pg_catalog.text = 'table' AND c.relname = $3::pg_catalog.text AND c.relispartition`,
        [a.schema, a.kind, a.name],
        'exists',
      )) !== null
    )
  }
  const parent: ObjectRef = { server: r.server, path: r.path.slice(0, 3) }
  let rel: RelationId
  try {
    rel = await relation(s, parent)
  } catch (e) {
    if (e instanceof PgEngineError && e.engineError.kind === 'not-found') return false
    throw e
  }
  const probe: Record<string, string> = {
    column:
      'SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = $1::pg_catalog.oid AND attname = $2::pg_catalog.name AND attnum > 0 AND NOT attisdropped',
    index:
      'SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1::pg_catalog.oid AND c.relname = $2::pg_catalog.name',
    trigger:
      'SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = $1::pg_catalog.oid AND tgname = $2::pg_catalog.name AND NOT tgisinternal',
  }
  const sql = probe[a.subKind]
  return sql === undefined ? false : (await s.value(sql, [rel.oid, a.subName], 'exists')) !== null
}

/**
 * Names (and, when asked, comments) below a scope: databases at the server, schemas in a database,
 * every object a schema lists and the partitions the list leaves to their parents; with `parts`
 * or the kinds 'column', 'index' and 'trigger', the parts of relations too. Each source answers at
 * most `pos + limit` matches, which are then paged as one list.
 */
async function search(s: PgSession, scope: ObjectRef, req: SearchRequest): Promise<TreeNode[]> {
  const a = address(s, scope)
  const system = serverSettings(s.server).showSystemSchemas
  const pattern = like(req.text) ?? '%'
  const kinds = kindsParam(req.kinds)
  const pos = req.pos ?? 0
  const take = String(pos + req.limit)
  const comments = req.comments === true
  const want = (kind: string) => req.kinds === undefined || req.kinds.includes(kind)
  const part = (kind: string) => req.parts === true || req.kinds?.includes(kind) === true
  const nodes: TreeNode[] = []
  if (a.database === null && want('database')) {
    nodes.push(...(await databases(s, { search: req.text, pos: 0, limit: pos + req.limit })))
  }
  if (a.schema === null && want('schema')) {
    nodes.push(
      ...(await schemas(s, scope, {
        search: req.text,
        pos: 0,
        limit: pos + req.limit,
        comments,
        kinds: ['schema'],
      })),
    )
  }
  const rows = await s.rows(
    `SELECT o.*, o.name ILIKE $4::pg_catalog.text, ${objectFacts('o')}
       FROM (${SCHEMA_OBJECTS} UNION ALL ${PARTITIONS}) o JOIN pg_catalog.pg_namespace n ON n.nspname = o.schema
      WHERE ($1::pg_catalog.text IS NULL OR o.schema = $1)
        AND ($1::pg_catalog.text IS NOT NULL OR $2::pg_catalog.bool OR NOT ${SYSTEM_SCHEMA})
        AND ($3::pg_catalog.text IS NULL OR o.kind IN (SELECT pg_catalog.json_array_elements_text($3::pg_catalog.json)))
        AND (o.name ILIKE $4::pg_catalog.text
             OR ($7::pg_catalog.bool AND pg_catalog.obj_description(o.oid, o.cat) ILIKE $4::pg_catalog.text))
        AND ($8::pg_catalog.bool OR ${usable('o')})
      ORDER BY o.name ILIKE $4::pg_catalog.text DESC, o.name ILIKE $5::pg_catalog.text DESC,
               pg_catalog.length(o.name), o.name, o.schema
      LIMIT $6`,
    [
      a.schema,
      system ? 't' : 'f',
      kinds,
      pattern,
      `${likeEscape(req.text)}%`,
      take,
      comments ? 't' : 'f',
      every(s),
    ],
    'search',
  )
  nodes.push(
    ...rows.map((r) => ({
      ...objNode(s, { ...objRow(r), facts: objFacts(r, 13) }),
      ...(t(r[12]) ? {} : { match: 'comment' as const }),
    })),
  )
  const inRelations = `JOIN pg_catalog.pg_class c ON c.oid = x.rel AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE ($1::pg_catalog.text IS NULL OR n.nspname = $1::pg_catalog.name)
          AND ($1::pg_catalog.text IS NOT NULL OR $2::pg_catalog.bool OR NOT ${SYSTEM_SCHEMA})
          AND (x.name ILIKE $3::pg_catalog.text OR ($5::pg_catalog.bool AND x.comment ILIKE $3::pg_catalog.text))
          AND ($6::pg_catalog.bool OR (pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND x.usable))
        ORDER BY x.name ILIKE $3::pg_catalog.text DESC, pg_catalog.length(x.name), x.name, n.nspname, c.relname
        LIMIT $4`
  const PARTS: Record<string, string> = {
    column: `SELECT a.attrelid AS rel, a.attname::pg_catalog.text AS name,
                    pg_catalog.col_description(a.attrelid, a.attnum) AS comment,
                    pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES') AS usable
               FROM pg_catalog.pg_attribute a WHERE a.attnum > 0 AND NOT a.attisdropped`,
    index: `SELECT i.indrelid, ic.relname::pg_catalog.text, pg_catalog.obj_description(ic.oid, 'pg_class'),
                   ${REL_USABLE('i.indrelid')}
              FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid`,
    trigger: `SELECT tg.tgrelid, tg.tgname::pg_catalog.text, pg_catalog.obj_description(tg.oid, 'pg_trigger'),
                     ${REL_USABLE('tg.tgrelid')}
                FROM pg_catalog.pg_trigger tg WHERE NOT tg.tgisinternal`,
  }
  for (const [kind, source] of Object.entries(PARTS)) {
    if (!part(kind)) continue
    const found = await s.rows(
      `SELECT n.nspname, c.relname, c.relkind, x.name, x.comment, x.name ILIKE $3::pg_catalog.text
         FROM (${source}) x(rel, name, comment, usable) ${inRelations}`,
      [a.schema, system ? 't' : 'f', pattern, take, comments ? 't' : 'f', every(s)],
      `search ${kind}s`,
    )
    for (const c of found) {
      const relKind = RELKIND_KIND[c[2] as string] ?? 'table'
      nodes.push({
        ref: ref(
          s.serverIndex,
          ['database', s.database],
          ['schema', c[0] as string],
          [relKind, c[1] as string],
          [kind, c[3] as string],
        ),
        kind,
        label: `${c[1]}.${c[3]}`,
        icon: ICONS[kind] as string,
        hasChildren: false,
        features: [],
        ...(c[4] != null ? { facts: { comment: c[4] } } : {}),
        ...(t(c[5]) ? {} : { match: 'comment' as const }),
      })
    }
  }
  return nodes.slice(pos, pos + req.limit)
}

/** A database, a schema or an object of a schema as a page scope. */
async function summary(s: PgSession, r: ObjectRef): Promise<ScopeSummary> {
  const missing = (what: string, sqlState: string) =>
    new PgEngineError('not-found', `There is no ${what}`, { sqlState })
  const [db] = r.path
  if (db === undefined || db.kind !== 'database') {
    throw new PgEngineError('other', 'The reference does not name a database or what is in one')
  }
  if (r.path.length === 1) {
    const row = await s.row(
      `SELECT d.datallowconn AND pg_catalog.has_database_privilege(d.oid, 'CONNECT'),
              pg_catalog.pg_has_role(d.datdba, 'USAGE'), pg_catalog.has_database_privilege(d.oid, 'CREATE'),
              ${DATABASE_FACTS}
         FROM pg_catalog.pg_database d WHERE d.datname = $1::pg_catalog.name`,
      [db.name],
      'database summary',
    )
    if (row === null) throw missing(`database "${db.name}"`, '3D000')
    return {
      ref: r,
      kind: 'database',
      label: db.name,
      features: [
        ...(t(row[0]) ? ['open'] : []),
        ...(t(row[1]) ? ['alter', 'rename', 'drop', 'comment'] : []),
        ...(t(row[2]) ? ['create-child:schema'] : []),
      ],
      facts: databaseFacts(row, 3),
    }
  }
  const a = address(s, r)
  if (a.schema === null) throw new PgEngineError('other', 'The reference does not name a schema')
  if (a.kind === null) {
    const node = (
      await schemas(s, r, { kinds: ['system-schema'], pos: 0, limit: 100_000, facts: true })
    ).find((n) => n.label === a.schema)
    if (node === undefined) throw missing(`schema "${a.schema}"`, '3F000')
    return { ref: r, kind: 'schema', label: node.label, features: node.features, facts: node.facts ?? {} }
  }
  if (a.subKind !== null) throw new PgEngineError('other', 'A part of a relation is not a scope')
  if ((PG_CONTAINER_KINDS as readonly string[]).includes(a.kind)) {
    const d = await describeRelation(s, r)
    return {
      ref: r,
      kind: d.kind,
      label: a.name as string,
      features: d.features,
      facts: {
        owner: d.native.owner,
        comment: d.comment,
        rows: d.rowEstimate?.value ?? null,
        bytes: d.native.totalBytes,
      },
    }
  }
  const row = await s.row(
    `SELECT o.*, ${objectFacts('o')} FROM (${SCHEMA_OBJECTS}) o
      WHERE o.schema = $1::pg_catalog.text AND o.kind = $2::pg_catalog.text AND o.name = $3::pg_catalog.text`,
    [a.schema, a.kind, a.name],
    'object summary',
  )
  if (row === null) throw missing(`${a.kind} "${a.schema}"."${a.name}"`, '42704')
  const node = objNode(s, { ...objRow(row), facts: objFacts(row, 12) })
  return { ref: r, kind: node.kind, label: node.label, features: node.features, facts: node.facts ?? {} }
}

/** At most this many relations are sent to the editor for completion. */
const COMPLETION_LIMIT = 1000

async function completion(s: PgSession, scope: ObjectRef): Promise<CompletionSchema> {
  const a = address(s, scope)
  const rows = await s.rows(
    `SELECT n.nspname, c.relname, c.relkind,
            (SELECT pg_catalog.to_json(pg_catalog.array_agg(att.attname ORDER BY att.attnum))
               FROM pg_catalog.pg_attribute att
              WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
                AND ($2::pg_catalog.bool
                     OR pg_catalog.has_column_privilege(c.oid, att.attnum, 'SELECT, INSERT, UPDATE, REFERENCES')))
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND CASE WHEN $1::pg_catalog.text IS NULL THEN NOT ${SYSTEM_SCHEMA} ELSE n.nspname = $1::pg_catalog.name END
        -- one condition over both tables, so that it is asked after the join and the relations of
        -- a schema the role cannot use are not asked about
        AND ($2::pg_catalog.bool OR CASE WHEN pg_catalog.has_schema_privilege(n.oid, 'USAGE')
                                         THEN ${REL_USABLE('c.oid')} ELSE false END)
      ORDER BY n.nspname = ANY (pg_catalog.current_schemas(false)) DESC, n.nspname, c.relname
      LIMIT ${COMPLETION_LIMIT}`,
    [a.schema, every(s)],
    'completion',
  )
  const words = await s.rows(
    `SELECT DISTINCT w FROM (
       SELECT n.nspname::pg_catalog.text AS w FROM pg_catalog.pg_namespace n WHERE NOT ${SYSTEM_SCHEMA}
          AND ($1::pg_catalog.bool OR pg_catalog.has_schema_privilege(n.oid, 'USAGE'))
       UNION ALL
       SELECT p.proname::pg_catalog.text FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE NOT ${SYSTEM_SCHEMA}
          AND ($1::pg_catalog.bool OR (pg_catalog.has_schema_privilege(n.oid, 'USAGE')
               AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')))
       UNION ALL
       SELECT ty.typname::pg_catalog.text FROM pg_catalog.pg_type ty JOIN pg_catalog.pg_namespace n ON n.oid = ty.typnamespace
        WHERE NOT ${SYSTEM_SCHEMA} AND ty.typtype IN ('e', 'd', 'r')
          AND ($1::pg_catalog.bool OR (pg_catalog.has_schema_privilege(n.oid, 'USAGE')
               AND pg_catalog.has_type_privilege(ty.oid, 'USAGE')))
     ) x ORDER BY w LIMIT 2000`,
    [every(s)],
    'completion words',
  )
  return {
    containers: rows.map((r) => ({
      ref: ref(
        s.serverIndex,
        ['database', s.database],
        ['schema', r[0] as string],
        [RELKIND_KIND[r[2] as string] ?? 'table', r[1] as string],
      ),
      kind: RELKIND_KIND[r[2] as string] ?? 'table',
      fields: json<string[]>(r[3], []),
    })),
    words: words.map((w) => w[0] as string),
  }
}

export function createCatalog(): Catalog {
  return {
    async children(session: Session, parent: ObjectRef | null, req: ChildrenRequest): Promise<TreeNode[]> {
      const s = pg(session)
      if (parent === null || parent.path.length === 0) return databases(s, req)
      const a = address(s, parent)
      if (a.schema === null) return schemas(s, parent, req)
      if (a.kind === null) return schemaObjects(s, parent, a.schema, req)
      if (a.subKind !== null) return []
      if (a.kind === 'table' || a.kind === 'view' || a.kind === 'matview' || a.kind === 'foreign-table') {
        return relationChildren(s, parent, req)
      }
      return []
    },
    exists: (session, r) => exists(pg(session), r),
    async resolveContainer(session, namespace, name) {
      const [, schema] = namespace.path
      if (namespace.path.length !== 2 || schema?.kind !== 'schema') return null
      const relkind = await pg(session).value(
        `SELECT c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
        [schema.name, name],
        'exists',
      )
      const kind = { r: 'table', p: 'table', v: 'view', m: 'matview', f: 'foreign-table' }[relkind ?? '']
      return kind === undefined
        ? null
        : { server: namespace.server, path: [...namespace.path, { kind, name }] }
    },
    describe: (session, r) => describeRelation(pg(session), r),
    search: (session, scope, req) => search(pg(session), scope, req),
    summary: (session, r) => summary(pg(session), r),
    completion: (session, scope) => completion(pg(session), scope),
  }
}
