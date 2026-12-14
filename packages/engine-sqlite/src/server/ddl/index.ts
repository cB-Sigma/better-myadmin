/**
 * The `ddl` port of the SQLite engine: tables with their columns, table constraints, indexes,
 * views and triggers as forms, each change as statements that are shown before they run.
 *
 * SQLite changes little in place (table.ts): what it cannot, the port does by writing the table
 * again inside one transaction. An index, a view and a trigger are changed by dropping and
 * creating them, which is the only way SQLite has.
 *
 * Nothing here runs on a connection that is open read-only: the forms are not offered there (the
 * capabilities are off, capabilities.ts), and the port refuses by itself.
 */
import type { Cell, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  DdlChange,
  DdlPort,
  ObjectProperties,
  ObjectSummary,
  RelationChange,
  Session,
} from '@bettermyadmin/engine-api/server'
import {
  REFERENCE_ACTIONS,
  type ReferenceAction,
  constraintEntries,
  indexCondition,
  indexTerms,
  lexSqlite,
  parseTriggerHead,
  quoteSqliteName,
  significant,
  splitStatements,
  unquoteSqliteName,
  withCreatedSchema,
  withOnTable,
  writeReference,
} from '@bettermyadmin/sqlite-sql'
import { SqliteEngineError } from '../errors.ts'
import { type SqliteSession, sq } from '../session.ts'
import { copyMembers } from './copy.ts'
import { KINDS, kindSpec } from './kinds.ts'
import { definitionOfCell, partsOfText, splitTerms, sqliteShapeOf, textOfParts } from './parts.ts'
import { type Place, placeOf, sqliteQueries, writable } from './place.ts'
import { runScript } from './run.ts'
import {
  type TableState,
  type Values,
  alterTableScript,
  columnWithout,
  createTableScript,
  flagCell,
  need,
  piece,
  rebuildWithPieces,
  refuseChange,
  sqliteReadTable,
  sqliteTableValues,
  textValue,
  unit,
  yes,
} from './table.ts'

const q = quoteSqliteName
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
/** One statement, whatever a form's fields held. */
const single = (sql: string): string =>
  splitStatements(sql).length === 1 ? sql : refuseChange('The fields of the form do not make one statement')

const stored = async (
  s: SqliteSession,
  schema: string,
  type: 'index' | 'trigger' | 'view' | 'table',
  name: string,
): Promise<{ name: string; table: string; sql: string }> => {
  const [row] = await s.rows(
    `SELECT name, tbl_name, sql FROM ${q(schema)}.sqlite_schema WHERE type = ?1 AND lower(name) = lower(?2)`,
    [type, name],
    'ddl',
  )
  if (row === undefined) return refuseChange(`There is no ${type} "${name}"`, 'not-found')
  if (typeof row[2] !== 'string')
    return refuseChange(
      `SQLite made the ${type} "${name}" itself, for a constraint: it has no definition of its own`,
    )
  return { name: String(row[0]), table: String(row[1]), sql: row[2] }
}

// ── Reading: an object as the values of its form ────────────────────────────────────────────────

function indexValues(o: { name: string; sql: string }): Record<string, Cell> {
  return {
    name: o.name,
    unique: flagCell(significant(lexSqlite(o.sql))[1]?.word === 'unique'),
    columns: (indexTerms(o.sql) ?? []).join(', '),
    where: indexCondition(o.sql),
  }
}

function viewValues(o: { name: string; sql: string }): Record<string, Cell> {
  const sig = significant(lexSqlite(o.sql))
  const as = sig.find((x) => x.depth === 0 && x.word === 'as')
  const open = sig.find((x) => x.depth === 0 && x.token.text === '(')
  let columns: string | null = null
  if (as !== undefined && open !== undefined && open.token.start < as.token.start) {
    const close = sig.find((x) => x.depth === 0 && x.token.text === ')' && x.token.start > open.token.start)
    if (close !== undefined) columns = o.sql.slice(open.token.end, close.token.start).trim()
  }
  return {
    name: o.name,
    columns,
    definition: as === undefined ? o.sql : o.sql.slice(as.token.end).trim(),
  }
}

