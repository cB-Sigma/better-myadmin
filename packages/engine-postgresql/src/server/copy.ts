/**
 * Copies (capability `structure.duplicate`): a table under another name or into another schema of its
 * database, with its records, its structure only, or its records only into a table that is there;
 * and a database, by `CREATE DATABASE … TEMPLATE`.
 *
 * A table's structure is `CREATE TABLE … (LIKE … INCLUDING ALL)`: columns, defaults, identity,
 * generated columns, CHECK and NOT NULL constraints, indexes (with the primary key and the unique
 * constraints), storage, compression, statistics and the comments of columns, constraints and
 * indexes. What LIKE leaves out is added by statements of its own: the comment of the table, a
 * sequence of its own for each serial column (otherwise the copy draws from the source's), its
 * foreign keys (a reference of the table to itself points to the copy) and its privileges.
 * Triggers, rules, policies and partitions are not copied.
 *
 * The records are `INSERT … OVERRIDING SYSTEM VALUE SELECT` of the columns that are not generated,
 * then each sequence of the copy goes on from the largest value copied.
 *
 * Emptying a table (capability `structure.empty`) is `TRUNCATE TABLE`: the identity and serial
 * sequences go on where they were, and a table that a foreign key refers to is refused by the
 * server (`0A000`), whether or not a record refers to it, so nothing is removed.
 *
 * A database is copied by the server only while no other connection uses the source; then the
 * copy is refused with kind `busy`, and the app copies through the dump (`copyByDump`), as it
 * does a copy of a database's structure only and of a table into another database.
 */
import type { Cell, NativeQuery, ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import type { DdlPort, ObjectCopy, Session } from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { records, run, runAll } from './admin/run.ts'
import { PgEngineError } from './errors.ts'
import { flag, readOptions } from './options.ts'
import { type PgSession, pg } from './session.ts'

const q = quoteIdentAlways
const lit = quoteLiteral
const refuse = (message: string, sqlState?: string): never => {
  throw new PgEngineError('other', message, sqlState !== undefined ? { sqlState } : {})
}

type Place =
  | { kind: 'database'; name: string }
  | { kind: 'table'; database: string; schema: string; name: string }

function placeOf(s: PgSession, ref: ObjectRef): Place {
  if (ref.server !== s.serverIndex) refuse('The reference belongs to another server')
  const [db, schema, table, ...rest] = ref.path
  if (db?.kind === 'database' && schema === undefined) return { kind: 'database', name: db.name }
  if (db?.kind === 'database' && schema?.kind === 'schema' && table?.kind === 'table' && rest.length === 0) {
    return { kind: 'table', database: db.name, schema: schema.name, name: table.name }
  }
  return refuse('Only a table or a database is copied')
}

const TABLE_OPTIONS: readonly PropertySpec[] = [
  flag('dropTarget', 'Drop the target table first if it exists', { default: 'false' }),
  flag('ownSequences', 'A sequence of its own for each serial column', { default: 'true' }),
  flag('foreignKeys', 'Foreign keys', { default: 'true' }),
  flag('privileges', 'Privileges (GRANT)', { default: 'false' }),
]

const qualified = (t: { schema: string; name: string }) => quoteQualifiedAlways(t.schema, t.name)

interface Column {
  name: string
  generated: boolean
  identity: boolean
  /** The sequence a serial column draws from and owns, schema-qualified and quoted. */
  sequence: string | null
}

async function tableOid(s: PgSession, t: { schema: string; name: string }): Promise<string | null> {
  const rows = records(
    await run(
      s,
      `SELECT c.oid::text AS oid FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
      [t.schema, t.name],
      'ddl',
    ),
  )
  return rows[0]?.oid ?? null
}

async function columnsOf(s: PgSession, oid: string): Promise<Column[]> {
  const rows = records(
    await run(
      s,
      `SELECT a.attname AS name, a.attgenerated <> '' AS generated, a.attidentity <> '' AS identity,
              (SELECT pg_catalog.quote_ident(sn.nspname) || '.' || pg_catalog.quote_ident(sc.relname)
                 FROM pg_catalog.pg_depend d
                 JOIN pg_catalog.pg_class sc ON sc.oid = d.objid AND sc.relkind = 'S'
                 JOIN pg_catalog.pg_namespace sn ON sn.oid = sc.relnamespace
                WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
                  AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
                  AND d.refobjid = a.attrelid AND d.refobjsubid = a.attnum AND d.deptype = 'a'
                LIMIT 1) AS sequence
         FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [oid],
      'ddl',
    ),
  )
  return rows.map((r) => ({
    name: r.name as string,
    generated: r.generated === 't',
    identity: r.identity === 't',
    sequence: r.sequence ?? null,
  }))
}

const RULES: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
}

