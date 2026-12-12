import type { ObjectRef, Representation, TypeGroup, TypeInfo } from '@bettermyadmin/engine-api'
import type { Session, TypeCatalog } from '@bettermyadmin/engine-api/server'
import { quoteIdent } from '@bettermyadmin/pg-sql'
import { type PgSession, pg } from './session.ts'
import { spatialFactsOf } from './spatial.ts'

/** A row of `pg_type`, with what the engine derives from it. */
export interface PgType {
  oid: number
  /** As `format_type(oid, NULL)` prints it in this session: 'integer', 'character varying', 'public.mood'. */
  name: string
  schema: string
  typname: string
  /** b base, c composite, d domain, e enum, r range, m multirange. */
  typtype: string
  /** `typcategory`: A array, B boolean, N numeric, S string, D date/time, … */
  category: string
  /** Element type of an array (0 otherwise). */
  elem: number
  /** Base type of a domain (0 otherwise). */
  base: number
  /** Subtype of a range (0 otherwise). */
  rangeSub: number
  /** Has a default btree operator class: `=`, `<` and ORDER BY work on it directly. */
  btree: boolean
  /** Has a default hash operator class: `=` works on it directly. */
  hash: boolean
  enumLabels: string[] | null
}

export interface TypeMap {
  byOid: Map<number, PgType>
  /** By `format_type` name and by `schema.typname`. */
  byName: Map<string, PgType>
  loadedAt: number
}

/**
 * Every type a column or a result can have: base types, domains, enums, ranges, multiranges,
 * stand-alone composite types and their arrays. Row types of tables are left out (there is one per
 * table); a column of such a type is `opaque` and edits as text.
 */
const LOAD_TYPES = `
SELECT t.oid, pg_catalog.format_type(t.oid, NULL), n.nspname, t.typname, t.typtype, t.typcategory,
       t.typelem, t.typbasetype, COALESCE(r.rngsubtype, 0),
       EXISTS (SELECT 1 FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_am am ON am.oid = oc.opcmethod
                WHERE oc.opcintype = t.oid AND oc.opcdefault AND am.amname = 'btree'),
       EXISTS (SELECT 1 FROM pg_catalog.pg_opclass oc JOIN pg_catalog.pg_am am ON am.oid = oc.opcmethod
                WHERE oc.opcintype = t.oid AND oc.opcdefault AND am.amname = 'hash'),
       (SELECT pg_catalog.to_json(pg_catalog.array_agg(e.enumlabel ORDER BY e.enumsortorder))
          FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid)
  FROM pg_catalog.pg_type t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
  LEFT JOIN pg_catalog.pg_range r ON r.rngtypid = t.oid
  LEFT JOIN pg_catalog.pg_type el ON el.oid = t.typelem AND t.typcategory = 'A'
 WHERE t.typtype <> 'p'
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                    WHERE c.oid = COALESCE(NULLIF(el.typrelid, 0), t.typrelid) AND c.relkind <> 'c')`

/** The type a user-defined object stands behind: the type itself, or the element type of its array. */
function definedType(types: TypeMap, oid: number): PgType | null {
  const t = types.byOid.get(oid)
  if (t === undefined) return null
  const own = t.category === 'A' && t.elem !== 0 ? types.byOid.get(t.elem) : t
  if (own === undefined || !'edrc'.includes(own.typtype)) return null
  return own.schema === 'pg_catalog' || own.schema === 'information_schema' ? null : own
}

/** `{ typeRef }` for a type the tree lists (enum, domain, range, composite), nothing otherwise. */
/**
 * Types whose values are made by the functions of their extension, not typed: their text form is
 * an internal serialisation (a raster's hex WKB, a topology element's ids), so the forms and the
 * grid show them without an editor.
 */