function triggerValues(o: { name: string; sql: string }): Record<string, Cell> {
  const head = parseTriggerHead(o.sql)
  const sig = significant(lexSqlite(o.sql))
  const begin = sig.findIndex((x) => x.depth === 0 && x.word === 'begin')
  const end = sig.findLast((x) => x.word === 'end')
  const when = sig.find((x, i) => x.depth === 0 && x.word === 'when' && (begin === -1 || i < begin))
  const beginToken = sig[begin]?.token
  return {
    name: o.name,
    timing: (head?.timing ?? 'before').toUpperCase(),
    event: (head?.event ?? 'insert').toUpperCase(),
    of: head?.columns == null ? null : head.columns.map(q).join(', '),
    when:
      when === undefined || beginToken === undefined
        ? null
        : o.sql.slice(when.token.end, beginToken.start).trim(),
    definition:
      beginToken === undefined || end === undefined
        ? o.sql
        : o.sql.slice(beginToken.end, end.token.start).trim(),
  }
}

async function read(s: SqliteSession, at: Place): Promise<ObjectProperties> {
  if (at.on === null) return refuseChange('Not an object', 'not-found')
  if (at.part === null) {
    if (at.on.kind === 'view')
      return { kind: 'view', values: viewValues(await stored(s, at.schema, 'view', at.on.name)) }
    return { kind: 'table', values: sqliteTableValues(await sqliteReadTable(s, at.schema, at.on.name)) }
  }
  if (at.part.kind === 'constraint') {
    const t = await sqliteReadTable(s, at.schema, at.on.name)
    const entry = constraintEntries(t.def).find((e) => same(e.name, at.part?.name ?? ''))
    if (entry === undefined) return refuseChange(`There is no constraint "${at.part.name}"`, 'not-found')
    return { kind: 'constraint', values: { name: entry.name, definition: entry.definition } }
  }
  const o = await stored(s, at.schema, at.part.kind, at.part.name)
  if (!same(o.table, at.on.name))
    return refuseChange(`There is no ${at.part.kind} "${at.part.name}"`, 'not-found')
  return { kind: at.part.kind, values: at.part.kind === 'index' ? indexValues(o) : triggerValues(o) }
}

// ── Writing: the statements of a change ─────────────────────────────────────────────────────────

function createIndex(schema: string, table: string, v: Values): string {
  const columns =
    definitionOfCell('index-key', v.columns) ?? refuseChange('An index needs at least one column')
  const where = textValue(v, 'where')
  return single(
    `CREATE ${yes(v, 'unique') ? 'UNIQUE ' : ''}INDEX ${q(schema)}.${q(need(v, 'name', 'The name'))} ON ${q(table)} (${piece(columns, 'The key', true)})${
      where === null ? '' : ` WHERE ${piece(where, 'The condition', true)}`
    }`,
  )
}

function createView(schema: string, v: Values): string {
  const columns = textValue(v, 'columns')
  const query = need(v, 'definition', 'The query').replace(/;\s*$/, '')
  return single(
    `CREATE VIEW ${q(schema)}.${q(need(v, 'name', 'The name'))}${
      columns === null
        ? ''
        : ` (${splitTerms(piece(columns, 'The column names', true))
            .map((c) => q(unquoteSqliteName(c)))
            .join(', ')})`
    } AS\n${query}`,
  )
}

const TIMINGS = ['BEFORE', 'AFTER', 'INSTEAD OF']
const EVENTS = ['INSERT', 'UPDATE', 'DELETE']

function createTrigger(schema: string, table: string, v: Values): string {
  const timing = (textValue(v, 'timing') ?? 'AFTER').toUpperCase()
  const event = (textValue(v, 'event') ?? 'INSERT').toUpperCase()
  if (!TIMINGS.includes(timing)) refuseChange(`"${timing}" is no time of a trigger`)
  if (!EVENTS.includes(event)) refuseChange(`"${event}" is no event of a trigger`)
  const of = textValue(v, 'of')
  const when = textValue(v, 'when')
  const body = need(v, 'definition', 'The statements').replace(/;\s*$/, '')
  return single(
    [
      `CREATE TRIGGER ${q(schema)}.${q(need(v, 'name', 'The name'))} ${timing} ${event}${
        of === null || event !== 'UPDATE'
          ? ''
          : ` OF ${splitTerms(piece(of, 'The columns', true))
              .map((c) => q(unquoteSqliteName(c)))
              .join(', ')}`
      } ON ${q(table)}`,
      ...(when === null ? [] : [`WHEN ${piece(when, 'The condition', true)}`]),
      'BEGIN',
      `${body};`,
      'END',
    ].join('\n'),
  )
}

