/**
 * Object kinds with a create, alter and drop form (`engine.feature('ddl')`): databases, schemas,
 * extensions and sequences. A change is a value: `script` returns its statements and `apply` runs
 * the same statements, in one transaction where the server allows one (CREATE, ALTER … SET
 * TABLESPACE and DROP of a database run alone). What the connected role may not do, the server
 * refuses, and the refusal comes back as a `permission` error.
 *
 * Relations, routines and types have no form here yet; their definitions are read through the
 * `definitions` port.
 */
import type { Cell, NativeQuery, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type {
  DdlChange,
  DdlPort,
  ObjectKindSpec,
  ObjectProperties,
  ObjectSummary,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { run, runAll } from './admin/run.ts'
import { definition } from './definitions.ts'
import { PgEngineError } from './errors.ts'
import { READ_KIND_SPECS, readAddress, readFacts } from './object-facts.ts'
import { objectStatement } from './object-statements.ts'
import { cellBoolean, flag, optionText, readOptions } from './options.ts'
import { type PgSession, pg } from './session.ts'
import { atLeast, major } from './version.ts'

const q = quoteIdentAlways
const lit = quoteLiteral
const yes = (v: string | null | undefined): Cell => (v === 't' ? 'true' : 'false')
const refuse = (message: string, sqlState?: string): never => {
  throw new PgEngineError('other', message, sqlState !== undefined ? { sqlState } : {})
}
const missing = (what: string, sqlState: string): never => {
  throw new PgEngineError('not-found', `There is no ${what}`, { sqlState })
}

export const PG_DDL_KINDS = ['database', 'schema', 'extension', 'sequence'] as const
export type PgDdlKind = (typeof PG_DDL_KINDS)[number]

interface Address {
  kind: PgDdlKind
  database: string
  schema: string | null
  name: string
}

/** Where a reference of one of the kinds points; any other reference is refused. */
function addressOf(s: PgSession, ref: ObjectRef): Address {
  if (ref.server !== s.serverIndex) refuse('The reference belongs to another server')
  const [db, second, third, ...rest] = ref.path
  if (db === undefined || db.kind !== 'database' || rest.length > 0) {
    return refuse('The reference does not name a database, a schema, an extension or a sequence')
  }
  if (second === undefined) return { kind: 'database', database: db.name, schema: null, name: db.name }
  // everything below a database is reached on a connection to that database
  if (db.name !== s.database) {
    refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
  }
  if (third === undefined) {
    if (second.kind === 'schema')
      return { kind: 'schema', database: db.name, schema: null, name: second.name }
    if (second.kind === 'extension') {
      return { kind: 'extension', database: db.name, schema: null, name: second.name }
    }
  } else if (second.kind === 'schema' && third.kind === 'sequence') {
    return { kind: 'sequence', database: db.name, schema: second.name, name: third.name }
  }
  return refuse('The reference does not name a database, a schema, an extension or a sequence')
}

// ── the forms ──────────────────────────────────────────────────────────────────────────────────

const text = (name: string, label: string, extra: Partial<PropertySpec> = {}): PropertySpec => ({
  name,
  label,
  type: 'text',
  ...extra,
})
const CREATE = ['create'] as const
const NAME = text('name', 'Name', { required: true })
const OWNER = text('owner', 'Owner')
const COMMENT: PropertySpec = { name: 'comment', label: 'Comment', type: 'textarea' }

function kindSpecs(s: PgSession): ObjectKindSpec[] {
  const v15 = atLeast(s.identity, major(15))
  const v17 = atLeast(s.identity, major(17))
  const providers = ['libc', ...(v15 ? ['icu'] : []), ...(v17 ? ['builtin'] : [])]
  return [
    {
      kind: 'database',
      label: 'Database',
      parentKinds: [],
      actions: ['create', 'alter', 'rename', 'drop', 'comment'],
      properties: [
        NAME,
        OWNER,
        text('template', 'Template', { on: CREATE, default: 'template1' }),
        text('encoding', 'Encoding', { on: CREATE }),
        ...(v15
          ? [
              {
                name: 'localeProvider',
                label: 'Locale provider',
                type: 'select',
                options: providers.map((value) => ({ value, label: value })),
                on: CREATE,
              } as PropertySpec,
            ]
          : []),
        text('locale', 'Locale', { on: CREATE }),
        text('collate', 'Collation order (LC_COLLATE)', { on: CREATE }),
        text('ctype', 'Character classification (LC_CTYPE)', { on: CREATE }),
        ...(v15 ? [text('icuLocale', 'ICU locale', { on: CREATE })] : []),
        text('tablespace', 'Tablespace'),
        { name: 'connectionLimit', label: 'Connection limit', type: 'integer', default: '-1' },
        flag('allowConnections', 'Allow connections', { default: 'true' }),
        flag('isTemplate', 'Template database', { default: 'false' }),
        COMMENT,
      ],
      dropOptions: [flag('force', 'Disconnect its sessions first (FORCE)')],
    },
    {
      kind: 'schema',
      label: 'Schema',
      parentKinds: ['database'],
      actions: ['create', 'alter', 'rename', 'drop', 'comment'],
      properties: [NAME, OWNER, COMMENT],
      dropOptions: [flag('cascade', 'With everything in it (CASCADE)')],
    },
    {
      kind: 'extension',
      label: 'Extension',
      parentKinds: ['database'],
      actions: ['create', 'alter', 'drop', 'comment'],
      properties: [
        text('name', 'Name', { required: true, on: CREATE }),
        text('version', 'Version', { help: 'Empty: the default version of the server.' }),
        text('schema', 'Schema', { help: 'Only a relocatable extension can be moved later.' }),
        COMMENT,
      ],
      createOptions: [flag('cascade', 'Install the extensions it needs (CASCADE)')],
      dropOptions: [flag('cascade', 'With everything that depends on it (CASCADE)')],
    },
    {
      kind: 'sequence',
      label: 'Sequence',
      parentKinds: ['schema'],
      actions: ['create', 'alter', 'rename', 'drop', 'comment'],
      properties: [
        NAME,
        text('schema', 'Schema', { on: ['alter'] }),
        OWNER,
        {
          name: 'dataType',
          label: 'Type',
          type: 'select',
          options: ['smallint', 'integer', 'bigint'].map((value) => ({ value, label: value })),
          default: 'bigint',
        },
        { name: 'start', label: 'Start', type: 'integer' },
        { name: 'increment', label: 'Increment', type: 'integer', default: '1' },
        { name: 'min', label: 'Minimum', type: 'integer' },
        { name: 'max', label: 'Maximum', type: 'integer' },
        { name: 'cache', label: 'Cache', type: 'integer', default: '1' },
        flag('cycle', 'Cycle', { default: 'false' }),
        text('ownedBy', 'Owned by column', { help: 'schema.table.column; empty: none.' }),
        { name: 'restart', label: 'Restart with', type: 'integer', on: ['alter'] },
        COMMENT,
      ],
      dropOptions: [flag('cascade', 'With what depends on it (CASCADE)')],
    },
  ]
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────

const DATABASE = (v15: boolean, v17: boolean) => `
SELECT d.datname, pg_catalog.pg_get_userbyid(d.datdba), pg_catalog.pg_encoding_to_char(d.encoding),
       ${v15 ? `CASE d.datlocprovider WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu' WHEN 'b' THEN 'builtin' END` : `'libc'`},
       d.datcollate, d.datctype,
       ${v17 ? 'd.datlocale' : v15 ? 'd.daticulocale' : 'NULL'},
       t.spcname, d.datconnlimit, d.datallowconn, d.datistemplate,
       pg_catalog.shobj_description(d.oid, 'pg_database'),
       CASE WHEN pg_catalog.has_database_privilege(d.oid, 'CONNECT')
            THEN pg_catalog.pg_database_size(d.oid) END
  FROM pg_catalog.pg_database d
  LEFT JOIN pg_catalog.pg_tablespace t ON t.oid = d.dattablespace`

type Row = (string | null)[]

function databaseValues(r: Row): Record<string, Cell> {
  return {
    name: r[0] ?? null,
    owner: r[1] ?? null,
    encoding: r[2] ?? null,
    localeProvider: r[3] ?? null,
    collate: r[4] ?? null,
    ctype: r[5] ?? null,
    icuLocale: r[3] === 'libc' ? null : (r[6] ?? null),
    locale: r[3] === 'builtin' ? (r[6] ?? null) : null,
    tablespace: r[7] ?? null,
    connectionLimit: r[8] ?? null,
    allowConnections: yes(r[9]),
    isTemplate: yes(r[10]),
    comment: r[11] ?? null,
    size: r[12] ?? null,
  }
}

const SCHEMA = `
SELECT n.nspname, pg_catalog.pg_get_userbyid(n.nspowner), pg_catalog.obj_description(n.oid, 'pg_namespace')
  FROM pg_catalog.pg_namespace n`

const EXTENSION = `
SELECT a.name, e.extversion, a.default_version, n.nspname, e.extrelocatable,
       coalesce(pg_catalog.obj_description(e.oid, 'pg_extension'), a.comment),
       ARRAY(SELECT v.version FROM pg_catalog.pg_available_extension_versions v
              WHERE v.name = a.name ORDER BY v.version)::pg_catalog.text,
       (SELECT v.requires::pg_catalog.text FROM pg_catalog.pg_available_extension_versions v
         WHERE v.name = a.name AND v.version = coalesce(e.extversion, a.default_version) LIMIT 1),
       (SELECT pg_catalog.bool_or(v.trusted) FROM pg_catalog.pg_available_extension_versions v
         WHERE v.name = a.name AND v.version = a.default_version)
  FROM pg_catalog.pg_available_extensions a
  LEFT JOIN pg_catalog.pg_extension e ON e.extname = a.name
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace`

/** `{a,b}` as the server prints a simple name array, to a list cell. */
function names(text: string | null): Cell {
  const inner = (text ?? '{}').replace(/^\{+|\}+$/g, '')
  return { list: inner === '' ? [] : inner.split(',').map((v) => v.replace(/^"|"$/g, '')) }
}

function extensionValues(r: Row): Record<string, Cell> {
  return {
    name: r[0] ?? null,
    version: r[1] ?? null,
    defaultVersion: r[2] ?? null,
    schema: r[3] ?? null,
    relocatable: r[1] === null ? null : yes(r[4]),
    comment: r[5] ?? null,
    versions: names(r[6] ?? null),
    requires: names(r[7] ?? null),
    trusted: yes(r[8]),
    installed: r[1] === null ? 'false' : 'true',
  }
}

const SEQUENCE = `
SELECT c.relname, n.nspname, pg_catalog.pg_get_userbyid(c.relowner),
       pg_catalog.format_type(q.seqtypid, NULL), q.seqstart, q.seqincrement, q.seqmin, q.seqmax,
       q.seqcache, q.seqcycle,
       (SELECT pg_catalog.quote_ident(tn.nspname) || '.' || pg_catalog.quote_ident(tc.relname) || '.' ||
               pg_catalog.quote_ident(a.attname)
          FROM pg_catalog.pg_depend dep
          JOIN pg_catalog.pg_class tc ON tc.oid = dep.refobjid
          JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
          JOIN pg_catalog.pg_attribute a ON a.attrelid = dep.refobjid AND a.attnum = dep.refobjsubid
         WHERE dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dep.objid = c.oid
           AND dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dep.deptype IN ('a', 'i')
         LIMIT 1),
       pg_catalog.obj_description(c.oid, 'pg_class'),
       CASE WHEN pg_catalog.has_sequence_privilege(c.oid, 'SELECT, USAGE')
            THEN pg_catalog.pg_sequence_last_value(c.oid) END,
       EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
                WHERE dep.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dep.objid = c.oid
                  AND dep.deptype = 'i')
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_sequence q ON q.seqrelid = c.oid`

function sequenceValues(r: Row): Record<string, Cell> {
  return {
    name: r[0] ?? null,
    schema: r[1] ?? null,
    owner: r[2] ?? null,
    dataType: r[3] ?? null,
    start: r[4] ?? null,
    increment: r[5] ?? null,
    min: r[6] ?? null,
    max: r[7] ?? null,
    cache: r[8] ?? null,
    cycle: yes(r[9]),
    ownedBy: r[10] ?? null,
    comment: r[11] ?? null,
    lastValue: r[12] ?? null,
    identity: yes(r[13]),
  }
}

async function read(s: PgSession, a: Address): Promise<Record<string, Cell>> {
  const v15 = atLeast(s.identity, major(15))
  const v17 = atLeast(s.identity, major(17))
  switch (a.kind) {
    case 'database': {
      const r = (await run(s, `${DATABASE(v15, v17)} WHERE d.datname = $1::pg_catalog.name`, [a.name], 'ddl'))
        .rows[0]
      return r === undefined ? missing(`database "${a.name}"`, '3D000') : databaseValues(r)
    }
    case 'schema': {
      const r = (await run(s, `${SCHEMA} WHERE n.nspname = $1::pg_catalog.name`, [a.name], 'ddl')).rows[0]
      if (r === undefined) return missing(`schema "${a.name}"`, '3F000')
      return { name: r[0] ?? null, owner: r[1] ?? null, comment: r[2] ?? null }
    }
    case 'extension': {
      const r = (await run(s, `${EXTENSION} WHERE a.name = $1::pg_catalog.name`, [a.name], 'ddl')).rows[0]
      return r === undefined ? missing(`extension "${a.name}" on this server`, '0A000') : extensionValues(r)
    }
    case 'sequence': {
      const r = (
        await run(
          s,
          `${SEQUENCE} WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name`,
          [a.schema, a.name],
          'ddl',
        )
      ).rows[0]
      return r === undefined ? missing(`sequence "${a.schema}.${a.name}"`, '42P01') : sequenceValues(r)
    }
  }
}

// ── writing ────────────────────────────────────────────────────────────────────────────────────

/** The values of a form: text by property name, with the conversions a statement needs. */
class Values {
  constructor(
    readonly kind: string,
    readonly values: Readonly<Record<string, Cell>>,
  ) {}
  has(name: string): boolean {
    const v = this.values[name]
    return v !== undefined && v !== null && v !== ''
  }
  text(name: string): string {
    return optionText(name, this.values[name] ?? null)
  }
  int(name: string): string {
    const v = this.text(name)
    if (!/^-?\d{1,19}$/.test(v)) refuse(`"${name}" is a whole number`)
    return v
  }
  bool(name: string): boolean {
    return cellBoolean(name, this.values[name] ?? null)
  }
  /** Whether the value differs from `before` (both sides read as text; null and '' are the same). */
  changed(name: string, before: Values): boolean {
    if (this.values[name] === undefined) return false
    const norm = (v: Cell | undefined) =>
      v === undefined || v === null || v === '' ? null : JSON.stringify(v)
    return norm(this.values[name]) !== norm(before.values[name])
  }
}

function known(spec: ObjectKindSpec, values: Readonly<Record<string, Cell>>, on: 'create' | 'alter'): void {
  const byName = new Map(spec.properties.map((p) => [p.name, p]))
  for (const [name, value] of Object.entries(values)) {
    const p = byName.get(name)
    // what `properties` reports beside the form's fields (a size, a last value) is ignored coming back
    if (p === undefined) continue
    if (p.on !== undefined && !p.on.includes(on) && value !== null && value !== '' && on === 'create') {
      refuse(`"${name}" cannot be given when the ${spec.label.toLowerCase()} is created`)
    }
  }
}

const commentOn = (what: string, comment: Cell | undefined): string =>
  `COMMENT ON ${what} IS ${comment === null || comment === undefined || comment === '' ? 'NULL' : lit(optionText('comment', comment))}`

/** A column as `schema.table.column`, each part quoted where it needs it, re-quoted for the statement. */
function ownedBy(value: string): string {
  if (value.toLowerCase() === 'none') return 'NONE'
  const parts: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string
    if (quoted) {
      if (ch === '"' && value[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === '"') quoted = false
      else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === '.') {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  parts.push(cur)
  if (quoted || parts.length !== 3 || parts.some((p) => p === '')) {
    refuse('A sequence is owned by a column written as schema.table.column')
  }
  return parts.map(q).join('.')
}

function createStatements(
  s: PgSession,
  a: Address,
  v: Values,
  o: Record<string, boolean | number | string | string[]>,
): string[] {
  const out: string[] = []
  switch (a.kind) {
    case 'database': {
      const w: string[] = []
      if (v.has('owner')) w.push(`OWNER = ${q(v.text('owner'))}`)
      if (v.has('template')) w.push(`TEMPLATE = ${q(v.text('template'))}`)
      if (v.has('encoding')) w.push(`ENCODING = ${lit(v.text('encoding'))}`)
      if (v.has('localeProvider')) {
        if (!atLeast(s.identity, major(15))) refuse('A locale provider needs PostgreSQL 15')
        const p = v.text('localeProvider')
        if (!['libc', 'icu', 'builtin'].includes(p)) refuse(`"${p}" is not a locale provider`)
        w.push(`LOCALE_PROVIDER = ${p}`)
      }
      if (v.has('locale')) w.push(`LOCALE = ${lit(v.text('locale'))}`)
      if (v.has('collate')) w.push(`LC_COLLATE = ${lit(v.text('collate'))}`)
      if (v.has('ctype')) w.push(`LC_CTYPE = ${lit(v.text('ctype'))}`)
      if (v.has('icuLocale')) w.push(`ICU_LOCALE = ${lit(v.text('icuLocale'))}`)
      if (v.has('tablespace')) w.push(`TABLESPACE = ${q(v.text('tablespace'))}`)
      if (v.has('allowConnections')) w.push(`ALLOW_CONNECTIONS = ${v.bool('allowConnections')}`)
      if (v.has('connectionLimit')) w.push(`CONNECTION LIMIT = ${v.int('connectionLimit')}`)
      if (v.has('isTemplate')) w.push(`IS_TEMPLATE = ${v.bool('isTemplate')}`)
      out.push(`CREATE DATABASE ${q(a.name)}${w.length > 0 ? ` WITH ${w.join(' ')}` : ''}`)
      if (v.has('comment')) out.push(commentOn(`DATABASE ${q(a.name)}`, v.values.comment))
      break
    }
    case 'schema':
      out.push(`CREATE SCHEMA ${q(a.name)}${v.has('owner') ? ` AUTHORIZATION ${q(v.text('owner'))}` : ''}`)
      if (v.has('comment')) out.push(commentOn(`SCHEMA ${q(a.name)}`, v.values.comment))
      break
    case 'extension': {
      const w: string[] = []
      if (v.has('schema')) w.push(`SCHEMA ${q(v.text('schema'))}`)
      if (v.has('version')) w.push(`VERSION ${lit(v.text('version'))}`)
      if (o.cascade === true) w.push('CASCADE')
      out.push(`CREATE EXTENSION ${q(a.name)}${w.length > 0 ? ` WITH ${w.join(' ')}` : ''}`)
      if (v.has('comment')) out.push(commentOn(`EXTENSION ${q(a.name)}`, v.values.comment))
      break
    }
    case 'sequence': {
      const name = quoteQualifiedAlways(a.schema as string, a.name)
      const w = sequenceWords(v, null)
      out.push(`CREATE SEQUENCE ${name}${w.length > 0 ? ` ${w.join(' ')}` : ''}`)
      if (v.has('owner')) out.push(`ALTER SEQUENCE ${name} OWNER TO ${q(v.text('owner'))}`)
      if (v.has('comment')) out.push(commentOn(`SEQUENCE ${name}`, v.values.comment))
      break
    }
  }
  return out
}

function sequenceWords(v: Values, before: Values | null): string[] {
  const w: string[] = []
  const set = (name: string) => (before === null ? v.has(name) : v.changed(name, before))
  if (set('dataType')) {
    const t = v.text('dataType')
    if (!['smallint', 'integer', 'bigint'].includes(t)) refuse('A sequence is smallint, integer or bigint')
    w.push(`AS ${t}`)
  }
  if (set('increment')) w.push(`INCREMENT BY ${v.int('increment')}`)
  if (set('min')) w.push(v.has('min') ? `MINVALUE ${v.int('min')}` : 'NO MINVALUE')
  if (set('max')) w.push(v.has('max') ? `MAXVALUE ${v.int('max')}` : 'NO MAXVALUE')
  if (set('start') && v.has('start')) w.push(`START WITH ${v.int('start')}`)
  if (before !== null && v.has('restart')) w.push(`RESTART WITH ${v.int('restart')}`)
  if (set('cache')) w.push(`CACHE ${v.int('cache')}`)
  if (set('cycle')) w.push(v.bool('cycle') ? 'CYCLE' : 'NO CYCLE')
  if (set('ownedBy')) w.push(`OWNED BY ${v.has('ownedBy') ? ownedBy(v.text('ownedBy')) : 'NONE'}`)
  return w
}

/** Attribute changes first, the move and the new name last: each statement names the object as it then is. */
function alterStatements(a: Address, before: Values, v: Values): string[] {
  const out: string[] = []
  const renamed = v.changed('name', before) && v.has('name') ? v.text('name') : null
  switch (a.kind) {
    case 'database': {
      const name = q(a.name)
      const w: string[] = []
      if (v.changed('allowConnections', before)) w.push(`ALLOW_CONNECTIONS ${v.bool('allowConnections')}`)
      if (v.changed('connectionLimit', before)) w.push(`CONNECTION LIMIT ${v.int('connectionLimit')}`)
      if (v.changed('isTemplate', before)) w.push(`IS_TEMPLATE ${v.bool('isTemplate')}`)
      if (w.length > 0) out.push(`ALTER DATABASE ${name} WITH ${w.join(' ')}`)
      if (v.changed('owner', before) && v.has('owner')) {
        out.push(`ALTER DATABASE ${name} OWNER TO ${q(v.text('owner'))}`)
      }
      if (v.changed('tablespace', before) && v.has('tablespace')) {
        out.push(`ALTER DATABASE ${name} SET TABLESPACE ${q(v.text('tablespace'))}`)
      }
      if (v.changed('comment', before)) out.push(commentOn(`DATABASE ${name}`, v.values.comment))
      if (renamed !== null) out.push(`ALTER DATABASE ${name} RENAME TO ${q(renamed)}`)
      break
    }
    case 'schema': {
      const name = q(a.name)
      if (v.changed('owner', before) && v.has('owner')) {
        out.push(`ALTER SCHEMA ${name} OWNER TO ${q(v.text('owner'))}`)
      }
      if (v.changed('comment', before)) out.push(commentOn(`SCHEMA ${name}`, v.values.comment))
      if (renamed !== null) out.push(`ALTER SCHEMA ${name} RENAME TO ${q(renamed)}`)
      break
    }
    case 'extension': {
      const name = q(a.name)
      if (renamed !== null) refuse('An extension cannot be renamed')
      if (v.changed('version', before)) {
        out.push(`ALTER EXTENSION ${name} UPDATE${v.has('version') ? ` TO ${lit(v.text('version'))}` : ''}`)
      }
      if (v.changed('schema', before) && v.has('schema')) {
        out.push(`ALTER EXTENSION ${name} SET SCHEMA ${q(v.text('schema'))}`)
      }
      if (v.changed('comment', before)) out.push(commentOn(`EXTENSION ${name}`, v.values.comment))
      break
    }
    case 'sequence': {
      let schema = a.schema as string
      let name = quoteQualifiedAlways(schema, a.name)
      const w = sequenceWords(v, before)
      if (w.length > 0) out.push(`ALTER SEQUENCE ${name} ${w.join(' ')}`)
      if (v.changed('owner', before) && v.has('owner')) {
        out.push(`ALTER SEQUENCE ${name} OWNER TO ${q(v.text('owner'))}`)
      }
      if (v.changed('comment', before)) out.push(commentOn(`SEQUENCE ${name}`, v.values.comment))
      if (v.changed('schema', before) && v.has('schema')) {
        out.push(`ALTER SEQUENCE ${name} SET SCHEMA ${q(v.text('schema'))}`)
        schema = v.text('schema')
        name = quoteQualifiedAlways(schema, a.name)
      }
      if (renamed !== null) out.push(`ALTER SEQUENCE ${name} RENAME TO ${q(renamed)}`)
      break
    }
  }
  return out
}

function dropStatements(
  s: PgSession,
  a: Address,
  o: Record<string, boolean | number | string | string[]>,
): string[] {
  const cascade = o.cascade === true ? ' CASCADE' : ''
  switch (a.kind) {
    case 'database':
      if (a.name === s.database) refuse('The database this connection uses cannot be dropped', '55006')
      return [`DROP DATABASE ${q(a.name)}${o.force === true ? ' WITH (FORCE)' : ''}`]
    case 'schema':
      return [`DROP SCHEMA ${q(a.name)}${cascade}`]
    case 'extension':
      return [`DROP EXTENSION ${q(a.name)}${cascade}`]
    case 'sequence':
      return [`DROP SEQUENCE ${quoteQualifiedAlways(a.schema as string, a.name)}${cascade}`]
  }
}

/** Statements that the server refuses inside a transaction block. */
const alone = (text: string): boolean =>
  /^(CREATE|DROP) DATABASE /.test(text) || /^ALTER DATABASE .* SET TABLESPACE /.test(text)

export function createDdlPort(): DdlPort {
  function statements(s: PgSession, change: DdlChange): string[] {
    const a = addressOf(s, change.ref)
    const spec = kindSpecs(s).find((k) => k.kind === a.kind) as ObjectKindSpec
    for (const side of [change.before, change.after]) {
      if (side !== null && side.kind !== a.kind) refuse(`The properties are not those of a ${a.kind}`)
    }
    if (change.after === null) {
      if (change.before === null) refuse('A change creates, alters or drops')
      return dropStatements(s, a, readOptions(spec.dropOptions ?? [], change.options))
    }
    const after = new Values(a.kind, change.after.values)
    if (change.before === null) {
      known(spec, change.after.values, 'create')
      if (after.has('name') && after.text('name') !== a.name) {
        refuse('The name of a new object is the name of its reference')
      }
      return createStatements(s, a, after, readOptions(spec.createOptions ?? [], change.options))
    }
    if (change.options !== undefined && Object.keys(change.options).length > 0) {
      refuse('An alteration takes no options')
    }
    return alterStatements(a, new Values(a.kind, change.before.values), after)
  }

  const wrap = <T>(fn: () => T): T => {
    try {
      return fn()
    } catch (e) {
      // a quoting helper refuses a name it cannot write
      if (e instanceof RangeError) throw new PgEngineError('other', e.message)
      throw e
    }
  }

  const queries = (texts: readonly string[]): NativeQuery[] =>
    texts.map((text) => ({ language: PG_SQL, text }))

  return {
    // the kinds with a form, then the kinds that are only read (no action)
    // a kind that has a form of its own is that one: the read-only description stands in until then
    kinds: (s) => {
      const own = kindSpecs(pg(s))
      return [...own, ...READ_KIND_SPECS.filter((r) => !own.some((k) => k.kind === r.kind))]
    },

    async list(session, parent, kind): Promise<ObjectSummary[]> {
      const s = pg(session)
      const v15 = atLeast(s.identity, major(15))
      const v17 = atLeast(s.identity, major(17))
      const server = parent.server
      if (kind === 'database') {
        if (parent.path.length > 0) refuse('Databases are listed below the server')
        const rows = (await run(s, `${DATABASE(v15, v17)} ORDER BY d.datistemplate, d.datname`, [], 'ddl'))
          .rows
        return rows.map((r) => ({
          ref: { server, path: [{ kind: 'database', name: r[0] as string }] },
          kind,
          label: r[0] as string,
          summary: databaseValues(r),
          features: r[10] === 't' ? ['template'] : [],
        }))
      }
      const db = parent.path[0]
      if (db === undefined || db.kind !== 'database' || db.name !== s.database) {
        return refuse(`This connection is to the database "${s.database}"`)
      }
      if (kind === 'schema') {
        const rows = (
          await run(
            s,
            `${SCHEMA} WHERE n.nspname OPERATOR(pg_catalog.!~) '^pg_(toast|temp)' ORDER BY n.nspname`,
            [],
            'ddl',
          )
        ).rows
        return rows.map((r) => ({
          ref: { server, path: [db, { kind: 'schema', name: r[0] as string }] },
          kind,
          label: r[0] as string,
          summary: { name: r[0] ?? null, owner: r[1] ?? null, comment: r[2] ?? null },
          features: [],
        }))
      }
      if (kind === 'extension') {
        const rows = (await run(s, `${EXTENSION} ORDER BY e.oid IS NULL, a.name`, [], 'ddl')).rows
        return rows.map((r) => ({
          ref: { server, path: [db, { kind: 'extension', name: r[0] as string }] },
          kind,
          label: r[0] as string,
          summary: extensionValues(r),
          features: r[1] === null ? ['available'] : ['installed'],
        }))
      }
      if (kind === 'sequence') {
        const schema = parent.path[1]
        if (schema === undefined || schema.kind !== 'schema' || parent.path.length !== 2) {
          return refuse('Sequences are listed below a schema')
        }
        const rows = (
          await run(
            s,
            `${SEQUENCE} WHERE n.nspname = $1::pg_catalog.name ORDER BY c.relname`,
            [schema.name],
            'ddl',
          )
        ).rows
        return rows.map((r) => ({
          ref: { server, path: [db, schema, { kind: 'sequence', name: r[0] as string }] },
          kind,
          label: r[0] as string,
          summary: sequenceValues(r),
          features: r[13] === 't' ? ['identity'] : [],
        }))
      }
      return refuse(`There is no list of "${kind}" objects`)
    },

    async facts(session, ref) {
      const s = pg(session)
      const a = readAddress(s, ref)
      if (a === null) {
        throw new PgEngineError('other', 'There are no facts to read for this kind of object', {
          sqlState: '0A000',
        })
      }
      const spec = READ_KIND_SPECS.find((k) => k.kind === a.kind) as ObjectKindSpec
      return { kind: a.kind, properties: spec.properties, values: await readFacts(s, a) }
    },

    statement: (session, ref, action, values) => objectStatement(pg(session), ref, action, values),

    async properties(session, ref): Promise<ObjectProperties> {
      const s = pg(session)
      const read_ = readAddress(s, ref)
      if (read_ !== null && !kindSpecs(s).some((k) => k.kind === read_.kind)) {
        return { kind: read_.kind, values: await readFacts(s, read_) }
      }
      const a = addressOf(s, ref)
      return { kind: a.kind, values: await read(s, a) }
    },

    async definition(session, ref) {
      const s = pg(session)
      if (readAddress(s, ref) !== null) return [{ language: PG_SQL, text: (await definition(s, ref)).sql }]
      const a = addressOf(s, ref)
      if (a.kind === 'schema' || a.kind === 'sequence') {
        return [{ language: PG_SQL, text: (await definition(s, ref)).sql }]
      }
      // a database or an extension as it is: the statements that would create it the same again
      const now = await read(s, a)
      if (a.kind === 'extension' && now.installed !== 'true') {
        return missing(`extension "${a.name}" in this database`, '42704')
      }
      const keep = a.kind === 'database' ? { ...now, template: 'template0' } : now
      const values = Object.fromEntries(
        Object.entries(keep).filter(([k]) => !['size', 'name', 'defaultVersion', 'versions'].includes(k)),
      )
      // the locale columns a provider does not use are not written back
      if (a.kind === 'database' && values.localeProvider === 'builtin') values.icuLocale = null
      return queries(wrap(() => createStatements(s, a, new Values(a.kind, values), {})))
    },

    async script(session, change) {
      return queries(wrap(() => statements(pg(session), change)))
    },

    async apply(session, change) {
      const s = pg(session)
      const texts = wrap(() => statements(s, change))
      // the application's own idle connections to a database do not hold up its rename or drop
      if (change.ref.path.length === 1 && change.before !== null)
        await s.idleOut(change.ref.path[0]?.name ?? '')
      if (texts.some(alone)) {
        if (s.txStatus !== 'I') {
          refuse(
            `${(texts.find(alone) as string).split(' ', 2).join(' ')} cannot run inside a transaction block`,
            '25001',
          )
        }
        for (const text of texts) await run(s, text, [], 'ddl')
      } else {
        await runAll(s, texts, 'ddl')
      }
      // the type catalogue of the database changes with its extensions
      if (texts.some((t) => / EXTENSION /.test(t))) s.shared.types = null
      return queries(texts)
    },

    async dependencies(session, ref) {
      const s = pg(session)
      const a = addressOf(s, ref)
      if (a.kind !== 'extension') return { dependsOn: [], dependents: [] }
      const server = ref.server
      const db = { kind: 'database', name: s.database }
      // What is not part of the extension and needs something of it: a table with a column of one
      // of its types, a view that calls one of its functions, an index of one of its operator
      // classes. A DROP refuses while these exist; with CASCADE they go too (of a table, the column).
      const rows = (
        await run(
          s,
          `WITH members AS (
             SELECT d.classid, d.objid
               FROM pg_catalog.pg_extension e
               JOIN pg_catalog.pg_depend d ON d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
                                          AND d.refobjid = e.oid AND d.deptype = 'e'
              WHERE e.extname = $1::pg_catalog.name
           ), users AS (
             SELECT DISTINCT CASE d.classid
                      WHEN 'pg_catalog.pg_class'::pg_catalog.regclass THEN d.objid
                      WHEN 'pg_catalog.pg_rewrite'::pg_catalog.regclass
                        THEN (SELECT r.ev_class FROM pg_catalog.pg_rewrite r WHERE r.oid = d.objid)
                      WHEN 'pg_catalog.pg_attrdef'::pg_catalog.regclass
                        THEN (SELECT ad.adrelid FROM pg_catalog.pg_attrdef ad WHERE ad.oid = d.objid)
                      WHEN 'pg_catalog.pg_constraint'::pg_catalog.regclass
                        THEN (SELECT nullif(co.conrelid, 0) FROM pg_catalog.pg_constraint co WHERE co.oid = d.objid)
                    END AS relid
               FROM pg_catalog.pg_depend d
               JOIN members m ON m.classid = d.refclassid AND m.objid = d.refobjid
              WHERE d.deptype IN ('n', 'a')
                AND NOT EXISTS (SELECT 1 FROM members x WHERE x.classid = d.classid AND x.objid = d.objid)
           )
           SELECT n.nspname, c.relname,
                  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
                                 WHEN 'm' THEN 'matview' WHEN 'f' THEN 'foreign-table' WHEN 'S' THEN 'sequence'
                                 WHEN 'i' THEN 'index' WHEN 'I' THEN 'index' END,
                  (SELECT t.relname FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
                    WHERE i.indexrelid = c.oid)
             FROM users u
             JOIN pg_catalog.pg_class c ON c.oid = u.relid AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'i', 'I')
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            ORDER BY 1, 2`,
          [a.name],
          'ddl',
        )
      ).rows
      const needs = (
        await run(
          s,
          `SELECT r.extname FROM pg_catalog.pg_extension e
             JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_extension'::pg_catalog.regclass
                                        AND d.objid = e.oid
                                        AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
             JOIN pg_catalog.pg_extension r ON r.oid = d.refobjid
            WHERE e.extname = $1::pg_catalog.name ORDER BY 1`,
          [a.name],
          'ddl',
        )
      ).rows
      return {
        dependsOn: needs.map((r) => ({ server, path: [db, { kind: 'extension', name: r[0] as string }] })),
        dependents: rows.map((r) => ({
          server,
          path: [
            db,
            { kind: 'schema', name: r[0] as string },
            // an index is addressed below its table
            ...(r[3] != null ? [{ kind: 'table', name: r[3] }] : []),
            { kind: r[2] as string, name: r[1] as string },
          ],
        })),
      }
    },
  }
}

// kept for the unit tests of the statement builders
export const ddlInternals = {
  createStatements,
  alterStatements,
  dropStatements,
  sequenceWords,
  ownedBy,
  Values,
}
