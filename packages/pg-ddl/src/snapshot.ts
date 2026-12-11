/**
 * Reads what is needed to recreate a database, a set of schemas or one relation from the system
 * catalogs, in a handful of round trips inside one read-only transaction.
 *
 * The session's search_path is emptied for the transaction (as pg_dump does), so every name the
 * server prints in a definition is schema-qualified and nothing in a user schema can stand in for a
 * catalog name. Objects that belong to an extension are left to CREATE EXTENSION.
 */
import { type DdlConnection, MIN_VERSION, PgVersion, jsonRows } from './conn.ts'
import type {
  AclEntry,
  Column,
  ColumnIdentity,
  CommentEntry,
  ConstraintObject,
  DbObject,
  FunctionObject,
  SequenceObject,
  Skipped,
  Snapshot,
  TableObject,
  TypeObject,
  ViewObject,
} from './model.ts'

export interface RelationRef {
  schema: string
  name: string
}

/** What to read. Nothing set: the whole database. */
export interface SnapshotScope {
  /** only these schemas */
  schemas?: string[]
  /** only this table, view, materialized view, foreign table or sequence, with what hangs on it */
  relation?: RelationRef
}

/** A PostgreSQL array literal of plain strings, for a text[] or oid[] parameter. */
function arrayLiteral(values: Array<string | number>): string {
  return `{${values.map((v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`
}

const cat = (name: string) => `'pg_catalog.${name}'::pg_catalog.regclass`

/** aclexplode as JSON, in stored order; SQL NULL stays null, an emptied ACL is []. */
const acl = (expr: string) =>
  `CASE WHEN ${expr} IS NULL THEN NULL ELSE coalesce((SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
     'grantor', pg_catalog.pg_get_userbyid(x.grantor),
     'grantee', CASE WHEN x.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(x.grantee) END,
     'privilege', x.privilege_type, 'grantable', x.is_grantable) ORDER BY x.ord)
   FROM pg_catalog.aclexplode(${expr}) WITH ORDINALITY AS x(grantor, grantee, privilege_type, is_grantable, ord)), '[]'::pg_catalog.json) END`