async function constraintScript(
  s: SqliteSession,
  t: TableState,
  was: string | null,
  v: Values | null,
): Promise<string[]> {
  const entries = constraintEntries(t.def)
  const entry = was === null ? null : (entries.find((e) => same(e.name, was)) ?? null)
  if (was !== null && entry === null) refuseChange(`There is no constraint "${was}"`, 'not-found')
  const columns = t.def.columns.map((c, i) =>
    entry !== null && 'column' in entry.at && entry.at.column === i
      ? columnWithout(c, entry.at.clause)
      : c.text,
  )
  const constraints: (string | null)[] = t.def.constraints.map((c) => c.text)
  let made: string | null = null
  if (v !== null) {
    const definition =
      definitionOfCell('constraint', v.definition) ?? refuseChange('The definition is required')
    const name = textValue(v, 'name')
    // a constraint SQLite has no name for keeps none, unless the form gives it one
    const named = name !== null && (entry === null || entry.given || !same(name, entry.name))
    if (named && entries.some((e) => e !== entry && e.given && same(e.name, name as string)))
      refuseChange(`There is a constraint "${name}" already`, 'conflict')
    made = `${named ? `CONSTRAINT ${q(name as string)} ` : ''}${piece(definition.trim().replace(/;$/, ''), 'The definition')}`
  }
  if (entry !== null && 'constraint' in entry.at) constraints[entry.at.constraint] = made
  else if (made !== null) constraints.push(made)
  return rebuildWithPieces(
    s,
    t,
    columns,
    constraints.filter((c): c is string => c !== null),
  )
}

async function scriptOf(
  s: SqliteSession,
  change: DdlChange,
): Promise<{ schema: string; statements: string[] }> {
  const creating = change.before === null
  const leaf = change.ref.path[change.ref.path.length - 1]
  const kind = change.after?.kind ?? change.before?.kind ?? leaf?.kind ?? ''
  if (kindSpec(kind) === undefined) refuseChange(`The SQLite engine has no form for a ${kind}`)
  if (change.before === null && change.after === null) refuseChange('A change creates, alters or drops')
  // a new object is addressed by where it will be: the name comes from the form
  const at = await placeOf(
    s,
    creating ? { server: change.ref.server, path: change.ref.path.slice(0, -1) } : change.ref,
    !creating,
  )
  const sch = q(at.schema)
  const v = change.after?.values ?? null
  const on = at.on
  const done = (statements: string[]) => ({ schema: at.schema, statements })

  if (kind === 'table') {
    if (creating) return done(createTableScript(at.schema, v as Values))
    if (on?.kind !== 'table' || at.part !== null) return refuseChange('Not a table', 'not-found')
    const t = await sqliteReadTable(s, at.schema, on.name)
    if (v === null) return done([`DROP TABLE ${t.qualified}`])
    return done(await alterTableScript(s, t, v))
  }
  if (kind === 'view') {
    if (creating) return done([createView(at.schema, v as Values)])
    if (on?.kind !== 'view' || at.part !== null) return refuseChange('Not a view', 'not-found')
    const o = await stored(s, at.schema, 'view', on.name)
    const drop = `DROP VIEW ${sch}.${q(o.name)}`
    if (v === null) return done([drop])
    // the triggers of a view go with it: they are made again on the new one
    const triggers = await s.rows(
      `SELECT name, sql FROM ${sch}.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) = lower(?1) ORDER BY rowid`,
      [o.name],
      'ddl',
    )
    const name = need(v, 'name', 'The name')
    return done(
      unit([
        drop,
        createView(at.schema, v),
        ...triggers.map((r) => {
          const named = withCreatedSchema(String(r[1]), sch)
          const again = named === null ? null : withOnTable(named, q(name))
          return again ?? refuseChange(`The definition of the trigger "${String(r[0])}" cannot be read`)
        }),
      ]),
    )
  }
  if (on === null) return refuseChange(`A ${kind} belongs to a table`, 'not-found')
  if (kind === 'constraint') {
    if (on.kind !== 'table') return refuseChange('A constraint belongs to a table')
    const t = await sqliteReadTable(s, at.schema, on.name)
    return done(await constraintScript(s, t, creating ? null : (at.part?.name ?? ''), v))
  }
  // an index or a trigger: dropped, and created as the form says
  const type = kind as 'index' | 'trigger'
  const create = (values: Values) =>
    type === 'index' ? createIndex(at.schema, on.name, values) : createTrigger(at.schema, on.name, values)
  if (creating) return done([create(v as Values)])
  if (at.part?.kind !== type) return refuseChange(`Not a ${type}`, 'not-found')
  const o = await stored(s, at.schema, type, at.part.name)
  if (!same(o.table, on.name)) return refuseChange(`There is no ${type} "${at.part.name}"`, 'not-found')
  const drop = `DROP ${type.toUpperCase()} ${sch}.${q(o.name)}`
  return done(v === null ? [drop] : unit([drop, create(v)]))
}