/** The foreign keys of the source, written for the copy. */
async function foreignKeys(
  s: PgSession,
  oid: string,
  target: { schema: string; name: string },
): Promise<string[]> {
  const rows = records(
    await run(
      s,
      `SELECT co.conname AS name, co.confrelid = co.conrelid AS self,
              rn.nspname AS ref_schema, rc.relname AS ref_table,
              (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname), ', ' ORDER BY k.i)
                 FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(n, i)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.n) AS cols,
              (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname), ', ' ORDER BY k.i)
                 FROM pg_catalog.unnest(co.confkey) WITH ORDINALITY k(n, i)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.confrelid AND a.attnum = k.n) AS ref_cols,
              co.confmatchtype AS match, co.confupdtype AS on_update, co.confdeltype AS on_delete,
              co.condeferrable AS deferrable, co.condeferred AS deferred, co.convalidated AS validated
         FROM pg_catalog.pg_constraint co
         JOIN pg_catalog.pg_class rc ON rc.oid = co.confrelid
         JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE co.conrelid = $1::pg_catalog.oid AND co.contype = 'f' AND co.conparentid = 0
        ORDER BY co.conname`,
      [oid],
      'ddl',
    ),
  )
  return rows.map((r) => {
    const refers =
      r.self === 't' ? qualified(target) : quoteQualifiedAlways(r.ref_schema ?? '', r.ref_table ?? '')
    const words = [
      `ALTER TABLE ${qualified(target)} ADD CONSTRAINT ${q(r.name ?? '')}`,
      `FOREIGN KEY (${r.cols}) REFERENCES ${refers} (${r.ref_cols})`,
    ]
    if (r.match === 'f') words.push('MATCH FULL')
    words.push(`ON UPDATE ${RULES[r.on_update ?? 'a']}`, `ON DELETE ${RULES[r.on_delete ?? 'a']}`)
    if (r.deferrable === 't') words.push(r.deferred === 't' ? 'DEFERRABLE INITIALLY DEFERRED' : 'DEFERRABLE')
    // a key the source holds unchecked is added unchecked: the copied records may break it too
    if (r.validated !== 't') words.push('NOT VALID')
    return words.join(' ')
  })
}

async function grants(
  s: PgSession,
  oid: string,
  target: { schema: string; name: string },
): Promise<string[]> {
  const rows = records(
    await run(
      s,
      `SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(r.rolname) END AS grantee,
              x.privilege_type AS privilege, x.is_grantable AS grantable
         FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) x
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
        WHERE c.oid = $1::pg_catalog.oid AND x.grantee <> c.relowner
        ORDER BY 1, 2`,
      [oid],
      'ddl',
    ),
  )
  return rows.map(
    (r) =>
      `GRANT ${r.privilege} ON TABLE ${qualified(target)} TO ${r.grantee}${r.grantable === 't' ? ' WITH GRANT OPTION' : ''}`,
  )
}

/** The statement that moves the records, and those that set the sequences of the target after it. */
function dataStatements(
  source: { schema: string; name: string },
  target: { schema: string; name: string },
  sourceColumns: readonly Column[],
  targetColumns: readonly { name: string; generated: boolean }[],
): string[] {
  const from = new Set(sourceColumns.filter((c) => !c.generated).map((c) => c.name))
  const names = targetColumns.filter((c) => !c.generated && from.has(c.name)).map((c) => q(c.name))
  if (names.length === 0) refuse('The two tables have no column in common')
  const list = names.join(', ')
  const out = [
    `INSERT INTO ${qualified(target)} (${list}) OVERRIDING SYSTEM VALUE SELECT ${list} FROM ${qualified(source)}`,
  ]
  const tableLit = lit(qualified(target))
  for (const c of targetColumns) {
    if (c.generated) continue
    // pg_get_serial_sequence answers for an identity column and a serial one that owns its sequence
    out.push(
      `SELECT pg_catalog.setval(seq, m, true) FROM (SELECT pg_catalog.pg_get_serial_sequence(${tableLit}, ${lit(c.name)}) AS seq, ` +
        `(SELECT pg_catalog.max(${q(c.name)}) FROM ${qualified(target)})::pg_catalog.int8 AS m) x ` +
        'WHERE seq IS NOT NULL AND m IS NOT NULL',
    )
  }
  return out
}