const READ_ONLY: Readonly<Record<string, { rep: Representation; why: string }>> = {
  raster: {
    rep: 'opaque',
    why: 'A raster is made with the PostGIS raster functions (ST_FromGDALRaster, ST_MakeEmptyRaster, ST_AddBand), not typed',
  },
  topogeometry: {
    rep: 'record',
    why: 'A topology element is made with the PostGIS topology functions (toTopoGeom, CreateTopoGeom), not typed',
  },
}

/** Why values of the type are not typed, or null when they are. */
export function readOnlyReason(typname: string, rep: Representation): string | null {
  const entry = Object.hasOwn(READ_ONLY, typname) ? READ_ONLY[typname] : undefined
  return entry !== undefined && entry.rep === rep ? entry.why : null
}

/** The `readOnly` member of a column's metadata, by its type OID. */
export function readOnlyMember(types: TypeMap, oid: number): { readOnly?: string } {
  const t = types.byOid.get(oid)
  if (t === undefined) return {}
  const why = readOnlyReason(baseOf(types, t).typname, repOf(types, t))
  return why === null ? {} : { readOnly: why }
}

export function typeRefMember(
  s: { serverIndex: number; database: string },
  types: TypeMap,
  oid: number,
): { typeRef?: ObjectRef } {
  const t = definedType(types, oid)
  if (t === null) return {}
  return {
    typeRef: {
      server: s.serverIndex,
      path: [
        { kind: 'database', name: s.database },
        { kind: 'schema', name: t.schema },
        { kind: 'type', name: t.typname },
      ],
    },
  }
}

/**
 * A type name as a session outside the scope's schema prints it. On a session whose `search_path`
 * got the scope's schema in front, `format_type` leaves that schema's types unqualified; a client
 * that takes the name elsewhere (another scope's `types/describe`, a statement) needs it whole.
 */
export function qualifiedTypeName(
  s: { addedSchema: string | null },
  types: TypeMap,
  oid: number,
  printed: string,
): string {
  if (s.addedSchema === null) return printed
  const t = types.byOid.get(oid)
  const own = t !== undefined && t.category === 'A' && t.elem !== 0 ? types.byOid.get(t.elem) : t
  if (own === undefined || own.schema !== s.addedSchema) return printed
  return `${quoteIdent(own.schema)}.${printed}`
}

export async function loadTypes(s: PgSession): Promise<TypeMap> {
  const rows = await s.rows(LOAD_TYPES, [], 'types')
  const byOid = new Map<number, PgType>()
  const byName = new Map<string, PgType>()
  for (const r of rows) {
    const t: PgType = {
      oid: Number(r[0]),
      name: r[1] as string,
      schema: r[2] as string,
      typname: r[3] as string,
      typtype: r[4] as string,
      category: r[5] as string,
      elem: Number(r[6]),
      base: Number(r[7]),
      rangeSub: Number(r[8]),
      btree: r[9] === 't',
      hash: r[10] === 't',
      enumLabels: r[11] === null ? null : (JSON.parse(r[11] as string) as string[]),
    }
    byOid.set(t.oid, t)
    byName.set(t.name, t)
    byName.set(`${t.schema}.${t.typname}`, t)
  }
  return { byOid, byName, loadedAt: Date.now() }
}

/** Built-in types by `typname`, where the category alone would not say enough. */
const REP_BY_TYPNAME: Record<string, Representation> = {
  int2: 'integer',
  int4: 'integer',
  int8: 'integer',
  oid: 'integer',
  oid8: 'integer',
  numeric: 'decimal',
  float4: 'float',
  float8: 'float',
  bool: 'boolean',
  text: 'text',
  varchar: 'text',
  bpchar: 'text',
  name: 'text',
  char: 'text',
  citext: 'text',
  uuid: 'text',
  xml: 'text',
  bytea: 'bytes',
  date: 'date',
  time: 'time',
  timetz: 'time',
  timestamp: 'timestamp',
  timestamptz: 'timestamp',
  interval: 'interval',
  json: 'json',
  jsonb: 'json',
  geometry: 'geometry',
  geography: 'geometry',
}