// ── References as a diagram changes them ────────────────────────────────────────────────────────

function ruleOf(word: string | undefined): ReferenceAction {
  if (word === undefined) return 'NO ACTION'
  const w = word.trim().toUpperCase() as ReferenceAction
  return REFERENCE_ACTIONS.includes(w) ? w : refuseChange(`"${word}" is not a referential action`)
}

async function relationChange(port: DdlPort, session: Session, r: RelationChange): Promise<DdlChange> {
  const s = sq(session)
  const source = await placeOf(s, r.source)
  if (source.on?.kind !== 'table' || source.part !== null)
    return refuseChange('A reference starts at a table')
  const path = [...r.source.path.slice(0, 2), { kind: 'table', name: source.on.name }]
  if (r.action === 'drop') {
    const ref: ObjectRef = { server: r.source.server, path: [...path, { kind: 'constraint', name: r.name }] }
    return { ref, before: await port.properties(session, ref), after: null }
  }
  const target = await placeOf(s, r.target)
  if (target.on?.kind !== 'table' || target.part !== null)
    return refuseChange('A reference points at a table')
  if (!same(target.schema, source.schema))
    refuseChange('A foreign key of SQLite references a table of the same schema')
  if (r.fields.length === 0 || r.fields.length !== r.targetFields.length)
    refuseChange('A foreign key names as many columns as it references')
  const name = r.name ?? `${source.on.name}_${r.fields.join('_')}_fkey`
  const definition = `FOREIGN KEY (${r.fields.map(q).join(', ')}) ${writeReference({
    table: target.on.name,
    columns: [...r.targetFields],
    onUpdate: ruleOf(r.onUpdate),
    onDelete: ruleOf(r.onDelete),
    deferrable: '',
    match: null,
  })}`
  return {
    ref: { server: r.source.server, path: [...path, { kind: 'constraint', name }] },
    before: null,
    after: { kind: 'constraint', values: { name, definition } },
  }
}

/** DELETE without a condition: SQLite has no TRUNCATE, and empties a table at once when no trigger has to see the rows. */
async function emptyStatement(s: SqliteSession, container: ObjectRef): Promise<string> {
  const at = await placeOf(s, container)
  if (at.on?.kind !== 'table' || at.part !== null) return refuseChange('Only a table is emptied')
  return `DELETE FROM ${await readTableName(s, at.schema, at.on.name)}`
}

async function readTableName(s: SqliteSession, schema: string, name: string): Promise<string> {
  const [row] = await s.rows(
    "SELECT schema, name FROM pragma_table_list(?1) WHERE lower(schema) = lower(?2) AND type IN ('table', 'virtual')",
    [name, schema],
    'ddl',
  )
  if (row === undefined) return refuseChange(`There is no table "${name}"`, 'not-found')
  return `${q(String(row[0]))}.${q(String(row[1]))}`
}

// ── The port ────────────────────────────────────────────────────────────────────────────────────