async function tableScript(s: PgSession, copy: ObjectCopy): Promise<string[]> {
  const source = placeOf(s, copy.source)
  const target = placeOf(s, copy.target)
  if (source.kind !== 'table' || target.kind !== 'table') return refuse('A table is copied to a table')
  for (const t of [source, target]) {
    if (t.database !== s.database) {
      refuse(
        `This connection is to the database "${s.database}"; "${t.database}" needs a connection of its own`,
      )
    }
  }
  if (source.schema === target.schema && source.name === target.name)
    refuse('A table is copied under another name')
  const o = readOptions(TABLE_OPTIONS, copy.options)
  const oid = await tableOid(s, source)
  if (oid === null) {
    throw new PgEngineError('not-found', `There is no table "${source.schema}"."${source.name}"`, {
      sqlState: '42P01',
    })
  }
  const columns = await columnsOf(s, oid)
  const out: string[] = []
  if (copy.content === 'data') {
    const there = await tableOid(s, target)
    if (there === null) {
      throw new PgEngineError('not-found', `There is no table "${target.schema}"."${target.name}"`, {
        sqlState: '42P01',
      })
    }
    return dataStatements(source, target, columns, await columnsOf(s, there))
  }
  if (o.dropTarget === true) out.push(`DROP TABLE IF EXISTS ${qualified(target)}`)
  out.push(`CREATE TABLE ${qualified(target)} (LIKE ${qualified(source)} INCLUDING ALL)`)
  const comment = (
    await run(
      s,
      'SELECT pg_catalog.obj_description($1::pg_catalog.oid, $2::pg_catalog.name) AS c',
      [oid, 'pg_class'],
      'ddl',
    )
  ).rows[0]?.[0]
  if (comment != null) out.push(`COMMENT ON TABLE ${qualified(target)} IS ${lit(comment)}`)
  if (o.ownSequences !== false) {
    for (const c of columns) {
      // the identity of a column is copied by LIKE with a sequence of its own; a serial one is not
      if (c.sequence === null || c.identity) continue
      const seq = quoteQualifiedAlways(target.schema, `${target.name}_${c.name}_seq`.slice(0, 63))
      out.push(
        `CREATE SEQUENCE ${seq}`,
        `ALTER TABLE ${qualified(target)} ALTER COLUMN ${q(c.name)} SET DEFAULT pg_catalog.nextval(${lit(seq)}::pg_catalog.regclass)`,
        `ALTER SEQUENCE ${seq} OWNED BY ${qualified(target)}.${q(c.name)}`,
      )
    }
  }
  if (o.foreignKeys !== false) out.push(...(await foreignKeys(s, oid, target)))
  if (o.privileges === true) out.push(...(await grants(s, oid, target)))
  if (copy.content === 'structure_and_data') {
    // the target has the columns of the source, generated where the source's are
    out.push(...dataStatements(source, target, columns, columns))
  }
  return out
}

function databaseScript(s: PgSession, copy: ObjectCopy): string[] {
  const source = placeOf(s, copy.source)
  const target = placeOf(s, copy.target)
  if (source.kind !== 'database' || target.kind !== 'database')
    return refuse('A database is copied to a database')
  if (copy.content !== 'structure_and_data') {
    return refuse('The server copies a whole database; a copy of its structure only goes through the dump')
  }
  if (source.name === target.name) refuse('A database is copied under another name')
  return [`CREATE DATABASE ${q(target.name)} TEMPLATE ${q(source.name)}`]
}

async function script(s: PgSession, copy: ObjectCopy): Promise<string[]> {
  if (copy.source.path.length === 1) return databaseScript(s, copy)
  return tableScript(s, copy)
}

const queries = (texts: readonly string[]): NativeQuery[] => texts.map((text) => ({ language: PG_SQL, text }))

async function emptyStatement(s: PgSession, ref: ObjectRef): Promise<string> {
  const place = placeOf(s, ref)
  if (place.kind !== 'table') return refuse('Only a table is emptied')
  if (place.database !== s.database) refuse(`This connection is to the database "${s.database}"`)
  if ((await tableOid(s, place)) === null) {
    throw new PgEngineError('not-found', `There is no table "${place.schema}"."${place.name}"`)
  }
  return `TRUNCATE TABLE ${qualified(place)}`
}

/** The ddl port with the copy members, and emptying a table. */
export function withCopies(port: DdlPort): DdlPort {
  return {
    ...port,

    async emptyScript(session: Session, ref: ObjectRef) {
      return queries([await emptyStatement(pg(session), ref)])
    },

    async empty(session: Session, ref: ObjectRef) {
      const s = pg(session)
      const text = await emptyStatement(s, ref)
      await run(s, text, [], 'ddl')
      return queries([text])
    },

    async copyOptions(session: Session, ref: ObjectRef) {
      const place = placeOf(pg(session), ref)
      return place.kind === 'table' ? TABLE_OPTIONS : []
    },

    async copyScript(session: Session, copy: ObjectCopy) {
      return queries(await script(pg(session), copy))
    },

    async copy(session: Session, copy: ObjectCopy) {
      const s = pg(session)
      const texts = await script(s, copy)
      if (copy.source.path.length > 1) {
        await runAll(s, texts, 'ddl')
        return queries(texts)
      }
      if (s.txStatus !== 'I') refuse('CREATE DATABASE cannot run inside a transaction block', '25001')
      // the application's own idle connections to the source do not count as using it
      await s.idleOut(copy.source.path[0]?.name ?? '')
      try {
        await run(s, texts[0] as string, [], 'ddl')
      } catch (e) {
        // the source has other connections: the app copies through the dump
        if (e instanceof PgEngineError && e.engineError.sqlState === '55006') {
          throw new PgEngineError('busy', e.message, { ...e.engineError, kind: 'busy' })
        }
        throw e
      }
      return queries(texts)
    },

    copyByDump(content: ObjectCopy['content']): Readonly<Record<string, Cell>> {
      return {
        content: content === 'structure' ? 'schema' : content === 'data' ? 'data' : 'all',
        owner: 'false',
        privileges: 'true',
        comments: 'true',
      }
    },
  }
}

// kept for the unit tests of the statement builders
export const copyInternals = { dataStatements, TABLE_OPTIONS }
