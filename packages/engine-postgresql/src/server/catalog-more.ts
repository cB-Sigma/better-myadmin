import type { ChildrenRequest, ObjectRef, TreeNode } from '@bettermyadmin/engine-api'
import type { PgSession } from './session.ts'

/**
 * The kinds of object few databases have (collations, operators, casts, foreign servers,
 * publications, …), in the tree: not one node per object but one per kind that has any, with how
 * many there are. Such a node opens the list of the kind (feature `list:<kind>`), which the `ddl`
 * port answers; a database without any of them shows nothing new.
 *
 * What the server itself brings (the casts and operators of pg_catalog, plpgsql) is not counted at
 * the database level: object ids below 16384 are the server's own.
 */

export const GROUP_KIND = 'object-group'

const FIRST_NORMAL_OID = 16384

/** The kinds below a schema: kind word of the `ddl` port, heading, catalogue, namespace column. */
const IN_SCHEMA: ReadonlyArray<[kind: string, label: string, table: string, ns: string, where?: string]> = [
  ['collation', 'Collations', 'pg_collation', 'collnamespace'],
  ['operator', 'Operators', 'pg_operator', 'oprnamespace'],
  ['operator-class', 'Operator classes', 'pg_opclass', 'opcnamespace'],
  ['operator-family', 'Operator families', 'pg_opfamily', 'opfnamespace'],
  ['text-search-configuration', 'Text search configurations', 'pg_ts_config', 'cfgnamespace'],
  ['text-search-dictionary', 'Text search dictionaries', 'pg_ts_dict', 'dictnamespace'],
  ['statistics', 'Extended statistics', 'pg_statistic_ext', 'stxnamespace'],
  ['conversion', 'Conversions', 'pg_conversion', 'connamespace'],
]

/**
 * The kinds directly in a database. `usable`: the condition under which the signed-in role can use
 * a row `x`, for the kinds that have a privilege; the others are readable by everyone.
 */
const IN_DATABASE: ReadonlyArray<[kind: string, label: string, from: string, usable?: string]> = [
  [
    'foreign-data-wrapper',
    'Foreign data wrappers',
    'pg_catalog.pg_foreign_data_wrapper x',
    `pg_catalog.has_foreign_data_wrapper_privilege(x.oid, 'USAGE')`,
  ],
  [
    'foreign-server',
    'Foreign servers',
    'pg_catalog.pg_foreign_server x',
    `pg_catalog.has_server_privilege(x.oid, 'USAGE')`,
  ],
  // the view: the table itself holds passwords and only a superuser reads it
  [
    'user-mapping',
    'User mappings',
    '(SELECT m.umid AS oid, m.srvid FROM pg_catalog.pg_user_mappings m) x',
    `pg_catalog.has_server_privilege(x.srvid, 'USAGE')`,
  ],
  ['cast', 'Casts', 'pg_catalog.pg_cast x'],
  ['language', 'Languages', 'pg_catalog.pg_language x', `pg_catalog.has_language_privilege(x.oid, 'USAGE')`],
  ['access-method', 'Access methods', 'pg_catalog.pg_am x'],
  ['transform', 'Transforms', 'pg_catalog.pg_transform x'],
  ['publication', 'Publications', 'pg_catalog.pg_publication x'],
  ['event-trigger', 'Event triggers', 'pg_catalog.pg_event_trigger x'],
]

const every = (s: PgSession): string => (s.server.show_inaccessible === true ? 't' : 'f')

function groupNode(parent: ObjectRef, kind: string, label: string, count: number): TreeNode {
  return {
    ref: { server: parent.server, path: [...parent.path, { kind: GROUP_KIND, name: kind }] },
    kind: GROUP_KIND,
    label,
    icon: 'b_more',
    hasChildren: false,
    features: [`list:${kind}`],
    badges: [{ text: String(count) }],
  }
}

const wanted = (req: ChildrenRequest): boolean =>
  (req.kinds === undefined || req.kinds.includes(GROUP_KIND)) &&
  (req.search === undefined || req.search === '')

/** One node per kind of ./objects/more-kinds.ts that has objects in the schema. */
export async function schemaGroups(
  s: PgSession,
  parent: ObjectRef,
  schema: string,
  req: ChildrenRequest,
): Promise<TreeNode[]> {
  if (!wanted(req)) return []
  const rows = await s.rows(
    IN_SCHEMA.map(
      ([kind, , table, ns], i) =>
        `SELECT ${i}, '${kind}', pg_catalog.count(*) FROM pg_catalog.${table} x
           JOIN pg_catalog.pg_namespace n ON n.oid = x.${ns}
          WHERE n.nspname = $1::pg_catalog.name`,
    ).join('\nUNION ALL\n'),
    [schema],
    'schema object kinds',
  )
  return rows
    .map((r) => ({ at: Number(r[0]), count: Number(r[2]) }))
    .filter((r) => r.count > 0)
    .sort((a, b) => a.at - b.at)
    .map((r) => {
      const [kind, label] = IN_SCHEMA[r.at] as (typeof IN_SCHEMA)[number]
      return groupNode(parent, kind, label, r.count)
    })
}

/** One node per kind that has objects of the database's own (not the server's). */
export async function databaseGroups(
  s: PgSession,
  parent: ObjectRef,
  req: ChildrenRequest,
): Promise<TreeNode[]> {
  if (!wanted(req)) return []
  const rows = await s.rows(
    IN_DATABASE.map(
      ([kind, , from, usable], i) =>
        `SELECT ${i}, '${kind}', pg_catalog.count(*) FROM ${from}
          WHERE x.oid >= ${FIRST_NORMAL_OID}${usable === undefined ? '' : ` AND ($1::pg_catalog.bool OR ${usable})`}`,
    ).join('\nUNION ALL\n'),
    [every(s)],
    'database object kinds',
  )
  return rows
    .map((r) => ({ at: Number(r[0]), count: Number(r[2]) }))
    .filter((r) => r.count > 0)
    .sort((a, b) => a.at - b.at)
    .map((r) => {
      const [kind, label] = IN_DATABASE[r.at] as (typeof IN_DATABASE)[number]
      return groupNode(parent, kind, label, r.count)
    })
}