/** The domain's underlying type (a domain over a domain is followed to the end). */
export function baseOf(types: TypeMap, t: PgType): PgType {
  let at = t
  for (let i = 0; i < 32 && at.typtype === 'd'; i++) {
    const next = types.byOid.get(at.base)
    if (next === undefined) break
    at = next
  }
  return at
}

export function repOf(types: TypeMap, t: PgType): Representation {
  const b = baseOf(types, t)
  if (b.typtype === 'e') return 'enum'
  if (b.typtype === 'c') return 'record'
  if (b.category === 'A' && b.elem !== 0) return 'array'
  if (b.typtype === 'r' || b.typtype === 'm') return 'opaque'
  const known = REP_BY_TYPNAME[b.typname]
  if (known !== undefined && (b.schema === 'pg_catalog' || known === 'geometry' || b.typname === 'citext')) {
    return known
  }
  switch (b.category) {
    case 'B':
      return 'boolean'
    case 'S':
      return 'text'
    case 'T':
      return 'interval'
    default:
      return 'opaque'
  }
}

export function repOfOid(types: TypeMap, oid: number): Representation {
  const t = types.byOid.get(oid)
  return t === undefined ? 'opaque' : repOf(types, t)
}

/** Whether `=` can be applied to the type directly (otherwise values are compared as text). */
export function hasEquality(types: TypeMap, t: PgType, depth = 0): boolean {
  const b = baseOf(types, t)
  if (b.btree || b.hash) return true
  if (b.typtype === 'e' || b.typtype === 'r' || b.typtype === 'm') return true
  if (b.category === 'A' && b.elem !== 0 && depth < 8) {
    const el = types.byOid.get(b.elem)
    return el !== undefined && hasEquality(types, el, depth + 1)
  }
  return false
}

/** Whether `<` and ORDER BY can be applied to the type directly. */
export function hasOrdering(types: TypeMap, t: PgType, depth = 0): boolean {
  const b = baseOf(types, t)
  if (b.btree) return true
  if (b.typtype === 'e' || b.typtype === 'r' || b.typtype === 'm') return true
  if (b.category === 'A' && b.elem !== 0 && depth < 8) {
    const el = types.byOid.get(b.elem)
    return el !== undefined && hasOrdering(types, el, depth + 1)
  }
  return false
}

// ── Operators ──────────────────────────────────────────────────────────────────────────────────

type Operator = TypeInfo['operators'][number]
const o = (op: string, label: string, operands: Operator['operands']): Operator => ({ op, label, operands })

const NULLS = [o('isNull', 'IS NULL', 0), o('isNotNull', 'IS NOT NULL', 0)]
const EQUAL = [o('eq', '=', 1), o('ne', '!=', 1)]
const LISTS = [o('in', 'IN (…)', 'list'), o('notIn', 'NOT IN (…)', 'list')]
const ORDER = [
  o('lt', '<', 1),
  o('le', '<=', 1),
  o('gt', '>', 1),
  o('ge', '>=', 1),
  o('between', 'BETWEEN', 2),
  o('notBetween', 'NOT BETWEEN', 2),
]
const PATTERN = [
  o('like', 'LIKE', 1),
  o('notLike', 'NOT LIKE', 1),
  o('ilike', 'ILIKE', 1),
  o('notIlike', 'NOT ILIKE', 1),
  o('contains', 'contains', 1),
  o('startsWith', 'starts with', 1),
  o('endsWith', 'ends with', 1),
  o('regex', '~', 1),
  o('iregex', '~*', 1),
]

/**
 * Tests of position, for PostGIS columns. The value is a geometry as text (WKT, with or without
 * `SRID=n;` before it) and, for a distance, a number in the units of the column's reference system
 * (metres for `geography`).
 */
const SPATIAL = [
  o('stIntersects', 'intersects', 1),
  o('stWithin', 'is within', 1),
  o('stContains', 'contains', 1),
  o('stDWithin', 'is within a distance of', 2),
  o('stBbox', 'bounding box overlaps', 1),
]
/** What `geography` has of them: no containment tests on the spheroid. */
const SPATIAL_GEODETIC = SPATIAL.filter((x) => x.op !== 'stWithin' && x.op !== 'stContains')