const notExtensionMember = (catalog: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend xd WHERE xd.classid = ${cat(catalog)} AND xd.objid = ${oid} AND xd.objsubid = 0 AND xd.deptype IN ('e', 'i'))`

/** `$1` is the schema list (text[] or NULL). */
const userSchema = (n: string) =>
  `${n}.nspname !~ '^pg_' AND ${n}.nspname <> 'information_schema' AND ($1::pg_catalog.text[] IS NULL OR ${n}.nspname = ANY ($1::pg_catalog.text[]))`

/** `$2` is the relation list (oid[] or NULL). */
const inRelations = (oid: string) => `($2::pg_catalog.oid[] IS NULL OR ${oid} = ANY ($2::pg_catalog.oid[]))`

const options = (expr: string) => `coalesce(pg_catalog.to_json(${expr}), '[]'::pg_catalog.json)`

const qualified = (ns: string, name: string) =>
  `pg_catalog.quote_ident(${ns}) || '.' || pg_catalog.quote_ident(${name})`

interface RelRow {
  oid: number
  schema: string
  name: string
  relkind: 'r' | 'p' | 'f' | 'v' | 'm' | 'S'
  persistence: string
  owner: string
  acl: AclEntry[] | null
  default_acl: AclEntry[]
  options: string[]
  toast_options: string[]
  am: string | null
  rls: boolean
  force_rls: boolean
  replident: 'd' | 'n' | 'f' | 'i'
  is_partition: boolean
  bound: string | null
  partkey: string | null
  of_type: string | null
  populated: boolean
  viewdef: string | null
  parents: Array<{ oid: number; schema: string; name: string }> | null
  foreign_table: { server: string; options: string[] } | null
  reltype: number
}

interface ColRow {
  relid: number
  name: string
  type: string
  collation: string | null
  notnull: boolean
  identity: '' | 'a' | 'd'
  generated: '' | 's' | 'v'
  islocal: boolean
  inhcount: number
  storage: string | null
  compression: string | null
  stat: number | null
  options: string[]
  fdw_options: string[]
  acl: AclEntry[] | null
  default_expr: string | null
  attrdef_oid: number | null
  nn: { oid: number; name: string; noinherit: boolean; validated: boolean; local: boolean } | null
}

interface SeqRow {
  oid: number
  schema: string
  name: string
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
  persistence: string
  owned: { oid: number; schema: string; table: string; column: string; deptype: string } | null
}

interface ConRow {
  oid: number
  name: string
  contype: ConstraintObject['variety']
  relid: number
  typid: number
  def: string
  local: boolean
  validated: boolean
  parent: number
  indid: number
  index_name: string | null
  index_options: string[]
  clustered: boolean | null
  replident: boolean | null
  parent_index: { schema: string; name: string } | null
}

const STORAGE: Record<string, string> = { p: 'PLAIN', e: 'EXTERNAL', m: 'MAIN', x: 'EXTENDED' }

export interface SnapshotOptions {
  /**
   * `false`: read inside the transaction the caller has open (a dump reads the schema and the rows
   * in one), which is left open and whose `search_path` is emptied for its remainder. Default: a
   * read-only transaction of the snapshot's own.
   */
  transaction?: boolean
}

/**
 * Takes the snapshot. Unless `options.transaction` is false the connection must be idle (no open
 * transaction); it is returned as it was.
 */
export async function snapshot(
  conn: DdlConnection,
  scope: SnapshotScope = {},
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  if (options.transaction === false) {
    await conn.query("SELECT pg_catalog.set_config('search_path', '', true)")
    return read(conn, scope)
  }
  await conn.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await conn.query("SELECT pg_catalog.set_config('search_path', '', true)")
    const result = await read(conn, scope)
    await conn.query('COMMIT')
    return result
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {})
    throw e
  }
}

async function read(conn: DdlConnection, scope: SnapshotScope): Promise<Snapshot> {
  const head = await conn.query(
    "SELECT pg_catalog.current_setting('server_version_num'), pg_catalog.current_database()",
  )
  const version = new PgVersion(Number(head[0]?.[0]))
  if (version.num < MIN_VERSION)
    throw new Error(`PostgreSQL ${version.major} is older than the oldest supported major, 15`)
  const database = head[0]?.[1] ?? ''

  const single = scope.relation !== undefined
  let relOids: number[] | null = null
  if (scope.relation) {
    const found = await conn.query(
      `SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','f','v','m','S')`,
      [scope.relation.schema, scope.relation.name],
    )
    const oid = found[0]?.[0]
    if (oid == null)
      throw new Error(`relation ${scope.relation.schema}.${scope.relation.name} does not exist`)
    const owned = await conn.query(
      `SELECT d.objid FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_class s ON s.oid = d.objid AND s.relkind = 'S'
        WHERE d.classid = ${cat('pg_class')} AND d.refclassid = ${cat('pg_class')} AND d.refobjid = $1::pg_catalog.oid
          AND d.deptype IN ('a', 'i')`,
      [oid],
    )
    relOids = [Number(oid), ...owned.map((r) => Number(r[0]))]
  }
  const p = [scope.schemas ? arrayLiteral(scope.schemas) : null, relOids ? arrayLiteral(relOids) : null]
  const p1 = [p[0] ?? null]
  const q = <T>(sql: string, values: Array<string | null> = p) => jsonRows<T>(conn, sql, values)

  const objects: DbObject[] = []
  const skipped: Skipped[] = []
  /** any catalog row → the object that creates it */
  const alias = new Map<string, string>()
  const byKey = new Map<string, DbObject>()
  const add = <T extends DbObject>(o: T): T => {
    objects.push(o)
    byKey.set(o.key, o)
    alias.set(o.key, o.key)
    return o
  }
  const base = { comments: [] as CommentEntry[], deps: [] as string[] }
  const fresh = () => ({ comments: [], deps: [] }) as typeof base

  // ---- schemas -------------------------------------------------------------------------------
  const schemaKey = new Map<string, string>()
  if (!single) {
    const rows = await q<{
      oid: number
      name: string
      owner: string
      acl: AclEntry[] | null
      default_acl: AclEntry[] | null
    }>(
      `SELECT n.oid, n.nspname AS name, pg_catalog.pg_get_userbyid(n.nspowner) AS owner, ${acl('n.nspacl')} AS acl,
              ${acl(`CASE WHEN n.nspname = 'public'
                      THEN (SELECT ip.initprivs FROM pg_catalog.pg_init_privs ip WHERE ip.objoid = n.oid AND ip.classoid = ${cat('pg_namespace')} AND ip.objsubid = 0)
                      ELSE pg_catalog.acldefault('n', n.nspowner) END`)} AS default_acl
         FROM pg_catalog.pg_namespace n
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_namespace', 'n.oid')}
        ORDER BY n.nspname`,
      p1,
    )
    for (const r of rows) {
      add({
        ...fresh(),
        key: `pg_namespace:${r.oid}`,
        kind: 'schema',
        schema: null,
        name: r.name,
        owner: r.owner,
        acl: r.acl,
        defaultAcl: r.default_acl ?? [],
      })
      schemaKey.set(r.name, `pg_namespace:${r.oid}`)
    }
  }

  // ---- extensions ----------------------------------------------------------------------------
  if (!single) {
    const rows = await q<{ oid: number; name: string; schema: string }>(
      `SELECT x.oid, x.extname AS name, n.nspname AS schema
         FROM pg_catalog.pg_extension x JOIN pg_catalog.pg_namespace n ON n.oid = x.extnamespace
        WHERE x.oid >= 16384 AND ($1::pg_catalog.text[] IS NULL OR n.nspname = ANY ($1::pg_catalog.text[]))
        ORDER BY x.extname`,
      p1,
    )
    for (const r of rows)
      add({ ...fresh(), key: `pg_extension:${r.oid}`, kind: 'extension', schema: r.schema, name: r.name })
  }

  // ---- relations -----------------------------------------------------------------------------
  const rels = await q<RelRow>(
    `SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind, c.relpersistence AS persistence,
            pg_catalog.pg_get_userbyid(c.relowner) AS owner, ${acl('c.relacl')} AS acl,
            ${acl("pg_catalog.acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::\"char\", c.relowner)")} AS default_acl,
            ${options('c.reloptions')} AS options,
            coalesce((SELECT pg_catalog.to_json(t.reloptions) FROM pg_catalog.pg_class t WHERE t.oid = c.reltoastrelid), '[]'::pg_catalog.json) AS toast_options,
            (SELECT am.amname FROM pg_catalog.pg_am am WHERE am.oid = c.relam AND c.relkind IN ('r', 'm', 'p')) AS am,
            c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.relreplident AS replident,
            c.relispartition AS is_partition, pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound,
            CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) END AS partkey,
            CASE WHEN c.reloftype <> 0 THEN pg_catalog.format_type(c.reloftype, NULL) END AS of_type,
            c.relispopulated AS populated, c.reltype,
            CASE WHEN c.relkind IN ('v', 'm') THEN pg_catalog.pg_get_viewdef(c.oid) END AS viewdef,
            (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('oid', pc.oid, 'schema', pn.nspname, 'name', pc.relname) ORDER BY i.inhseqno)
               FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent
               JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace WHERE i.inhrelid = c.oid) AS parents,
            (SELECT pg_catalog.json_build_object('server', s.srvname, 'options', ${options('ft.ftoptions')})
               FROM pg_catalog.pg_foreign_table ft JOIN pg_catalog.pg_foreign_server s ON s.oid = ft.ftserver
              WHERE ft.ftrelid = c.oid) AS foreign_table
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND ${userSchema('n')} AND ${inRelations('c.oid')}
        AND ${notExtensionMember('pg_class', 'c.oid')}
        AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                  WHERE d.classid = ${cat('pg_class')} AND d.objid = c.oid AND d.deptype = 'i'))
      ORDER BY c.oid`,
  )
  const tables = new Map<number, TableObject>()
  const views = new Map<number, ViewObject>()
  const sequences = new Map<number, SequenceObject>()
  for (const r of rels) {
    const key = `pg_class:${r.oid}`
    const common = {
      ...fresh(),
      key,
      schema: r.schema,
      name: r.name,
      owner: r.owner,
      acl: r.acl,
      defaultAcl: r.default_acl,
    }
    alias.set(`pg_type:${r.reltype}`, key)
    if (r.relkind === 'S') {
      sequences.set(
        r.oid,
        add({
          ...common,
          kind: 'sequence',
          unlogged: r.persistence === 'u',
          ownedBy: null,
          type: 'bigint',
          start: '1',
          increment: '1',
          min: '1',
          max: '9223372036854775807',
          cache: '1',
          cycle: false,
        }),
      )
    } else if (r.relkind === 'v' || r.relkind === 'm') {
      views.set(
        r.oid,
        add({
          ...common,
          kind: r.relkind === 'v' ? 'view' : 'materializedView',
          def: (r.viewdef ?? '').replace(/;\s*$/, ''),
          options: r.options,
          accessMethod: r.relkind === 'm' ? r.am : null,
          populated: r.populated,
          columns: [],
        }),
      )
    } else {
      tables.set(
        r.oid,
        add({
          ...common,
          kind: 'table',
          relkind: r.relkind,
          unlogged: r.persistence === 'u',
          columns: [],
          checks: [],
          parents: (r.parents ?? []).map((x) => ({
            schema: x.schema,
            name: x.name,
            key: `pg_class:${x.oid}`,
          })),
          isPartition: r.is_partition,
          partitionBound: r.bound,
          partitionKey: r.partkey,
          ofType: r.of_type,
          accessMethod: r.am,
          options: r.options,
          toastOptions: r.toast_options,
          rowSecurity: r.rls,
          forceRowSecurity: r.force_rls,
          replicaIdentity: r.replident,
          server: r.foreign_table?.server ?? null,
          foreignOptions: r.foreign_table?.options ?? [],
          defaultDeps: [],
          checkDeps: [],
        }),
      )
    }
  }

  // ---- sequences (their own, and the ones behind identity columns) ----------------------------
  const seqRows = await q<SeqRow>(
    `SELECT c.oid, n.nspname AS schema, c.relname AS name, pg_catalog.format_type(s.seqtypid, NULL) AS type,
            s.seqstart::pg_catalog.text AS start, s.seqincrement::pg_catalog.text AS increment,
            s.seqmin::pg_catalog.text AS min, s.seqmax::pg_catalog.text AS max, s.seqcache::pg_catalog.text AS cache,
            s.seqcycle AS cycle, c.relpersistence AS persistence,
            (SELECT pg_catalog.json_build_object('oid', t.oid, 'schema', tn.nspname, 'table', t.relname, 'column', a.attname, 'deptype', d.deptype)
               FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_class t ON t.oid = d.refobjid
               JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
               JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
              WHERE d.classid = ${cat('pg_class')} AND d.objid = c.oid AND d.refclassid = ${cat('pg_class')}
                AND d.deptype IN ('a', 'i') LIMIT 1) AS owned
       FROM pg_catalog.pg_sequence s JOIN pg_catalog.pg_class c ON c.oid = s.seqrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n')} AND ${inRelations('c.oid')}`,
  )
  /** table oid → column name → identity sequence */
  const identities = new Map<number, Map<string, SeqRow>>()
  for (const r of seqRows) {
    const opts = {
      type: r.type,
      start: r.start,
      increment: r.increment,
      min: r.min,
      max: r.max,
      cache: r.cache,
      cycle: r.cycle,
    }
    const seq = sequences.get(r.oid)
    if (seq) {
      Object.assign(seq, opts)
      if (r.owned?.deptype === 'a')
        seq.ownedBy = {
          schema: r.owned.schema,
          table: r.owned.table,
          column: r.owned.column,
          tableKey: `pg_class:${r.owned.oid}`,
        }
    } else if (r.owned?.deptype === 'i') {
      const m = identities.get(r.owned.oid) ?? new Map<string, SeqRow>()
      identities.set(r.owned.oid, m)
      m.set(r.owned.column, r)
    }
  }

  // ---- composite types need their relation's oid before the columns are read ------------------
  const typeRows = single
    ? []
    : await q<{
        oid: number
        schema: string
        name: string
        typtype: string
        typrelid: number
        owner: string
        acl: AclEntry[] | null
        default_acl: AclEntry[]
        labels: string[] | null
        basetype: string | null
        notnull: boolean
        default_expr: string | null
        collation: string | null
        range: {
          subtype: string
          opclass: string | null
          collation: string | null
          canonical: string
          subdiff: string
          multirange: string | null
        } | null
        is_shell: boolean
        base: Record<string, string | number | boolean | null> | null
      }>(
        `SELECT t.oid, n.nspname AS schema, t.typname AS name, t.typtype, t.typrelid,
                pg_catalog.pg_get_userbyid(t.typowner) AS owner, ${acl('t.typacl')} AS acl,
                ${acl("pg_catalog.acldefault('T', t.typowner)")} AS default_acl,
                (SELECT pg_catalog.json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid) AS labels,
                CASE WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) END AS basetype,
                t.typnotnull AS notnull,
                CASE WHEN t.typtype = 'd' THEN coalesce(pg_catalog.pg_get_expr(t.typdefaultbin, 0), t.typdefault) END AS default_expr,
                CASE WHEN t.typtype = 'd' AND t.typcollation <> 0
                      AND t.typcollation <> (SELECT b.typcollation FROM pg_catalog.pg_type b WHERE b.oid = t.typbasetype)
                     THEN (SELECT ${qualified('cn.nspname', 'co.collname')} FROM pg_catalog.pg_collation co
                            JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = t.typcollation) END AS collation,
                (SELECT pg_catalog.json_build_object(
                          'subtype', pg_catalog.format_type(r.rngsubtype, NULL),
                          'opclass', (SELECT CASE WHEN NOT oc.opcdefault THEN ${qualified('ocn.nspname', 'oc.opcname')} END
                                        FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_namespace ocn ON ocn.oid = oc.opcnamespace WHERE oc.oid = r.rngsubopc),
                          'collation', (SELECT ${qualified('cn.nspname', 'co.collname')} FROM pg_catalog.pg_collation co
                                          JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
                                         WHERE co.oid = r.rngcollation AND r.rngcollation <> (SELECT st.typcollation FROM pg_catalog.pg_type st WHERE st.oid = r.rngsubtype)),
                          'canonical', r.rngcanonical::pg_catalog.regproc::pg_catalog.text,
                          'subdiff', r.rngsubdiff::pg_catalog.regproc::pg_catalog.text,
                          'multirange', (SELECT ${qualified('mn.nspname', 'mt.typname')} FROM pg_catalog.pg_type mt
                                           JOIN pg_catalog.pg_namespace mn ON mn.oid = mt.typnamespace WHERE mt.oid = r.rngmultitypid))
                   FROM pg_catalog.pg_range r WHERE r.rngtypid = t.oid) AS range,
                NOT t.typisdefined AS is_shell,
                CASE WHEN t.typtype = 'b' AND t.typisdefined THEN pg_catalog.json_build_object(
                  'len', t.typlen, 'byval', t.typbyval, 'align', t.typalign, 'storage', t.typstorage,
                  'category', t.typcategory, 'preferred', t.typispreferred, 'delim', t.typdelim, 'default', t.typdefault,
                  'input', t.typinput::pg_catalog.regproc::pg_catalog.text, 'output', t.typoutput::pg_catalog.regproc::pg_catalog.text,
                  'receive', t.typreceive::pg_catalog.regproc::pg_catalog.text, 'send', t.typsend::pg_catalog.regproc::pg_catalog.text,
                  'typmod_in', t.typmodin::pg_catalog.regproc::pg_catalog.text, 'typmod_out', t.typmodout::pg_catalog.regproc::pg_catalog.text,
                  'analyze', t.typanalyze::pg_catalog.regproc::pg_catalog.text, 'subscript', t.typsubscript::pg_catalog.regproc::pg_catalog.text,
                  'element', CASE WHEN t.typelem <> 0 THEN pg_catalog.format_type(t.typelem, NULL) END,
                  'collatable', t.typcollation <> 0) END AS base
           FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
          WHERE ${userSchema('n')} AND ${notExtensionMember('pg_type', 't.oid')}
            AND t.typtype IN ('e', 'd', 'r', 'c', 'b', 'p')
            AND NOT (t.typcategory = 'A' AND t.typelem <> 0 AND t.typtype = 'b' AND EXISTS (SELECT 1 FROM pg_catalog.pg_type el WHERE el.typarray = t.oid))
            AND (t.typrelid = 0 OR (SELECT c.relkind FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid) = 'c')
          ORDER BY t.oid`,
        p1,
      )
  const types = new Map<number, TypeObject>()
  const compositeRel = new Map<number, TypeObject>()
  for (const r of typeRows) {
    const baseOptions: Array<[string, string]> = []
    if (r.base) {
      const b = r.base
      const fn = (key: string, name: string) => {
        if (typeof b[key] === 'string' && b[key] !== '-') baseOptions.push([name, b[key] as string])
      }
      baseOptions.push(['INTERNALLENGTH', Number(b.len) < 0 ? 'variable' : String(b.len)])
      fn('input', 'INPUT')
      fn('output', 'OUTPUT')
      fn('receive', 'RECEIVE')
      fn('send', 'SEND')
      fn('typmod_in', 'TYPMOD_IN')
      fn('typmod_out', 'TYPMOD_OUT')
      fn('analyze', 'ANALYZE')
      fn('subscript', 'SUBSCRIPT')
      if (b.collatable) baseOptions.push(['COLLATABLE', 'true'])
      if (b.element != null) baseOptions.push(['ELEMENT', String(b.element)])
      const text = (v: unknown) => `'${String(v).replace(/'/g, "''")}'`
      if (b.category !== 'U') baseOptions.push(['CATEGORY', text(b.category)])
      if (b.preferred) baseOptions.push(['PREFERRED', 'true'])
      if (b.delim !== ',') baseOptions.push(['DELIMITER', text(b.delim)])
      if (b.default != null) baseOptions.push(['DEFAULT', text(b.default)])
      baseOptions.push([
        'ALIGNMENT',
        { c: 'char', s: 'int2', i: 'int4', d: 'double' }[String(b.align)] ?? 'int4',
      ])
      baseOptions.push([
        'STORAGE',
        { p: 'plain', e: 'external', x: 'extended', m: 'main' }[String(b.storage)] ?? 'plain',
      ])
      if (b.byval) baseOptions.push(['PASSEDBYVALUE', ''])
    }
    const t = add<TypeObject>({
      ...fresh(),
      key: `pg_type:${r.oid}`,
      kind: 'type',
      schema: r.schema,
      name: r.name,
      owner: r.owner,
      acl: r.acl,
      defaultAcl: r.default_acl,
      variety: (r.typtype === 'p' || r.is_shell ? 's' : r.typtype) as TypeObject['variety'],
      baseOptions,
      labels: r.labels ?? [],
      attributes: [],
      baseType: r.basetype,
      notNull: r.notnull,
      defaultExpr: r.default_expr,
      collation: r.collation ?? r.range?.collation ?? null,
      notNullName: null,
      constraints: [],
      subtype: r.range?.subtype ?? null,
      subtypeOpclass: r.range?.opclass ?? null,
      canonical: r.range && r.range.canonical !== '-' ? r.range.canonical : null,
      subtypeDiff: r.range && r.range.subdiff !== '-' ? r.range.subdiff : null,
      multirangeName: r.range?.multirange ?? null,
    })
    types.set(r.oid, t)
    if (r.typrelid) {
      compositeRel.set(r.typrelid, t)
      alias.set(`pg_class:${r.typrelid}`, t.key)
    }
  }

  // ---- columns -------------------------------------------------------------------------------
  const cols = await q<ColRow>(
    `SELECT a.attrelid AS relid, a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            CASE WHEN a.attcollation <> t.typcollation AND a.attcollation <> 0
                 THEN (SELECT ${qualified('cn.nspname', 'co.collname')} FROM pg_catalog.pg_collation co
                        JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) END AS collation,
            a.attnotnull AS notnull, a.attidentity AS identity, a.attgenerated AS generated,
            a.attislocal AS islocal, a.attinhcount AS inhcount,
            CASE WHEN a.attstorage <> t.typstorage THEN a.attstorage END AS storage,
            nullif(a.attcompression, '') AS compression,
            ${version.atLeast(17) ? 'a.attstattarget' : 'nullif(a.attstattarget, -1)'} AS stat,
            -- pg_attver is the server's own bookkeeping in recent minor releases, not an option to set
            coalesce((SELECT pg_catalog.json_agg(o.opt ORDER BY o.ord) FROM pg_catalog.unnest(a.attoptions) WITH ORDINALITY AS o(opt, ord)
                       WHERE o.opt !~ '^pg_attver='), '[]'::pg_catalog.json) AS options, ${options('a.attfdwoptions')} AS fdw_options,
            ${acl('a.attacl')} AS acl,
            pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr, d.oid AS attrdef_oid,
            ${
              version.atLeast(18)
                ? `(SELECT pg_catalog.json_build_object('oid', k.oid, 'name', k.conname, 'noinherit', k.connoinherit, 'validated', k.convalidated, 'local', k.conislocal)
                      FROM pg_catalog.pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype = 'n' AND k.conkey[1] = a.attnum)`
                : 'NULL::pg_catalog.json'
            } AS nn
       FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f', 'c', 'v', 'm')
        AND ${userSchema('n')} AND ${inRelations('c.oid')}
      ORDER BY a.attrelid, a.attnum`,
  )
  for (const r of cols) {
    const composite = compositeRel.get(r.relid)
    if (composite) {
      composite.attributes.push({ name: r.name, type: r.type, collation: r.collation })
      continue
    }
    const storage = r.storage ? (STORAGE[r.storage] ?? null) : null
    const compression = r.compression === 'p' ? 'pglz' : r.compression === 'l' ? 'lz4' : null
    const statistics = r.stat != null && r.stat >= 0 ? r.stat : null
    const view = views.get(r.relid)
    if (view) {
      view.columns.push({
        name: r.name,
        type: r.type,
        collation: r.collation,
        defaultExpr: r.default_expr,
        storage,
        compression,
        statistics,
        options: r.options,
      })
      if (r.attrdef_oid != null) alias.set(`pg_attrdef:${r.attrdef_oid}`, view.key)
      continue
    }
    const table = tables.get(r.relid)
    if (!table) continue
    if (r.attrdef_oid != null) alias.set(`pg_attrdef:${r.attrdef_oid}`, table.key)
    const idSeq = r.identity ? identities.get(r.relid)?.get(r.name) : undefined
    let identity: ColumnIdentity | null = null
    if (r.identity && idSeq)
      identity = {
        generation: r.identity,
        unlogged: idSeq.persistence === 'u',
        sequenceSchema: idSeq.schema,
        sequenceName: idSeq.name,
        type: idSeq.type,
        start: idSeq.start,
        increment: idSeq.increment,
        min: idSeq.min,
        max: idSeq.max,
        cache: idSeq.cache,
        cycle: idSeq.cycle,
      }
    // an unvalidated not-null constraint (18+) is added after the table, like any NOT VALID one
    const validNn = r.nn?.validated ?? true
    if (r.nn && validNn) alias.set(`pg_constraint:${r.nn.oid}`, table.key)
    const column: Column = {
      name: r.name,
      type: r.type,
      collation: r.collation,
      notNull: r.notnull && validNn,
      notNullConstraint:
        r.nn && validNn ? { name: r.nn.name, noInherit: r.nn.noinherit, local: r.nn.local } : null,
      defaultExpr: r.default_expr,
      generated: r.generated,
      identity,
      local: r.islocal,
      inherited: r.inhcount > 0,
      storage,
      compression,
      statistics,
      options: r.options,
      fdwOptions: r.fdw_options,
      acl: r.acl,
    }
    table.columns.push(column)
  }

  // the parents that are outside the scope: a child's script says where it differs from them
  const outside = new Set<number>()
  for (const t of tables.values())
    for (const parent of t.parents) {
      const oid = Number(parent.key.split(':')[1])
      if (!tables.has(oid)) outside.add(oid)
    }
  if (outside.size > 0) {
    const rows = await q<{
      relid: number
      name: string
      default_expr: string | null
      generated: '' | 's' | 'v'
      notnull: boolean
    }>(
      `SELECT a.attrelid AS relid, a.attname AS name, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr,
              a.attgenerated AS generated, a.attnotnull AS notnull
         FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = ANY ($1::pg_catalog.oid[]) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attrelid, a.attnum`,
      [arrayLiteral([...outside])],
    )
    for (const t of tables.values())
      for (const parent of t.parents) {
        const oid = Number(parent.key.split(':')[1])
        if (outside.has(oid))
          parent.columns = rows
            .filter((r) => r.relid === oid)
            .map((r) => ({
              name: r.name,
              defaultExpr: r.default_expr,
              generated: r.generated,
              notNull: r.notnull,
            }))
      }
  }

  // ---- constraints ---------------------------------------------------------------------------
  const cons = await q<ConRow>(
    `SELECT k.oid, k.conname AS name, k.contype, k.conrelid AS relid, k.contypid AS typid,
            pg_catalog.pg_get_constraintdef(k.oid) AS def, k.conislocal AS local, k.convalidated AS validated,
            k.conparentid AS parent, k.conindid AS indid,
            ic.relname AS index_name, ${options('ic.reloptions')} AS index_options,
            i.indisclustered AS clustered, i.indisreplident AS replident,
            (SELECT pg_catalog.json_build_object('schema', pn.nspname, 'name', pc.relname)
               FROM pg_catalog.pg_inherits h JOIN pg_catalog.pg_class pc ON pc.oid = h.inhparent
               JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
              WHERE h.inhrelid = k.conindid AND k.contype IN ('p', 'u', 'x')) AS parent_index
       FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_namespace n ON n.oid = k.connamespace
       LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid AND k.contype IN ('p', 'u', 'x')
       LEFT JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      WHERE k.contype IN ('p', 'u', 'x', 'f', 'c', 'n') AND ${userSchema('n')}
        AND ($2::pg_catalog.oid[] IS NULL OR k.conrelid = ANY ($2::pg_catalog.oid[]))
      ORDER BY k.conrelid, k.contypid, k.conname`,
  )
  for (const r of cons) {
    if (r.typid) {
      const type = types.get(r.typid)
      if (!type) continue
      alias.set(`pg_constraint:${r.oid}`, type.key)
      // a domain's NOT NULL is a constraint row from 17 on
      if (r.contype === 'n') type.notNullName = r.name
      if (r.contype !== 'c') continue
      type.constraints.push({ name: r.name, def: r.def, validated: r.validated })
      alias.set(`pg_constraint:${r.oid}`, type.key)
      continue
    }
    const table = tables.get(r.relid)
    if (!table) continue
    const key = `pg_constraint:${r.oid}`
    if (r.contype === 'n') {
      // a valid one is written with its column; one that is not comes from the parent when inherited
      if (r.validated || !r.local) continue
    } else if (r.contype === 'c') {
      // an inherited one that is not valid yet comes from the parent, where it is added later
      if (!r.local && !r.validated) continue
      if (r.validated) {
        table.checks.push({ name: r.name, def: r.def, local: r.local })
        alias.set(key, table.key)
        continue
      }
    } else if (r.contype === 'f') {
      if (r.parent) continue // the copy of a partitioned table's foreign key
    }
    add<ConstraintObject>({
      ...fresh(),
      key,
      kind: 'constraint',
      schema: table.schema,
      name: r.name,
      variety: r.contype,
      tableSchema: table.schema ?? '',
      tableName: table.name,
      tableKey: table.key,
      tableIsPartitioned: table.relkind === 'p',
      def: r.def,
      indexName: r.index_name,
      ...(r.index_name !== null && r.index_options.length > 0 ? { indexOptions: r.index_options } : {}),
      parentIndex: r.parent_index,
      clustered: r.clustered ?? false,
      replicaIdentity: r.replident ?? false,
    })
    if (r.contype === 'p' || r.contype === 'u' || r.contype === 'x') alias.set(`pg_class:${r.indid}`, key)
  }

  // ---- indexes that are not behind a constraint ----------------------------------------------
  const idx = await q<{
    oid: number
    relid: number
    schema: string
    name: string
    def: string
    clustered: boolean
    replident: boolean
    parent: { schema: string; name: string } | null
  }>(
    `SELECT i.indexrelid AS oid, i.indrelid AS relid, n.nspname AS schema, c.relname AS name,
            pg_catalog.pg_get_indexdef(i.indexrelid) AS def, i.indisclustered AS clustered, i.indisreplident AS replident,
            (SELECT pg_catalog.json_build_object('schema', pn.nspname, 'name', pc.relname)
               FROM pg_catalog.pg_inherits h JOIN pg_catalog.pg_class pc ON pc.oid = h.inhparent
               JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace WHERE h.inhrelid = i.indexrelid) AS parent
       FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n')} AND ${inRelations('i.indrelid')}
        AND (i.indisvalid OR c.relkind = 'I')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
                         WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p', 'u', 'x'))
      ORDER BY n.nspname, c.relname`,
  )
  for (const r of idx) {
    const owner = tables.get(r.relid) ?? views.get(r.relid)
    if (!owner) continue
    add({
      ...fresh(),
      key: `pg_class:${r.oid}`,
      kind: 'index',
      schema: r.schema,
      name: r.name,
      tableSchema: owner.schema ?? '',
      tableName: owner.name,
      tableKey: owner.key,
      def: r.def,
      parentIndex: r.parent,
      clustered: r.clustered,
      replicaIdentity: r.replident,
    })
  }

  // ---- what hangs on a relation: triggers, rules, policies, statistics -------------------------
  const relOf = (oid: number) => tables.get(oid) ?? views.get(oid)
  // a partition's copy of its parent's trigger is read only when it is switched differently
  for (const r of await q<{
    oid: number
    relid: number
    name: string
    def: string | null
    enabled: string
    tgparent: number
  }>(
    `SELECT t.oid, t.tgrelid AS relid, t.tgname AS name, t.tgenabled AS enabled, t.tgparentid AS tgparent,
            CASE WHEN t.tgparentid = 0 THEN pg_catalog.pg_get_triggerdef(t.oid) END AS def
       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n')} AND ${inRelations('t.tgrelid')}
        AND ((NOT t.tgisinternal AND t.tgparentid = 0)
          OR (t.tgparentid <> 0 AND t.tgenabled <> (SELECT pt.tgenabled FROM pg_catalog.pg_trigger pt WHERE pt.oid = t.tgparentid)))
      ORDER BY n.nspname, c.relname, t.tgname`,
  )) {
    const rel = relOf(r.relid)
    if (!rel) continue
    add({
      ...fresh(),
      key: `pg_trigger:${r.oid}`,
      kind: 'trigger',
      schema: rel.schema,
      name: r.name,
      tableSchema: rel.schema ?? '',
      tableName: rel.name,
      def: r.def,
      enabled: r.enabled,
      parentKey: r.tgparent ? `pg_trigger:${r.tgparent}` : null,
    })
  }
  for (const r of await q<{ oid: number; relid: number; name: string; def: string; enabled: string }>(
    `SELECT r.oid, r.ev_class AS relid, r.rulename AS name, pg_catalog.pg_get_ruledef(r.oid) AS def, r.ev_enabled AS enabled
       FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class c ON c.oid = r.ev_class
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n')} AND ${inRelations('r.ev_class')}
      ORDER BY n.nspname, c.relname, r.rulename`,
  )) {
    const rel = relOf(r.relid)
    if (!rel) continue
    if (r.name === '_RETURN') {
      alias.set(`pg_rewrite:${r.oid}`, rel.key)
      continue
    }
    add({
      ...fresh(),
      key: `pg_rewrite:${r.oid}`,
      kind: 'rule',
      schema: rel.schema,
      name: r.name,
      tableSchema: rel.schema ?? '',
      tableName: rel.name,
      def: r.def.replace(/;\s*$/, ''),
      enabled: r.enabled,
    })
  }
  for (const r of await q<{
    oid: number
    relid: number
    name: string
    cmd: string
    permissive: boolean
    roles: string[] | null
    qual: string | null
    with_check: string | null
  }>(
    `SELECT p.oid, p.polrelid AS relid, p.polname AS name, p.polcmd AS cmd, p.polpermissive AS permissive,
            (SELECT pg_catalog.json_agg(pg_catalog.pg_get_userbyid(r) ORDER BY o) FROM pg_catalog.unnest(p.polroles) WITH ORDINALITY AS u(r, o) WHERE r <> 0) AS roles,
            pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
       FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n')} AND ${inRelations('p.polrelid')}
      ORDER BY n.nspname, c.relname, p.polname`,
  )) {
    const rel = relOf(r.relid)
    if (!rel) continue
    add({
      ...fresh(),
      key: `pg_policy:${r.oid}`,
      kind: 'policy',
      schema: rel.schema,
      name: r.name,
      tableSchema: rel.schema ?? '',
      tableName: rel.name,
      command: r.cmd,
      permissive: r.permissive,
      roles: r.roles ?? [],
      using: r.qual,
      withCheck: r.with_check,
    })
  }
  for (const r of await q<{
    oid: number
    schema: string
    name: string
    owner: string
    def: string
    target: number | null
  }>(
    `SELECT s.oid, n.nspname AS schema, s.stxname AS name, pg_catalog.pg_get_userbyid(s.stxowner) AS owner,
            pg_catalog.pg_get_statisticsobjdef(s.oid) AS def,
            ${version.atLeast(17) ? 's.stxstattarget' : 'nullif(s.stxstattarget, -1)'} AS target
       FROM pg_catalog.pg_statistic_ext s JOIN pg_catalog.pg_namespace n ON n.oid = s.stxnamespace
      WHERE ${userSchema('n')} AND ${inRelations('s.stxrelid')}
      ORDER BY n.nspname, s.stxname`,
  ))
    add({
      ...fresh(),
      key: `pg_statistic_ext:${r.oid}`,
      kind: 'statistics',
      schema: r.schema,
      name: r.name,
      owner: r.owner,
      def: r.def,
      target: r.target,
    })

  if (!single) await readDatabaseObjects()
  else {
    // the publications the relation is in: recreating it has to put it back
    for (const r of await q<{
      oid: number
      name: string
      tables: Array<{ schema: string; name: string; columns: string[] | null; qual: string | null }>
    }>(
      `SELECT p.oid, p.pubname AS name,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('schema', n.nspname, 'name', c.relname,
                        'columns', (SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
                                     WHERE a.attrelid = r.prrelid AND a.attnum = ANY (r.prattrs)),
                        'qual', pg_catalog.pg_get_expr(r.prqual, r.prrelid)) ORDER BY n.nspname, c.relname)
                 FROM pg_catalog.pg_publication_rel r JOIN pg_catalog.pg_class c ON c.oid = r.prrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE r.prpubid = p.oid AND r.prrelid = ANY ($1::pg_catalog.oid[])) AS tables
         FROM pg_catalog.pg_publication p
        WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_publication_rel r WHERE r.prpubid = p.oid AND r.prrelid = ANY ($1::pg_catalog.oid[]))
        ORDER BY p.pubname`,
      [p[1] ?? null],
    ))
      add({
        ...fresh(),
        key: `pg_publication:${r.oid}`,
        kind: 'publication',
        create: false,
        schema: null,
        name: r.name,
        allTables: false,
        allSequences: false,
        publish: [],
        viaRoot: false,
        generatedColumns: null,
        tables: r.tables.map((t) => ({ schema: t.schema, name: t.name, columns: t.columns, where: t.qual })),
        schemas: [],
      })
  }

  async function readDatabaseObjects() {
    // ---- functions, procedures, aggregates ---------------------------------------------------
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      prokind: FunctionObject['variety']
      args: string
      full_args: string
      def: string | null
      owner: string
      acl: AclEntry[] | null
      default_acl: AclEntry[]
      agg: Record<string, string | number | boolean | null> | null
      parallel: string
      support: string
    }>(
      `SELECT p.oid, n.nspname AS schema, p.proname AS name, p.prokind,
              pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
              pg_catalog.pg_get_function_arguments(p.oid) AS full_args,
              CASE WHEN p.prokind <> 'a' THEN pg_catalog.pg_get_functiondef(p.oid) END AS def,
              pg_catalog.pg_get_userbyid(p.proowner) AS owner, ${acl('p.proacl')} AS acl,
              ${acl("pg_catalog.acldefault('f', p.proowner)")} AS default_acl, p.proparallel AS parallel, p.prosupport::pg_catalog.regproc::pg_catalog.text AS support,
              (SELECT pg_catalog.json_build_object(
                  'kind', a.aggkind, 'sfunc', a.aggtransfn::pg_catalog.regproc::pg_catalog.text,
                  'stype', pg_catalog.format_type(a.aggtranstype, NULL), 'sspace', a.aggtransspace,
                  'finalfunc', a.aggfinalfn::pg_catalog.regproc::pg_catalog.text, 'finalextra', a.aggfinalextra, 'finalmodify', a.aggfinalmodify,
                  'combinefunc', a.aggcombinefn::pg_catalog.regproc::pg_catalog.text,
                  'serialfunc', a.aggserialfn::pg_catalog.regproc::pg_catalog.text,
                  'deserialfunc', a.aggdeserialfn::pg_catalog.regproc::pg_catalog.text,
                  'initcond', a.agginitval,
                  'msfunc', a.aggmtransfn::pg_catalog.regproc::pg_catalog.text,
                  'minvfunc', a.aggminvtransfn::pg_catalog.regproc::pg_catalog.text,
                  'mstype', CASE WHEN a.aggmtranstype <> 0 THEN pg_catalog.format_type(a.aggmtranstype, NULL) END,
                  'msspace', a.aggmtransspace,
                  'mfinalfunc', a.aggmfinalfn::pg_catalog.regproc::pg_catalog.text, 'mfinalextra', a.aggmfinalextra, 'mfinalmodify', a.aggmfinalmodify,
                  'minitcond', a.aggminitval,
                  'sortop', CASE WHEN a.aggsortop <> 0 THEN (SELECT 'OPERATOR(' || pg_catalog.quote_ident(sn.nspname) || '.' || so.oprname || ')'
                                 FROM pg_catalog.pg_operator so JOIN pg_catalog.pg_namespace sn ON sn.oid = so.oprnamespace WHERE so.oid = a.aggsortop) END)
                 FROM pg_catalog.pg_aggregate a WHERE a.aggfnoid = p.oid) AS agg
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_proc', 'p.oid')}
        ORDER BY p.oid`,
      p1,
    )) {
      let aggregate: FunctionObject['aggregate'] = null
      if (r.prokind === 'a' && r.agg) {
        const a = r.agg
        const o: Array<[string, string]> = []
        const fn = (key: string, opt: string) => {
          if (typeof a[key] === 'string' && a[key] !== '-') o.push([opt, a[key] as string])
        }
        const modify = (v: unknown) => (v === 'r' ? 'READ_ONLY' : v === 's' ? 'SHAREABLE' : 'READ_WRITE')
        fn('sfunc', 'SFUNC')
        o.push(['STYPE', String(a.stype)])
        if (Number(a.sspace) !== 0) o.push(['SSPACE', String(a.sspace)])
        fn('finalfunc', 'FINALFUNC')
        if (a.finalextra) o.push(['FINALFUNC_EXTRA', ''])
        const defaultModify = a.kind === 'n' ? 'r' : 'w'
        if (a.finalfunc !== '-' && a.finalmodify !== defaultModify)
          o.push(['FINALFUNC_MODIFY', modify(a.finalmodify)])
        fn('combinefunc', 'COMBINEFUNC')
        fn('serialfunc', 'SERIALFUNC')
        fn('deserialfunc', 'DESERIALFUNC')
        if (a.initcond != null) o.push(['INITCOND', `'${String(a.initcond).replace(/'/g, "''")}'`])
        fn('msfunc', 'MSFUNC')
        fn('minvfunc', 'MINVFUNC')
        if (a.mstype != null) o.push(['MSTYPE', String(a.mstype)])
        if (Number(a.msspace) !== 0) o.push(['MSSPACE', String(a.msspace)])
        fn('mfinalfunc', 'MFINALFUNC')
        if (a.mfinalextra) o.push(['MFINALFUNC_EXTRA', ''])
        if (a.mfinalfunc !== '-' && a.mfinalmodify !== defaultModify)
          o.push(['MFINALFUNC_MODIFY', modify(a.mfinalmodify)])
        if (a.minitcond != null) o.push(['MINITCOND', `'${String(a.minitcond).replace(/'/g, "''")}'`])
        if (a.sortop != null) o.push(['SORTOP', String(a.sortop)])
        if (a.kind === 'h') o.push(['HYPOTHETICAL', ''])
        if (r.parallel === 's') o.push(['PARALLEL', 'SAFE'])
        else if (r.parallel === 'r') o.push(['PARALLEL', 'RESTRICTED'])
        // an aggregate can name a planner support function from 19 on
        if (version.atLeast(19) && r.support !== '-') o.push(['SUPPORT', r.support])
        aggregate = { arguments: r.full_args === '' ? '*' : r.full_args, options: o }
      }
      add({
        ...fresh(),
        key: `pg_proc:${r.oid}`,
        kind: 'function',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        acl: r.acl,
        defaultAcl: r.default_acl,
        variety: r.prokind,
        identityArguments: r.args,
        def: r.def?.replace(/\s+$/, '') ?? null,
        aggregate,
      })
    }

    // ---- collations ----------------------------------------------------------------------------
    const locale = version.atLeast(17) ? 'c.colllocale' : 'c.colliculocale'
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      provider: 'c' | 'i' | 'b' | 'd'
      deterministic: boolean
      collate: string | null
      ctype: string | null
      locale: string | null
      rules: string | null
    }>(
      `SELECT c.oid, n.nspname AS schema, c.collname AS name, pg_catalog.pg_get_userbyid(c.collowner) AS owner,
              c.collprovider AS provider, c.collisdeterministic AS deterministic, c.collcollate AS collate,
              c.collctype AS ctype, ${locale} AS locale, ${version.atLeast(16) ? 'c.collicurules' : 'NULL::pg_catalog.text'} AS rules
         FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid = c.collnamespace
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_collation', 'c.oid')}
        ORDER BY n.nspname, c.collname`,
      p1,
    ))
      add({
        ...fresh(),
        key: `pg_collation:${r.oid}`,
        kind: 'collation',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        provider: r.provider,
        deterministic: r.deterministic,
        collate: r.collate,
        ctype: r.ctype,
        locale: r.locale,
        rules: r.rules,
      })

    // ---- operators -----------------------------------------------------------------------------
    const opRef = (col: string) =>
      `(SELECT 'OPERATOR(' || pg_catalog.quote_ident(xn.nspname) || '.' || x.oprname || ')' FROM pg_catalog.pg_operator x
          JOIN pg_catalog.pg_namespace xn ON xn.oid = x.oprnamespace WHERE x.oid = ${col})`
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      left_type: string | null
      right_type: string | null
      proc: string
      commutator: string | null
      negator: string | null
      restrict: string
      join_proc: string
      hashes: boolean
      merges: boolean
    }>(
      `SELECT o.oid, n.nspname AS schema, o.oprname AS name, pg_catalog.pg_get_userbyid(o.oprowner) AS owner,
              CASE WHEN o.oprleft <> 0 THEN pg_catalog.format_type(o.oprleft, NULL) END AS left_type,
              CASE WHEN o.oprright <> 0 THEN pg_catalog.format_type(o.oprright, NULL) END AS right_type,
              o.oprcode::pg_catalog.regproc::pg_catalog.text AS proc,
              ${opRef('o.oprcom')} AS commutator, ${opRef('o.oprnegate')} AS negator,
              o.oprrest::pg_catalog.regproc::pg_catalog.text AS restrict, o.oprjoin::pg_catalog.regproc::pg_catalog.text AS join_proc,
              o.oprcanhash AS hashes, o.oprcanmerge AS merges
         FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace
        WHERE o.oprcode <> 0 AND ${userSchema('n')} AND ${notExtensionMember('pg_operator', 'o.oid')}
        ORDER BY o.oid`,
      p1,
    ))
      add({
        ...fresh(),
        key: `pg_operator:${r.oid}`,
        kind: 'operator',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        left: r.left_type,
        right: r.right_type,
        procedure: r.proc,
        commutator: r.commutator,
        negator: r.negator,
        restrict: r.restrict === '-' ? null : r.restrict,
        join: r.join_proc === '-' ? null : r.join_proc,
        hashes: r.hashes,
        merges: r.merges,
      })

    // ---- operator families and classes -------------------------------------------------------------
    const memberRows = await q<{
      oid: number
      cls: string
      family: number
      class: number | null
      text: string
    }>(
      `SELECT m.oid, m.cls, m.family, m.text,
              (SELECT d.refobjid FROM pg_catalog.pg_depend d WHERE d.classid = m.clsoid AND d.objid = m.oid
                  AND d.refclassid = ${cat('pg_opclass')} LIMIT 1) AS class
         FROM (SELECT o.oid, 'pg_amop' AS cls, ${cat('pg_amop')} AS clsoid, o.amopfamily AS family, 0 AS kind, o.amopstrategy AS num,
                      o.amoplefttype AS l, o.amoprighttype AS r,
                      'OPERATOR ' || o.amopstrategy || ' ' || o.amopopr::pg_catalog.regoperator::pg_catalog.text ||
                      CASE WHEN o.amoppurpose = 'o' THEN (SELECT ' FOR ORDER BY ' || ${qualified('sn.nspname', 'sf.opfname')}
                             FROM pg_catalog.pg_opfamily sf JOIN pg_catalog.pg_namespace sn ON sn.oid = sf.opfnamespace WHERE sf.oid = o.amopsortfamily)
                           ELSE '' END AS text
                 FROM pg_catalog.pg_amop o
               UNION ALL
               SELECT p.oid, 'pg_amproc', ${cat('pg_amproc')}, p.amprocfamily, 1, p.amprocnum, p.amproclefttype, p.amprocrighttype,
                      'FUNCTION ' || p.amprocnum || ' (' || pg_catalog.format_type(p.amproclefttype, NULL) || ', ' ||
                      pg_catalog.format_type(p.amprocrighttype, NULL) || ') ' || p.amproc::pg_catalog.regprocedure::pg_catalog.text
                 FROM pg_catalog.pg_amproc p) m
         JOIN pg_catalog.pg_opfamily f ON f.oid = m.family JOIN pg_catalog.pg_namespace n ON n.oid = f.opfnamespace
        WHERE f.oid >= 16384 AND ${userSchema('n')}
        ORDER BY m.family, m.kind, m.num, pg_catalog.format_type(m.l, NULL), pg_catalog.format_type(m.r, NULL)`,
      p1,
    )
    for (const r of await q<{ oid: number; schema: string; name: string; owner: string; am: string }>(
      `SELECT f.oid, n.nspname AS schema, f.opfname AS name, pg_catalog.pg_get_userbyid(f.opfowner) AS owner, a.amname AS am
         FROM pg_catalog.pg_opfamily f JOIN pg_catalog.pg_namespace n ON n.oid = f.opfnamespace
         JOIN pg_catalog.pg_am a ON a.oid = f.opfmethod
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_opfamily', 'f.oid')}
        ORDER BY f.oid`,
      p1,
    )) {
      const key = `pg_opfamily:${r.oid}`
      const members = memberRows.filter((m) => m.family === r.oid && m.class === null)
      for (const m of members) alias.set(`${m.cls}:${m.oid}`, key)
      add({
        ...fresh(),
        key,
        kind: 'operatorFamily',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        accessMethod: r.am,
        members: members.map((m) => ({ text: m.text })),
      })
    }
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      am: string
      is_default: boolean
      for_type: string
      family: string
      storage: string | null
    }>(
      `SELECT c.oid, n.nspname AS schema, c.opcname AS name, pg_catalog.pg_get_userbyid(c.opcowner) AS owner, a.amname AS am,
              c.opcdefault AS is_default, pg_catalog.format_type(c.opcintype, NULL) AS for_type,
              (SELECT ${qualified('fn.nspname', 'f.opfname')} FROM pg_catalog.pg_opfamily f
                 JOIN pg_catalog.pg_namespace fn ON fn.oid = f.opfnamespace WHERE f.oid = c.opcfamily) AS family,
              CASE WHEN c.opckeytype <> 0 THEN pg_catalog.format_type(c.opckeytype, NULL) END AS storage
         FROM pg_catalog.pg_opclass c JOIN pg_catalog.pg_namespace n ON n.oid = c.opcnamespace
         JOIN pg_catalog.pg_am a ON a.oid = c.opcmethod
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_opclass', 'c.oid')}
        ORDER BY c.oid`,
      p1,
    )) {
      const key = `pg_opclass:${r.oid}`
      const members = memberRows.filter((m) => m.class === r.oid)
      for (const m of members) alias.set(`${m.cls}:${m.oid}`, key)
      add({
        ...fresh(),
        key,
        kind: 'operatorClass',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        accessMethod: r.am,
        isDefault: r.is_default,
        forType: r.for_type,
        family: r.family,
        storage: r.storage,
        members: members.map((m) => ({ text: m.text })),
      })
    }

    // ---- procedural languages ----------------------------------------------------------------------
    if (!scope.schemas)
      for (const r of await q<{
        oid: number
        name: string
        owner: string
        trusted: boolean
        handler: string
        inline: string
        validator: string
        acl: AclEntry[] | null
        default_acl: AclEntry[]
      }>(
        `SELECT l.oid, l.lanname AS name, pg_catalog.pg_get_userbyid(l.lanowner) AS owner, l.lanpltrusted AS trusted,
                l.lanplcallfoid::pg_catalog.regproc::pg_catalog.text AS handler, l.laninline::pg_catalog.regproc::pg_catalog.text AS inline,
                l.lanvalidator::pg_catalog.regproc::pg_catalog.text AS validator,
                ${acl('l.lanacl')} AS acl, ${acl("pg_catalog.acldefault('l', l.lanowner)")} AS default_acl
           FROM pg_catalog.pg_language l
          WHERE l.oid >= 16384 AND l.lanispl AND ${notExtensionMember('pg_language', 'l.oid')} ORDER BY l.lanname`,
        [],
      ))
        add({
          ...fresh(),
          key: `pg_language:${r.oid}`,
          kind: 'language',
          schema: null,
          name: r.name,
          owner: r.owner,
          acl: r.acl,
          defaultAcl: r.default_acl,
          trusted: r.trusted,
          handler: r.handler,
          inline: r.inline === '-' ? null : r.inline,
          validator: r.validator === '-' ? null : r.validator,
        })

    // ---- access methods and transforms -----------------------------------------------------------
    if (!scope.schemas) {
      for (const r of await q<{ oid: number; name: string; type: 't' | 'i'; handler: string }>(
        `SELECT a.oid, a.amname AS name, a.amtype AS type, a.amhandler::pg_catalog.regproc::pg_catalog.text AS handler
           FROM pg_catalog.pg_am a WHERE a.oid >= 16384 AND ${notExtensionMember('pg_am', 'a.oid')} ORDER BY a.amname`,
        [],
      ))
        add({
          ...fresh(),
          key: `pg_am:${r.oid}`,
          kind: 'accessMethod',
          schema: null,
          name: r.name,
          type: r.type,
          handler: r.handler,
        })
      for (const r of await q<{
        oid: number
        type: string
        language: string
        from_sql: string | null
        to_sql: string | null
      }>(
        `SELECT t.oid, pg_catalog.format_type(t.trftype, NULL) AS type, l.lanname AS language,
                CASE WHEN t.trffromsql <> 0 THEN t.trffromsql::pg_catalog.regprocedure::pg_catalog.text END AS from_sql,
                CASE WHEN t.trftosql <> 0 THEN t.trftosql::pg_catalog.regprocedure::pg_catalog.text END AS to_sql
           FROM pg_catalog.pg_transform t JOIN pg_catalog.pg_language l ON l.oid = t.trflang
          WHERE t.oid >= 16384 AND ${notExtensionMember('pg_transform', 't.oid')} ORDER BY 2, 3`,
        [],
      ))
        add({
          ...fresh(),
          key: `pg_transform:${r.oid}`,
          kind: 'transform',
          schema: null,
          name: `${r.type}/${r.language}`,
          type: r.type,
          language: r.language,
          fromSql: r.from_sql,
          toSql: r.to_sql,
        })
    }

    // ---- casts ---------------------------------------------------------------------------------
    if (!scope.schemas)
      for (const r of await q<{
        oid: number
        source: string
        target: string
        func: string | null
        context: 'e' | 'a' | 'i'
        method: 'f' | 'i' | 'b'
      }>(
        `SELECT c.oid, pg_catalog.format_type(c.castsource, NULL) AS source, pg_catalog.format_type(c.casttarget, NULL) AS target,
                CASE WHEN c.castfunc <> 0 THEN c.castfunc::pg_catalog.regprocedure::pg_catalog.text END AS func,
                c.castcontext AS context, c.castmethod AS method
           FROM pg_catalog.pg_cast c
          WHERE c.oid >= 16384 AND ${notExtensionMember('pg_cast', 'c.oid')}
          ORDER BY 2, 3`,
        [],
      ))
        add({
          ...fresh(),
          key: `pg_cast:${r.oid}`,
          kind: 'cast',
          schema: null,
          name: `(${r.source} AS ${r.target})`,
          source: r.source,
          target: r.target,
          func: r.func,
          context: r.context,
          method: r.method,
        })

    // ---- conversions, text search parsers and templates -------------------------------------------
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      is_default: boolean
      src: string
      dst: string
      func: string
    }>(
      `SELECT c.oid, n.nspname AS schema, c.conname AS name, pg_catalog.pg_get_userbyid(c.conowner) AS owner, c.condefault AS is_default,
              pg_catalog.pg_encoding_to_char(c.conforencoding) AS src, pg_catalog.pg_encoding_to_char(c.contoencoding) AS dst,
              c.conproc::pg_catalog.regproc::pg_catalog.text AS func
         FROM pg_catalog.pg_conversion c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_conversion', 'c.oid')}
        ORDER BY n.nspname, c.conname`,
      p1,
    ))
      add({
        ...fresh(),
        key: `pg_conversion:${r.oid}`,
        kind: 'conversion',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        isDefault: r.is_default,
        from: r.src,
        to: r.dst,
        func: r.func,
      })
    const part = (
      kind: 'textSearchParser' | 'textSearchTemplate',
      catalog: string,
      prefix: string,
      columns: Array<[string, string]>,
    ) =>
      q<{ oid: number; schema: string; name: string } & Record<string, string>>(
        `SELECT t.oid, n.nspname AS schema, t.${prefix}name AS name,
                ${columns.map(([, col]) => `t.${col}::pg_catalog.regproc::pg_catalog.text AS ${col}`).join(', ')}
           FROM pg_catalog.${catalog} t JOIN pg_catalog.pg_namespace n ON n.oid = t.${prefix}namespace
          WHERE ${userSchema('n')} AND ${notExtensionMember(catalog, 't.oid')}
          ORDER BY n.nspname, t.${prefix}name`,
        p1,
      ).then((rows) => {
        for (const r of rows)
          add({
            ...fresh(),
            key: `${catalog}:${r.oid}`,
            kind,
            schema: r.schema,
            name: r.name,
            functions: columns
              .filter(([, col]) => r[col] !== '-')
              .map(([name, col]) => [name, r[col] as string] as [string, string]),
          })
      })
    await part('textSearchParser', 'pg_ts_parser', 'prs', [
      ['START', 'prsstart'],
      ['GETTOKEN', 'prstoken'],
      ['END', 'prsend'],
      ['LEXTYPES', 'prslextype'],
      ['HEADLINE', 'prsheadline'],
    ])
    await part('textSearchTemplate', 'pg_ts_template', 'tmpl', [
      ['INIT', 'tmplinit'],
      ['LEXIZE', 'tmpllexize'],
    ])

    // ---- text search ---------------------------------------------------------------------------
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      template: string
      options: string | null
    }>(
      `SELECT d.oid, n.nspname AS schema, d.dictname AS name, pg_catalog.pg_get_userbyid(d.dictowner) AS owner,
              (SELECT ${qualified('tn.nspname', 't.tmplname')} FROM pg_catalog.pg_ts_template t
                 JOIN pg_catalog.pg_namespace tn ON tn.oid = t.tmplnamespace WHERE t.oid = d.dicttemplate) AS template,
              d.dictinitoption AS options
         FROM pg_catalog.pg_ts_dict d JOIN pg_catalog.pg_namespace n ON n.oid = d.dictnamespace
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_ts_dict', 'd.oid')}
        ORDER BY n.nspname, d.dictname`,
      p1,
    ))
      add({
        ...fresh(),
        key: `pg_ts_dict:${r.oid}`,
        kind: 'textSearchDictionary',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        template: r.template,
        options: r.options,
      })
    for (const r of await q<{
      oid: number
      schema: string
      name: string
      owner: string
      parser: string
      mappings: Array<{ token: string; dict: string }> | null
    }>(
      `SELECT c.oid, n.nspname AS schema, c.cfgname AS name, pg_catalog.pg_get_userbyid(c.cfgowner) AS owner,
              (SELECT ${qualified('pn.nspname', 'p.prsname')} FROM pg_catalog.pg_ts_parser p
                 JOIN pg_catalog.pg_namespace pn ON pn.oid = p.prsnamespace WHERE p.oid = c.cfgparser) AS parser,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('token', tt.alias, 'dict', ${qualified('dn.nspname', 'd.dictname')})
                        ORDER BY m.maptokentype, m.mapseqno)
                 FROM pg_catalog.pg_ts_config_map m
                 JOIN pg_catalog.ts_token_type(c.cfgparser) tt ON tt.tokid = m.maptokentype
                 JOIN pg_catalog.pg_ts_dict d ON d.oid = m.mapdict
                 JOIN pg_catalog.pg_namespace dn ON dn.oid = d.dictnamespace
                WHERE m.mapcfg = c.oid) AS mappings
         FROM pg_catalog.pg_ts_config c JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace
        WHERE ${userSchema('n')} AND ${notExtensionMember('pg_ts_config', 'c.oid')}
        ORDER BY n.nspname, c.cfgname`,
      p1,
    )) {
      const mappings: Array<{ token: string; dictionaries: string[] }> = []
      for (const m of r.mappings ?? []) {
        const last = mappings[mappings.length - 1]
        if (last && last.token === m.token) last.dictionaries.push(m.dict)
        else mappings.push({ token: m.token, dictionaries: [m.dict] })
      }
      add({
        ...fresh(),
        key: `pg_ts_config:${r.oid}`,
        kind: 'textSearchConfiguration',
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        parser: r.parser,
        mappings,
      })
    }

    if (scope.schemas) return
    // ---- foreign data --------------------------------------------------------------------------
    for (const r of await q<{
      oid: number
      name: string
      owner: string
      handler: string
      validator: string
      options: string[]
      acl: AclEntry[] | null
      default_acl: AclEntry[]
    }>(
      `SELECT w.oid, w.fdwname AS name, pg_catalog.pg_get_userbyid(w.fdwowner) AS owner,
              w.fdwhandler::pg_catalog.regproc::pg_catalog.text AS handler, w.fdwvalidator::pg_catalog.regproc::pg_catalog.text AS validator,
              ${options('w.fdwoptions')} AS options, ${acl('w.fdwacl')} AS acl, ${acl("pg_catalog.acldefault('F', w.fdwowner)")} AS default_acl
         FROM pg_catalog.pg_foreign_data_wrapper w
        WHERE w.oid >= 16384 AND ${notExtensionMember('pg_foreign_data_wrapper', 'w.oid')} ORDER BY w.fdwname`,
      [],
    ))
      add({
        ...fresh(),
        key: `pg_foreign_data_wrapper:${r.oid}`,
        kind: 'foreignDataWrapper',
        schema: null,
        name: r.name,
        owner: r.owner,
        acl: r.acl,
        defaultAcl: r.default_acl,
        handler: r.handler === '-' ? null : r.handler,
        validator: r.validator === '-' ? null : r.validator,
        options: r.options,
      })
    for (const r of await q<{
      oid: number
      name: string
      owner: string
      wrapper: string
      type: string | null
      version: string | null
      options: string[]
      acl: AclEntry[] | null
      default_acl: AclEntry[]
    }>(
      `SELECT s.oid, s.srvname AS name, pg_catalog.pg_get_userbyid(s.srvowner) AS owner, w.fdwname AS wrapper,
              s.srvtype AS type, s.srvversion AS version, ${options('s.srvoptions')} AS options,
              ${acl('s.srvacl')} AS acl, ${acl("pg_catalog.acldefault('S', s.srvowner)")} AS default_acl
         FROM pg_catalog.pg_foreign_server s JOIN pg_catalog.pg_foreign_data_wrapper w ON w.oid = s.srvfdw
        WHERE ${notExtensionMember('pg_foreign_server', 's.oid')} ORDER BY s.srvname`,
      [],
    ))
      add({
        ...fresh(),
        key: `pg_foreign_server:${r.oid}`,
        kind: 'server',
        schema: null,
        name: r.name,
        owner: r.owner,
        acl: r.acl,
        defaultAcl: r.default_acl,
        wrapper: r.wrapper,
        type: r.type,
        version: r.version,
        options: r.options,
      })
    for (const r of await q<{
      oid: number
      server_oid: number
      server: string
      usename: string
      umuser: number
      options: string[]
    }>(
      `SELECT u.umid AS oid, u.srvid AS server_oid, u.srvname AS server, u.usename, u.umuser, ${options('u.umoptions')} AS options
         FROM pg_catalog.pg_user_mappings u ORDER BY u.srvname, u.usename`,
      [],
    )) {
      const user = r.umuser === 0 ? null : r.usename
      const m = add({
        ...fresh(),
        key: `pg_user_mapping:${r.oid}`,
        kind: 'userMapping',
        schema: null,
        name: `${user ?? 'PUBLIC'}@${r.server}`,
        user,
        server: r.server,
        options: r.options,
      })
      m.deps.push(`pg_foreign_server:${r.server_oid}`)
    }

    // ---- publications --------------------------------------------------------------------------
    for (const r of await q<{
      oid: number
      name: string
      owner: string
      alltables: boolean
      allsequences: boolean
      ins: boolean
      upd: boolean
      del: boolean
      trunc: boolean
      viaroot: boolean
      gencols: string | null
      tables: Array<{
        oid: number
        schema: string
        name: string
        columns: string[] | null
        qual: string | null
      }> | null
      schemas: Array<{ oid: number; name: string }> | null
    }>(
      `SELECT p.oid, p.pubname AS name, pg_catalog.pg_get_userbyid(p.pubowner) AS owner, p.puballtables AS alltables,
              ${version.atLeast(19) ? 'p.puballsequences' : 'false'} AS allsequences,
              p.pubinsert AS ins, p.pubupdate AS upd, p.pubdelete AS del, p.pubtruncate AS trunc, p.pubviaroot AS viaroot,
              ${version.atLeast(18) ? 'p.pubgencols::pg_catalog.text' : 'NULL::pg_catalog.text'} AS gencols,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('oid', c.oid, 'schema', n.nspname, 'name', c.relname,
                        'columns', (SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
                                     WHERE a.attrelid = r.prrelid AND a.attnum = ANY (r.prattrs)),
                        'qual', pg_catalog.pg_get_expr(r.prqual, r.prrelid)) ORDER BY n.nspname, c.relname)
                 FROM pg_catalog.pg_publication_rel r JOIN pg_catalog.pg_class c ON c.oid = r.prrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE r.prpubid = p.oid) AS tables,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('oid', n.oid, 'name', n.nspname) ORDER BY n.nspname)
                 FROM pg_catalog.pg_publication_namespace pn JOIN pg_catalog.pg_namespace n ON n.oid = pn.pnnspid
                WHERE pn.pnpubid = p.oid) AS schemas
         FROM pg_catalog.pg_publication p ORDER BY p.pubname`,
      [],
    )) {
      const pub = add({
        ...fresh(),
        key: `pg_publication:${r.oid}`,
        kind: 'publication',
        create: true,
        schema: null,
        name: r.name,
        owner: r.owner,
        allTables: r.alltables,
        allSequences: r.allsequences,
        publish: [r.ins && 'insert', r.upd && 'update', r.del && 'delete', r.trunc && 'truncate'].filter(
          (x): x is string => !!x,
        ),
        viaRoot: r.viaroot,
        generatedColumns: r.gencols,
        tables: (r.tables ?? []).map((t) => ({
          schema: t.schema,
          name: t.name,
          columns: t.columns,
          where: t.qual,
        })),
        schemas: (r.schemas ?? []).map((s) => s.name),
      })
      for (const t of r.tables ?? []) pub.deps.push(`pg_class:${t.oid}`)
      for (const s of r.schemas ?? []) pub.deps.push(`pg_namespace:${s.oid}`)
    }

    // ---- default privileges --------------------------------------------------------------------
    for (const r of await q<{
      oid: number
      role: string
      schema: string | null
      schema_oid: number
      objtype: string
      acl: AclEntry[]
      default_acl: AclEntry[]
    }>(
      `SELECT d.oid, pg_catalog.pg_get_userbyid(d.defaclrole) AS role, n.nspname AS schema, d.defaclnamespace AS schema_oid,
              d.defaclobjtype AS objtype, ${acl('d.defaclacl')} AS acl,
              CASE WHEN d.defaclnamespace = 0
                   THEN ${acl(`pg_catalog.acldefault(CASE d.defaclobjtype WHEN 'S' THEN 's' ELSE d.defaclobjtype END::"char", d.defaclrole)`)}
                   ELSE '[]'::pg_catalog.json END AS default_acl
         FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
        ORDER BY 2, 3 NULLS FIRST, d.defaclobjtype`,
      [],
    )) {
      const d = add({
        ...fresh(),
        key: `pg_default_acl:${r.oid}`,
        kind: 'defaultPrivileges',
        schema: r.schema,
        name: `${r.role}/${r.schema ?? ''}/${r.objtype}`,
        role: r.role,
        objectType: r.objtype,
        entries: r.acl,
        defaults: r.default_acl,
      })
      if (r.schema_oid) d.deps.push(`pg_namespace:${r.schema_oid}`)
    }

    // ---- changed privileges on what the server came with ------------------------------------------
    const init = (cls: string, oid: string, sub: string) =>
      `(SELECT ip.initprivs FROM pg_catalog.pg_init_privs ip WHERE ip.classoid = ${cat(cls)} AND ip.objoid = ${oid} AND ip.objsubid = ${sub})`
    for (const r of await q<{
      target: string
      col: string | null
      owner: string
      acl: AclEntry[]
      default_acl: AclEntry[] | null
    }>(
      `SELECT s.target, s.col, pg_catalog.pg_get_userbyid(s.owner) AS owner, ${acl('s.acl')} AS acl, ${acl('s.initial')} AS default_acl
         FROM (SELECT 'TABLE ' || ${qualified('n.nspname', 'c.relname')} AS target, NULL::pg_catalog.text AS col, c.relowner AS owner,
                      c.relacl AS acl, coalesce(${init('pg_class', 'c.oid', '0')}, pg_catalog.acldefault('r', c.relowner)) AS initial
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE c.oid < 16384 AND c.relacl IS NOT NULL AND c.relkind IN ('r', 'v')
               UNION ALL
               SELECT 'TABLE ' || ${qualified('n.nspname', 'c.relname')}, a.attname, c.relowner, a.attacl,
                      ${init('pg_class', 'c.oid', 'a.attnum')}
                 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE c.oid < 16384 AND a.attacl IS NOT NULL AND NOT a.attisdropped
               UNION ALL
               SELECT CASE p.prokind WHEN 'p' THEN 'PROCEDURE ' ELSE 'FUNCTION ' END || ${qualified('n.nspname', 'p.proname')} || '(' ||
                      pg_catalog.pg_get_function_identity_arguments(p.oid) || ')', NULL, p.proowner, p.proacl,
                      coalesce(${init('pg_proc', 'p.oid', '0')}, pg_catalog.acldefault('f', p.proowner))
                 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                WHERE p.oid < 16384 AND p.proacl IS NOT NULL) s
        WHERE s.acl::pg_catalog.text IS DISTINCT FROM s.initial::pg_catalog.text
        ORDER BY 1, 2 NULLS FIRST`,
      [],
    ))
      add({
        ...fresh(),
        key: `system:${r.target}${r.col === null ? '' : `/${r.col}`}`,
        kind: 'systemPrivileges',
        schema: null,
        name: `${r.target}${r.col === null ? '' : ` ${r.col}`}`,
        owner: r.owner,
        acl: r.acl,
        defaultAcl: r.default_acl ?? [],
        target: r.target,
        column: r.col,
      })

    // ---- event triggers ------------------------------------------------------------------------
    for (const r of await q<{
      oid: number
      name: string
      owner: string
      event: string
      tags: string[] | null
      func: string
      enabled: string
    }>(
      `SELECT e.oid, e.evtname AS name, pg_catalog.pg_get_userbyid(e.evtowner) AS owner, e.evtevent AS event,
              pg_catalog.to_json(e.evttags) AS tags, e.evtfoid::pg_catalog.regproc::pg_catalog.text AS func, e.evtenabled AS enabled
         FROM pg_catalog.pg_event_trigger e
        WHERE ${notExtensionMember('pg_event_trigger', 'e.oid')} ORDER BY e.evtname`,
      [],
    ))
      add({
        ...fresh(),
        key: `pg_event_trigger:${r.oid}`,
        kind: 'eventTrigger',
        schema: null,
        name: r.name,
        owner: r.owner,
        event: r.event,
        tags: r.tags ?? [],
        func: r.func,
        enabled: r.enabled,
      })

    // ---- what is counted but not written ------------------------------------------------------
    for (const r of await q<{ kind: string; identity: string }>(
      `SELECT k.kind, k.identity FROM (
         SELECT 'subscription' AS kind, s.subname AS identity, s.oid, ${cat('pg_subscription')} AS cls FROM pg_catalog.pg_subscription s
          WHERE s.subdbid = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
       ) k WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e WHERE e.classid = k.cls AND e.objid = k.oid AND e.objsubid = 0 AND e.deptype = 'e')
       ORDER BY 1, 2`,
      [],
    ))
      skipped.push({
        kind: r.kind,
        identity: r.identity,
        reason: 'its connection string holds credentials and creating it would start replication',
      })
  }

  // ---- comments ------------------------------------------------------------------------------
  const commentRows = await q<{
    cls: string
    oid: number
    sub: number
    type: string
    identity: string
    text: string
  }>(
    `SELECT d.classoid::pg_catalog.regclass::pg_catalog.text AS cls, d.objoid AS oid, d.objsubid AS sub, i.type, i.identity, d.description AS text
       FROM pg_catalog.pg_description d, LATERAL pg_catalog.pg_identify_object(d.classoid, d.objoid, d.objsubid) i
      WHERE (d.objoid >= 16384 OR (d.classoid = ${cat('pg_namespace')} AND d.objoid = 'public'::pg_catalog.regnamespace AND d.description <> 'standard public schema'))
        AND ($1::pg_catalog.oid[] IS NULL OR d.objoid = ANY ($1::pg_catalog.oid[]))
      ORDER BY i.type, i.identity`,
    [single ? arrayLiteral([...alias.keys()].map((k) => k.split(':')[1] ?? '0')) : null],
  )
  for (const c of commentRows) {
    const owner = byKey.get(alias.get(`${c.cls}:${c.oid}`) ?? '')
    if (!owner) continue
    // a comment on an index that a constraint owns is written as COMMENT ON INDEX, after it
    owner.comments.push({ type: c.type, identity: c.identity, text: c.text })
  }

  // ---- dependencies --------------------------------------------------------------------------
  if (!single) {
    const typeMap = await q<{ oid: number; typrelid: number; elem: number; range: number | null }>(
      `SELECT t.oid, t.typrelid, CASE WHEN t.typcategory = 'A' THEN t.typelem ELSE 0 END AS elem,
              (SELECT r.rngtypid FROM pg_catalog.pg_range r WHERE r.rngmultitypid = t.oid) AS range
         FROM pg_catalog.pg_type t WHERE t.oid >= 16384`,
      [],
    )
    const typeById = new Map(typeMap.map((t) => [t.oid, t]))
    const resolveType = (oid: number, depth = 0): string | undefined => {
      const direct = alias.get(`pg_type:${oid}`)
      if (direct) return direct
      const t = typeById.get(oid)
      if (!t || depth > 4) return undefined
      if (t.elem) return resolveType(t.elem, depth + 1)
      if (t.range) return resolveType(t.range, depth + 1)
      if (t.typrelid) return alias.get(`pg_class:${t.typrelid}`)
      return undefined
    }
    for (const t of typeMap) {
      const k = resolveType(t.oid)
      if (k) alias.set(`pg_type:${t.oid}`, k)
    }
    for (const m of await q<{ cls: string; oid: number; ext: number }>(
      `SELECT d.classid::pg_catalog.regclass::pg_catalog.text AS cls, d.objid AS oid, d.refobjid AS ext
         FROM pg_catalog.pg_depend d WHERE d.deptype = 'e' AND d.refclassid = ${cat('pg_extension')}`,
      [],
    )) {
      const k = `${m.cls}:${m.oid}`
      if (!alias.has(k) && byKey.has(`pg_extension:${m.ext}`)) alias.set(k, `pg_extension:${m.ext}`)
    }
    // the types of extension members (and their array types) too
    for (const t of typeMap) {
      if (alias.has(`pg_type:${t.oid}`)) continue
      const el = t.elem
        ? alias.get(`pg_type:${t.elem}`)
        : t.range
          ? alias.get(`pg_type:${t.range}`)
          : undefined
      if (el) alias.set(`pg_type:${t.oid}`, el)
    }
    const deps = await q<{ c: string; o: number; rc: string; ro: number; t: string }>(
      `SELECT DISTINCT d.classid::pg_catalog.regclass::pg_catalog.text AS c, d.objid AS o,
              d.refclassid::pg_catalog.regclass::pg_catalog.text AS rc, d.refobjid AS ro, d.deptype AS t
         FROM pg_catalog.pg_depend d
        WHERE d.deptype IN ('n', 'a', 'i', 'P', 'S') AND d.objid >= 16384 AND d.refobjid >= 16384`,
      [],
    )
    for (const d of deps) {
      const from = byKey.get(alias.get(`${d.c}:${d.o}`) ?? '')
      const to = byKey.get(alias.get(`${d.rc}:${d.ro}`) ?? '')
      if (!from || !to || from === to) continue
      // only objects that were read as themselves carry their own dependencies
      if (from.kind === 'extension') continue
      // a sequence is created before the table whose column owns it; OWNED BY follows the table
      if (from.kind === 'sequence' && to.kind === 'table' && d.t === 'a') continue
      // a partition is created on its own and attached afterwards
      if (
        from.kind === 'table' &&
        to.kind === 'table' &&
        from.isPartition &&
        from.parents.some((x) => x.key === to.key)
      )
        continue
      const list =
        from.kind === 'table' && d.c === 'pg_attrdef'
          ? from.defaultDeps
          : from.kind === 'table' && d.c === 'pg_constraint'
            ? from.checkDeps
            : from.deps
      if (!list.includes(to.key)) list.push(to.key)
    }
    for (const o of objects) {
      const ns = o.schema != null ? schemaKey.get(o.schema) : undefined
      if (ns && o.kind !== 'schema' && !o.deps.includes(ns)) o.deps.push(ns)
    }
  }
  // drop what points outside the snapshot
  for (const o of objects) o.deps = o.deps.filter((k) => byKey.has(k) && k !== o.key)
  const kind = single ? 'relation' : scope.schemas ? 'schemas' : 'database'
  return { versionNum: version.num, database, scope: kind, objects, skipped }
}

export type { Snapshot }
