/**
 * What a routine or a type is, read from the catalogue: the properties of the kinds the engine has
 * no create and alter form for yet (`DdlPort.properties` answers them, `kinds` lists them with no
 * action). A routine is named as the tree names it, `name(identity arguments)`, which tells
 * overloads apart.
 */
import type { Cell, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import { run } from './admin/run.ts'
import { PgEngineError } from './errors.ts'
import type { PgSession } from './session.ts'

export const PG_READ_KINDS = ['function', 'procedure', 'type', 'table'] as const
export type PgReadKind = (typeof PG_READ_KINDS)[number]

const yes = (v: string | null | undefined): Cell => (v === 't' ? 'true' : 'false')
const field = (name: string, label: string, type: PropertySpec['type'] = 'text'): PropertySpec => ({
  name,
  label,
  type,
})
const list = (name: string, label: string, item: PropertySpec[]): PropertySpec => ({
  name,
  label,
  type: 'list',
  item,
})

const ROUTINE: PropertySpec[] = [
  field('name', 'Name'),
  field('schema', 'Schema'),
  field('routineKind', 'Kind'),
  field('arguments', 'Arguments'),
  field('identityArguments', 'Identity arguments'),
  list('args', 'Argument list', [
    field('name', 'Name'),
    field('mode', 'Mode'),
    field('type', 'Type'),
    field('hasDefault', 'Has a default', 'boolean'),
  ]),
  field('returns', 'Returns'),
  field('returnsSet', 'Returns a set', 'boolean'),
  field('language', 'Language'),
  field('volatility', 'Volatility'),
  field('strict', 'Strict', 'boolean'),
  field('securityDefiner', 'Security definer', 'boolean'),
  field('leakproof', 'Leakproof', 'boolean'),
  field('parallel', 'Parallel'),
  field('cost', 'Cost'),
  field('rows', 'Rows'),
  field('owner', 'Owner'),
  field('comment', 'Comment', 'textarea'),
  field('source', 'Source', 'textarea'),
  field('definition', 'Definition', 'textarea'),
]

const TYPE: PropertySpec[] = [
  field('name', 'Name'),
  field('schema', 'Schema'),
  field('typeKind', 'Kind'),
  field('owner', 'Owner'),
  field('comment', 'Comment', 'textarea'),
  list('labels', 'Labels', [field('label', 'Label')]),
  list('attributes', 'Attributes', [
    field('name', 'Name'),
    field('type', 'Type'),
    field('collation', 'Collation'),
    field('comment', 'Comment'),
  ]),
  field('base', 'Base type'),
  field('notNull', 'Not null', 'boolean'),
  field('default', 'Default', 'expression'),
  field('collation', 'Collation'),
  list('constraints', 'Constraints', [field('name', 'Name'), field('definition', 'Definition')]),
  field('subtype', 'Subtype'),
  field('multirange', 'Multirange type'),
  field('opclass', 'Operator class'),
  field('canonical', 'Canonical function'),
  field('subtypeDiff', 'Subtype difference function'),
]

/** What a table is beyond its columns: what an Operations page shows before anything can be changed. */
const TABLE: PropertySpec[] = [
  field('name', 'Name'),
  field('schema', 'Schema'),
  field('owner', 'Owner'),
  field('comment', 'Comment', 'textarea'),
  field('persistence', 'Persistence'),
  field('accessMethod', 'Access method'),
  field('tablespace', 'Tablespace'),
  field('partitioned', 'Partitioned', 'boolean'),
  field('partitionOf', 'Partition of'),
  field('rowSecurity', 'Row security', 'boolean'),
  field('forceRowSecurity', 'Row security for the owner', 'boolean'),
  field('replicaIdentity', 'Replica identity'),
  list('options', 'Storage parameters', [field('name', 'Name'), field('value', 'Value')]),
  field('rows', 'Rows (estimate)'),
  field('bytes', 'Size in bytes'),
  field('lastVacuum', 'Last vacuum'),
  field('lastAnalyze', 'Last analyze'),
]

/** The kinds that are read and not changed here: listed with no action, so a page can label what it reads. */
export const READ_KIND_SPECS: ObjectKindSpec[] = [
  { kind: 'function', label: 'Function', parentKinds: ['schema'], actions: [], properties: ROUTINE },
  { kind: 'procedure', label: 'Procedure', parentKinds: ['schema'], actions: [], properties: ROUTINE },
  { kind: 'type', label: 'Type', parentKinds: ['schema'], actions: [], properties: TYPE },
  // changing a table is planned elsewhere; its properties are read here
  { kind: 'table', label: 'Table', parentKinds: ['schema'], actions: [], properties: TABLE },
]

/** The schema, kind and name of a reference to a routine or a type on this connection; null for any other. */
export function readAddress(
  s: PgSession,
  ref: ObjectRef,
): { kind: PgReadKind; schema: string; name: string } | null {
  const [db, schema, obj, ...rest] = ref.path
  if (
    ref.server !== s.serverIndex ||
    rest.length > 0 ||
    db?.kind !== 'database' ||
    db.name !== s.database ||
    schema?.kind !== 'schema' ||
    obj === undefined ||
    !(PG_READ_KINDS as readonly string[]).includes(obj.kind)
  ) {
    return null
  }
  return { kind: obj.kind as PgReadKind, schema: schema.name, name: obj.name }
}

const json = <T>(v: string | null | undefined, fallback: T): T =>
  v == null ? fallback : (JSON.parse(v) as T)
const maps = (rows: Record<string, string | null>[]): Cell => ({ list: rows.map((map) => ({ map })) })

const VOLATILITY: Record<string, string> = { i: 'immutable', s: 'stable', v: 'volatile' }
const PARALLEL: Record<string, string> = { s: 'safe', r: 'restricted', u: 'unsafe' }
const PROKIND: Record<string, string> = { f: 'function', p: 'procedure', a: 'aggregate', w: 'window' }

/** Modes of an argument a call gives a value for: in, inout, variadic. */
export const isInputMode = (mode: string | null | undefined): boolean =>
  mode === 'i' || mode === 'b' || mode === 'v'

/**
 * Marks the arguments a call may leave out. `defaults` is `pronargdefaults`: that many of the last
 * input arguments have a default (the server allows defaults only at the end).
 */
export function argumentDefaults(
  args: Record<string, string | null>[],
  defaults: number,
): Record<string, string | null>[] {
  let left = Number.isFinite(defaults) ? defaults : 0
  const out = args.map((a) => ({ ...a, hasDefault: 'false' }))
  for (let i = out.length - 1; i >= 0 && left > 0; i--) {
    const a = out[i] as Record<string, string | null>
    if (!isInputMode(a.mode)) continue
    a.hasDefault = 'true'
    left--
  }
  return out
}

async function routine(
  s: PgSession,
  kind: 'function' | 'procedure',
  schema: string,
  name: string,
): Promise<Record<string, Cell>> {
  const r = (
    await run(
      s,
      `SELECT p.proname, n.nspname, p.prokind, pg_catalog.pg_get_function_arguments(p.oid),
              pg_catalog.pg_get_function_identity_arguments(p.oid),
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                        'name', COALESCE(a.name, ''), 'mode', COALESCE(a.mode, 'i'),
                        'type', pg_catalog.format_type(a.type, NULL)) ORDER BY a.n)
                 FROM pg_catalog.unnest(COALESCE(p.proallargtypes, p.proargtypes::pg_catalog.oid[]))
                      WITH ORDINALITY AS t(type, n)
                 CROSS JOIN LATERAL (SELECT t.type, t.n, p.proargnames[t.n] AS name,
                                            p.proargmodes[t.n]::pg_catalog.text AS mode) a),
              CASE WHEN p.prokind <> 'p' THEN pg_catalog.pg_get_function_result(p.oid) END,
              p.proretset, l.lanname, p.provolatile, p.proisstrict, p.prosecdef, p.proleakproof,
              p.proparallel, p.procost, p.prorows, pg_catalog.pg_get_userbyid(p.proowner),
              pg_catalog.obj_description(p.oid, 'pg_proc'), p.prosrc,
              CASE WHEN p.prokind <> 'a' THEN pg_catalog.pg_get_functiondef(p.oid) END,
              p.pronargdefaults
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_catalog.pg_language l ON l.oid = p.prolang
        WHERE n.nspname = $1::pg_catalog.name
          AND (p.prokind = 'p') = $3::pg_catalog.bool
          AND pg_catalog.regexp_replace(
                p.proname::pg_catalog.text || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')',
                '([(,]\\s*)IN\\s+', '\\1', 'g')
              = pg_catalog.regexp_replace($2::pg_catalog.text, '([(,]\\s*)IN\\s+', '\\1', 'gi')`,
      [schema, name, kind === 'procedure' ? 't' : 'f'],
      'routine',
    )
  ).rows[0]
  if (r === undefined) {
    throw new PgEngineError('not-found', `There is no ${kind} "${schema}".${name}`, { sqlState: '42883' })
  }
  return {
    name: r[0] ?? null,
    schema: r[1] ?? null,
    routineKind: PROKIND[r[2] ?? ''] ?? null,
    arguments: r[3] ?? '',
    identityArguments: r[4] ?? '',
    args: maps(argumentDefaults(json<Record<string, string | null>[]>(r[5], []), Number(r[20] ?? 0))),
    returns: r[6] ?? null,
    returnsSet: yes(r[7]),
    language: r[8] ?? null,
    volatility: VOLATILITY[r[9] ?? ''] ?? null,
    strict: yes(r[10]),
    securityDefiner: yes(r[11]),
    leakproof: yes(r[12]),
    parallel: PARALLEL[r[13] ?? ''] ?? null,
    cost: r[14] ?? null,
    rows: r[15] ?? null,
    owner: r[16] ?? null,
    comment: r[17] ?? null,
    source: r[18] ?? null,
    definition: r[19] ?? null,
  }
}

const TYPTYPE: Record<string, string> = {
  e: 'enum',
  c: 'composite',
  d: 'domain',
  r: 'range',
  m: 'multirange',
  b: 'base',
  p: 'pseudo',
}

async function type(s: PgSession, schema: string, name: string): Promise<Record<string, Cell>> {
  const r = (
    await run(
      s,
      `SELECT t.typname, n.nspname, t.typtype, pg_catalog.pg_get_userbyid(t.typowner),
              pg_catalog.obj_description(t.oid, 'pg_type'),
              (SELECT pg_catalog.json_agg(e.enumlabel ORDER BY e.enumsortorder)
                 FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid),
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                        'name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
                        'collation', (SELECT c.collname FROM pg_catalog.pg_collation c
                                       JOIN pg_catalog.pg_type at ON at.oid = a.atttypid
                                      WHERE c.oid = a.attcollation AND a.attcollation <> at.typcollation),
                        'comment', pg_catalog.col_description(a.attrelid, a.attnum)) ORDER BY a.attnum)
                 FROM pg_catalog.pg_attribute a
                WHERE t.typtype = 'c' AND a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped),
              CASE WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) END,
              t.typnotnull, t.typdefault,
              (SELECT c.collname FROM pg_catalog.pg_collation c
                 JOIN pg_catalog.pg_type bt ON bt.oid = t.typbasetype
                WHERE c.oid = t.typcollation AND t.typtype = 'd' AND t.typcollation <> bt.typcollation),
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                        'name', c.conname, 'definition', pg_catalog.pg_get_constraintdef(c.oid, true))
                      ORDER BY c.conname)
                 FROM pg_catalog.pg_constraint c WHERE c.contypid = t.oid),
              pg_catalog.format_type(rg.rngsubtype, NULL),
              CASE WHEN rg.rngmultitypid <> 0 THEN pg_catalog.format_type(rg.rngmultitypid, NULL) END,
              (SELECT c.collname FROM pg_catalog.pg_collation c WHERE c.oid = rg.rngcollation),
              (SELECT o.opcname FROM pg_catalog.pg_opclass o WHERE o.oid = rg.rngsubopc),
              NULLIF(rg.rngcanonical::pg_catalog.text, '-'), NULLIF(rg.rngsubdiff::pg_catalog.text, '-')
         FROM pg_catalog.pg_type t
         JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
         LEFT JOIN pg_catalog.pg_range rg ON rg.rngtypid = t.oid
        WHERE n.nspname = $1::pg_catalog.name AND t.typname = $2::pg_catalog.name`,
      [schema, name],
      'type',
    )
  ).rows[0]
  if (r === undefined) {
    throw new PgEngineError('not-found', `There is no type "${schema}"."${name}"`, { sqlState: '42704' })
  }
  const range = r[12] != null
  return {
    name: r[0] ?? null,
    schema: r[1] ?? null,
    typeKind: TYPTYPE[r[2] ?? ''] ?? r[2] ?? null,
    owner: r[3] ?? null,
    comment: r[4] ?? null,
    labels: { list: json<string[]>(r[5], []) },
    attributes: maps(json<Record<string, string | null>[]>(r[6], [])),
    base: r[7] ?? null,
    notNull: r[2] === 'd' ? yes(r[8]) : null,
    default: r[9] ?? null,
    collation: (range ? r[14] : r[10]) ?? null,
    constraints: maps(json<Record<string, string | null>[]>(r[11], [])),
    subtype: r[12] ?? null,
    multirange: r[13] ?? null,
    opclass: r[15] ?? null,
    canonical: r[16] ?? null,
    subtypeDiff: r[17] ?? null,
  }
}

const PERSISTENCE: Record<string, string> = { p: 'permanent', u: 'unlogged', t: 'temporary' }
const REPLICA_IDENTITY: Record<string, string> = { d: 'default', n: 'nothing', f: 'full', i: 'index' }

async function table(s: PgSession, schema: string, name: string): Promise<Record<string, Cell>> {
  const r = (
    await run(
      s,
      `SELECT c.relname, n.nspname, pg_catalog.pg_get_userbyid(c.relowner),
              pg_catalog.obj_description(c.oid, 'pg_class'), c.relpersistence,
              (SELECT a.amname FROM pg_catalog.pg_am a WHERE a.oid = c.relam),
              (SELECT t.spcname FROM pg_catalog.pg_tablespace t WHERE t.oid = c.reltablespace),
              c.relkind = 'p',
              (SELECT pg_catalog.quote_ident(pn.nspname) || '.' || pg_catalog.quote_ident(pc.relname)
                 FROM pg_catalog.pg_inherits i
                 JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent
                 JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
                WHERE i.inhrelid = c.oid AND c.relispartition),
              c.relrowsecurity, c.relforcerowsecurity, c.relreplident,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                        'name', pg_catalog.split_part(o, '=', 1),
                        'value', pg_catalog.substr(o, pg_catalog.strpos(o, '=') + 1)))
                 FROM pg_catalog.unnest(c.reloptions) AS o),
              CASE WHEN c.reltuples >= 0 THEN c.reltuples::pg_catalog.int8 END,
              CASE WHEN c.relkind <> 'p' AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
                   THEN pg_catalog.pg_total_relation_size(c.oid) END,
              GREATEST(st.last_vacuum, st.last_autovacuum), GREATEST(st.last_analyze, st.last_autoanalyze)
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_catalog.pg_stat_all_tables st ON st.relid = c.oid
        WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name AND c.relkind IN ('r', 'p')`,
      [schema, name],
      'table',
    )
  ).rows[0]
  if (r === undefined) {
    throw new PgEngineError('not-found', `There is no table "${schema}"."${name}"`, { sqlState: '42P01' })
  }
  return {
    name: r[0] ?? null,
    schema: r[1] ?? null,
    owner: r[2] ?? null,
    comment: r[3] ?? null,
    persistence: PERSISTENCE[r[4] ?? ''] ?? r[4] ?? null,
    accessMethod: r[5] ?? null,
    // null: the default tablespace of the database
    tablespace: r[6] ?? null,
    partitioned: yes(r[7]),
    partitionOf: r[8] ?? null,
    rowSecurity: yes(r[9]),
    forceRowSecurity: yes(r[10]),
    replicaIdentity: REPLICA_IDENTITY[r[11] ?? ''] ?? r[11] ?? null,
    options: maps(json<Record<string, string | null>[]>(r[12], [])),
    rows: r[13] ?? null,
    bytes: r[14] ?? null,
    lastVacuum: r[15] ?? null,
    lastAnalyze: r[16] ?? null,
  }
}

export function readFacts(
  s: PgSession,
  a: { kind: PgReadKind; schema: string; name: string },
): Promise<Record<string, Cell>> {
  if (a.kind === 'table') return table(s, a.schema, a.name)
  return a.kind === 'type' ? type(s, a.schema, a.name) : routine(s, a.kind, a.schema, a.name)
}