/** Every operator id the filter compiler accepts, with its operand count. */
export const OPERATORS: ReadonlyMap<string, Operator> = new Map(
  [
    ...NULLS,
    ...EQUAL,
    ...LISTS,
    ...ORDER,
    ...PATTERN,
    o('isTrue', 'IS TRUE', 0),
    o('isFalse', 'IS FALSE', 0),
    o('arrayContains', '@>', 1),
    o('arrayOverlaps', '&&', 1),
    o('anyEq', '= ANY', 1),
    o('jsonContains', '@>', 1),
    o('hasKey', '?', 1),
    ...SPATIAL,
  ].map((x) => [x.op, x] as const),
)

const JSONB_ONLY = [o('jsonContains', '@>', 1), o('hasKey', '?', 1)]

const OPS: Record<Representation, readonly Operator[]> = {
  integer: [...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  decimal: [...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  float: [...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  boolean: [o('isTrue', 'IS TRUE', 0), o('isFalse', 'IS FALSE', 0), ...NULLS],
  text: [...PATTERN, ...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  bytes: [...EQUAL, ...NULLS],
  date: [...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  time: [...EQUAL, ...ORDER, ...LISTS, ...NULLS],
  timestamp: [...EQUAL, ...ORDER, ...NULLS],
  interval: [...EQUAL, ...ORDER, ...NULLS],
  json: [...EQUAL, o('contains', 'contains', 1), ...PATTERN.slice(0, 4), ...NULLS],
  array: [
    ...EQUAL,
    o('arrayContains', '@>', 1),
    o('arrayOverlaps', '&&', 1),
    o('anyEq', '= ANY', 1),
    ...NULLS,
  ],
  record: [...EQUAL, ...PATTERN.slice(0, 5), ...NULLS],
  enum: [...EQUAL, ...LISTS, ...ORDER.slice(0, 4), ...NULLS],
  geometry: [...NULLS],
  opaque: [...EQUAL, ...PATTERN.slice(0, 5), ...LISTS, ...NULLS],
}

// ── Insert-form functions ──────────────────────────────────────────────────────────────────────

/**
 * Functions the insert and edit forms may apply to a value. A function without an argument replaces
 * the value; one with an argument receives the entered text. The names are the vocabulary of
 * `FieldValue.fn`: nothing else is accepted, so no SQL text arrives from the client.
 */
export const VALUE_FUNCTIONS: Readonly<Record<string, (arg: string) => string>> = {
  'now()': () => 'pg_catalog.now()',
  'clock_timestamp()': () => 'pg_catalog.clock_timestamp()',
  current_timestamp: () => 'CURRENT_TIMESTAMP',
  localtimestamp: () => 'LOCALTIMESTAMP',
  current_date: () => 'CURRENT_DATE',
  current_time: () => 'CURRENT_TIME',
  localtime: () => 'LOCALTIME',
  'gen_random_uuid()': () => 'pg_catalog.gen_random_uuid()',
  'random()': () => 'pg_catalog.random()',
  current_user: () => 'CURRENT_USER',
  md5: (a) => `pg_catalog.md5(${a})`,
  lower: (a) => `pg_catalog.lower(${a})`,
  upper: (a) => `pg_catalog.upper(${a})`,
  initcap: (a) => `pg_catalog.initcap(${a})`,
  btrim: (a) => `pg_catalog.btrim(${a})`,
}
/** The functions that take the entered value as their argument. */
export const UNARY_FUNCTIONS: ReadonlySet<string> = new Set(['md5', 'lower', 'upper', 'initcap', 'btrim'])

const TEXT_FUNCTIONS = ['md5', 'lower', 'upper', 'initcap', 'btrim', 'current_user']
const FUNCTIONS: Partial<Record<Representation, readonly string[]>> = {
  text: TEXT_FUNCTIONS,
  timestamp: ['now()', 'current_timestamp', 'localtimestamp', 'clock_timestamp()'],
  date: ['current_date'],
  time: ['current_time', 'localtime'],
  float: ['random()'],
}

const EDITOR: Record<Representation, TypeInfo['editor']> = {
  integer: 'number',
  decimal: 'number',
  float: 'number',
  boolean: 'checkbox',
  text: 'text',
  bytes: 'binary',
  date: 'date',
  time: 'time',
  timestamp: 'datetime',
  interval: 'text',
  json: 'json',
  array: 'text',
  record: 'text',
  enum: 'select',
  geometry: 'geometry',
  opaque: 'text',
}

function info(
  nativeType: string,
  rep: Representation,
  typname: string,
  enumValues: readonly string[] | null,
  comparable: { eq: boolean; ord: boolean },
): TypeInfo {
  let operators = OPS[rep]
  if (!comparable.ord) operators = operators.filter((x) => !ORDER.includes(x))
  // the containment operators exist for jsonb only
  if (typname === 'jsonb') operators = [...operators, ...JSONB_ONLY]
  if (rep === 'geometry')
    operators = [...(typname === 'geography' ? SPATIAL_GEODETIC : SPATIAL), ...operators]
  const spatial = rep === 'geometry' ? spatialFactsOf(nativeType) : null
  const readOnly = readOnlyReason(typname, rep)
  let editor = EDITOR[rep]
  if (rep === 'text' && (typname === 'text' || typname === 'xml' || typname === 'citext')) editor = 'textarea'
  let functions = FUNCTIONS[rep] ?? []
  if (typname === 'uuid') functions = ['gen_random_uuid()']
  else if (typname === 'timetz' || typname === 'time')
    functions = typname === 'time' ? ['localtime'] : ['current_time']
  else if (typname === 'timestamp') functions = ['localtimestamp', 'now()']
  return {
    nativeType,
    rep,
    editor,
    operators,
    functions: functions.map((name) => ({ name, takesValue: UNARY_FUNCTIONS.has(name) })),
    ...(enumValues !== null ? { enumValues } : {}),
    alignRight: rep === 'integer' || rep === 'decimal' || rep === 'float' || typname === 'money',
    ...(spatial !== null ? { spatial } : {}),
    ...(readOnly !== null ? { readOnly } : {}),
  }
}

/** What the forms need to know about a type of this connection. */
export function infoOfType(types: TypeMap, t: PgType, nativeType = t.name): TypeInfo {
  const b = baseOf(types, t)
  return info(nativeType, repOf(types, t), b.typname, b.enumLabels, {
    eq: hasEquality(types, t),
    ord: hasOrdering(types, t),
  })
}

/** By type OID; an OID that is not in the catalogue (a table's row type) is `opaque`. */
export function infoOfOid(types: TypeMap, oid: number, nativeType: string): TypeInfo {
  const t = types.byOid.get(oid)
  return t === undefined ? OPAQUE(nativeType) : infoOfType(types, t, nativeType)
}

const OPAQUE = (nativeType: string): TypeInfo =>
  info(nativeType, 'opaque', '', null, { eq: false, ord: false })

/** The built-in types by the name `format_type` prints, for `describe` without a connection. */
const BUILTIN: Record<string, string> = {
  smallint: 'int2',
  integer: 'int4',
  bigint: 'int8',
  numeric: 'numeric',
  real: 'float4',
  'double precision': 'float8',
  boolean: 'bool',
  text: 'text',
  'character varying': 'varchar',
  character: 'bpchar',
  '"char"': 'char',
  name: 'name',
  bytea: 'bytea',
  date: 'date',
  'time without time zone': 'time',
  'time with time zone': 'timetz',
  'timestamp without time zone': 'timestamp',
  'timestamp with time zone': 'timestamptz',
  interval: 'interval',
  json: 'json',
  jsonb: 'jsonb',
  uuid: 'uuid',
  xml: 'xml',
  oid: 'oid',
  money: 'money',
}
/** Built-ins that are comparable but have no representation of their own. */
const BUILTIN_OPAQUE = new Set([
  'money',
  'inet',
  'cidr',
  'macaddr',
  'macaddr8',
  'bit',
  'bit varying',
  'tsvector',
  'tsquery',
  'pg_lsn',
  'int4range',
  'int8range',
  'numrange',
  'tsrange',
  'tstzrange',
  'daterange',
  'int4multirange',
  'int8multirange',
  'nummultirange',
  'tsmultirange',
  'tstzmultirange',
  'datemultirange',
])

/**
 * The type name without its modifier and array brackets: 'numeric(10,2)[]' is 'numeric',
 * 'timestamp(3) with time zone' is 'timestamp with time zone'.
 */
export function stripTypeModifier(nativeType: string): { base: string; array: boolean } {
  let text = nativeType.trim()
  let array = false
  while (text.endsWith('[]')) {
    array = true
    text = text.slice(0, -2).trimEnd()
  }
  // a modifier is a parenthesised group outside double quotes
  let out = ''
  let quoted = false
  let depth = 0
  for (const ch of text) {
    if (ch === '"') quoted = !quoted
    if (!quoted && ch === '(') depth++
    else if (!quoted && ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0) out += ch
  }
  return { base: out.replace(/\s+/g, ' ').trim(), array }
}

/** `describe` without a connection: built-in types by name; anything else is `opaque`. */
export function describeStatic(nativeType: string): TypeInfo {
  const { base, array } = stripTypeModifier(nativeType)
  if (array) return info(nativeType, 'array', '', null, { eq: true, ord: true })
  const typname = BUILTIN[base]
  if (typname !== undefined) {
    const rep = REP_BY_TYPNAME[typname] ?? 'opaque'
    const noOrder = typname === 'json' || typname === 'xml'
    return info(nativeType, rep, typname, null, { eq: !noOrder, ord: !noOrder })
  }
  if (BUILTIN_OPAQUE.has(base)) return info(nativeType, 'opaque', base, null, { eq: true, ord: true })
  return OPAQUE(nativeType)
}

/** `describe` for a connection: resolves domains, enums and extension types of its database. */
export function describeIn(types: TypeMap, nativeType: string): TypeInfo {
  const { base, array } = stripTypeModifier(nativeType)
  const named = types.byName.get(array ? `${base}[]` : base) ?? types.byName.get(unquoteTypeName(base))
  if (named !== undefined && !array) return infoOfType(types, named, nativeType)
  if (array) {
    const arr = types.byName.get(`${base}[]`)
    if (arr !== undefined) return infoOfType(types, arr, nativeType)
  }
  return describeStatic(nativeType)
}

/** `"My Schema"."my type"` as `My Schema.my type`, the second key the type map has. */
function unquoteTypeName(name: string): string {
  const parts: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < name.length; i++) {
    const ch = name[i] as string
    if (ch === '"') {
      if (quoted && name[i + 1] === '"') {
        cur += '"'
        i++
      } else quoted = !quoted
    } else if (ch === '.' && !quoted) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  parts.push(cur)
  return parts.join('.')
}

const GROUPS: readonly (readonly [label: string, names: readonly string[]])[] = [
  [
    'Numeric',
    [
      'smallint',
      'integer',
      'bigint',
      'numeric',
      'real',
      'double precision',
      'smallserial',
      'serial',
      'bigserial',
      'money',
    ],
  ],
  ['Character', ['character varying', 'character', 'text']],
  [
    'Date and time',
    [
      'date',
      'time without time zone',
      'time with time zone',
      'timestamp without time zone',
      'timestamp with time zone',
      'interval',
    ],
  ],
  ['Boolean', ['boolean']],
  ['Binary', ['bytea']],
  ['JSON', ['json', 'jsonb']],
  ['UUID', ['uuid']],
  ['Network', ['inet', 'cidr', 'macaddr', 'macaddr8']],
  ['Bit string', ['bit', 'bit varying']],
  ['Geometric', ['point', 'line', 'lseg', 'box', 'path', 'polygon', 'circle']],
  ['Text search', ['tsvector', 'tsquery']],
  ['Range', ['int4range', 'int8range', 'numrange', 'tsrange', 'tstzrange', 'daterange']],
  ['XML', ['xml']],
]
const SERIAL_NOTE: Record<string, string> = {
  smallserial: 'smallint with a sequence as its default',
  serial: 'integer with a sequence as its default',
  bigserial: 'bigint with a sequence as its default',
}

const SPATIAL_DECLARATIONS: readonly (readonly [string, string])[] = [
  ['geometry', 'any kind of geometry, in any reference system'],
  ['geometry(Point,4326)', 'points in WGS 84 (longitude, latitude)'],
  ['geometry(LineString,4326)', 'lines in WGS 84'],
  ['geometry(Polygon,4326)', 'polygons in WGS 84'],
  ['geometry(MultiPolygon,4326)', 'sets of polygons in WGS 84'],
  ['geometry(Geometry,4326)', 'any kind of geometry in WGS 84'],
  ['geography', 'any kind, on the spheroid: distances and areas in metres'],
  ['geography(Point,4326)', 'points on the spheroid'],
]

export function createTypeCatalog(): TypeCatalog {
  return {
    async list(s: Session, _scope: ObjectRef): Promise<TypeGroup[]> {
      const types = await pg(s).types(true)
      const groups: TypeGroup[] = GROUPS.map(([label, names]) => ({
        label,
        types: names.map((nativeType) => ({
          nativeType,
          ...(SERIAL_NOTE[nativeType] ? { description: SERIAL_NOTE[nativeType] } : {}),
        })),
      }))
      // PostGIS in this database: the declarations people write most, before the bare type names
      const geometry = [...types.byOid.values()].find((t) => t.typname === 'geometry' && t.typtype === 'b')
      if (geometry !== undefined && types.byName.has(`${geometry.schema}.geography`)) {
        groups.push({
          label: 'Spatial (PostGIS)',
          types: SPATIAL_DECLARATIONS.map(([nativeType, description]) => ({ nativeType, description })),
        })
      }
      const listed = new Set(GROUPS.flatMap(([, names]) => names))
      if (groups.at(-1)?.label === 'Spatial (PostGIS)')
        for (const [name] of SPATIAL_DECLARATIONS) listed.add(name)
      const extra: Record<string, { nativeType: string }[]> = {
        Enumerated: [],
        Domains: [],
        Composite: [],
        'Extension and other types': [],
      }
      const seen = new Set<number>()
      for (const t of types.byOid.values()) {
        if (seen.has(t.oid) || (t.category === 'A' && t.elem !== 0)) continue
        seen.add(t.oid)
        if (t.schema === 'pg_catalog' || t.schema === 'information_schema' || listed.has(t.name)) continue
        const bucket =
          t.typtype === 'e'
            ? 'Enumerated'
            : t.typtype === 'd'
              ? 'Domains'
              : t.typtype === 'c'
                ? 'Composite'
                : 'Extension and other types'
        ;(extra[bucket] as { nativeType: string }[]).push({ nativeType: t.name })
      }
      for (const [label, list] of Object.entries(extra)) {
        if (list.length > 0) {
          groups.push({ label, types: list.sort((a, b) => a.nativeType.localeCompare(b.nativeType, 'en')) })
        }
      }
      return groups
    },
    describe: (s, _scope, nativeType) => describeType(s, nativeType),
  }
}

/**
 * A type of a connection: its enum values, domains and extension types come from the catalogue of
 * the session's database. A name without a schema is resolved as the server prints it (format_type).
 */
export async function describeType(s: Session, nativeType: string): Promise<TypeInfo> {
  return describeIn(await pg(s).types(), nativeType)
}