export function createSqliteDdlPort(): DdlPort {
  const port: DdlPort = {
    kinds: () => [...KINDS],

    async list(session, parent, kind): Promise<ObjectSummary[]> {
      const s = sq(session)
      if (kindSpec(kind) === undefined) return refuseChange(`The SQLite engine lists no ${kind}`)
      const at = await placeOf(s, parent, false)
      const sch = q(at.schema)
      const out = (name: string, summary: Record<string, Cell>): ObjectSummary => ({
        ref: { server: parent.server, path: [...parent.path, { kind, name }] },
        kind,
        label: name,
        summary,
        features: [],
      })
      if (kind === 'table' || kind === 'view') {
        if (at.on !== null) return []
        const rows = await s.rows(
          `SELECT name FROM pragma_table_list WHERE lower(schema) = lower(?1) AND type = ?2
            AND (?3 = 1 OR name NOT LIKE 'sqlite~_%' ESCAPE '~') ORDER BY name COLLATE NOCASE, name`,
          [at.schema, kind, s.showSystemObjects ? 1n : 0n],
          'ddl',
        )
        return rows.map((r) => out(String(r[0]), { name: String(r[0]) }))
      }
      if (at.on === null) return []
      if (kind === 'constraint') {
        if (at.on.kind !== 'table') return []
        const t = await sqliteReadTable(s, at.schema, at.on.name).catch((e) => {
          // a table the forms cannot read has no constraints to list
          if (e instanceof SqliteEngineError && e.kind === 'other') return null
          throw e
        })
        return t === null
          ? []
          : constraintEntries(t.def).map((e) => out(e.name, { name: e.name, definition: e.definition }))
      }
      const rows = await s.rows(
        `SELECT name, sql FROM ${sch}.sqlite_schema
          WHERE type = ?1 AND lower(tbl_name) = lower(?2) AND sql IS NOT NULL ORDER BY name COLLATE NOCASE, name`,
        [kind, at.on.name],
        'ddl',
      )
      return rows.map((r) => {
        const o = { name: String(r[0]), sql: String(r[1]) }
        return out(o.name, kind === 'index' ? indexValues(o) : triggerValues(o))
      })
    },

    async properties(session, ref) {
      const s = sq(session)
      return read(s, await placeOf(s, ref))
    },

    async takeApart(_session, kind, property, value) {
      const shape = sqliteShapeOf(kind, property)
      return shape === undefined
        ? refuseChange(`The ${property} of a ${kind} has no parts`)
        : partsOfText(shape, value)
    },

    async putTogether(_session, kind, property, parts) {
      const shape = sqliteShapeOf(kind, property)
      return shape === undefined
        ? refuseChange(`The ${property} of a ${kind} has no parts`)
        : textOfParts(shape, parts)
    },

    async definition(session, ref) {
      const s = sq(session)
      const at = await placeOf(s, ref)
      const on = at.on as NonNullable<Place['on']>
      const rows = await s.rows(
        `SELECT sql FROM ${q(at.schema)}.sqlite_schema
          WHERE sql IS NOT NULL AND CASE WHEN ?2 IS NULL OR ?2 = 'constraint'
                  THEN lower(tbl_name) = lower(?1) ELSE type = ?2 AND lower(name) = lower(?3) END
          ORDER BY CASE WHEN lower(name) = lower(?1) THEN 0 ELSE 1 END, rowid`,
        [on.name, at.part?.kind ?? null, at.part?.name ?? null],
        'ddl',
      )
      if (rows.length === 0) return refuseChange(`There is no ${on.kind} "${on.name}"`, 'not-found')
      return sqliteQueries(rows.map((r) => String(r[0])))
    },

    async script(session, change) {
      return sqliteQueries((await scriptOf(writable(session), change)).statements)
    },

    async apply(session, change) {
      const s = writable(session)
      const { schema, statements } = await scriptOf(s, change)
      await runScript(s, statements, schema)
      return sqliteQueries(statements)
    },

    relationChange: (session, relation) => relationChange(port, session, relation),
    relationRules: () => REFERENCE_ACTIONS,

    ...copyMembers(),

    async emptyScript(session, container) {
      return sqliteQueries([await emptyStatement(writable(session), container)])
    },

    async empty(session, container) {
      const s = writable(session)
      const sql = await emptyStatement(s, container)
      await s.query(sql, [], 'ddl')
      return sqliteQueries([sql])
    },
  }
  return port
}
