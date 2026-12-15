/**
 * The `definitions` port of the SQL Server engine (capability `structure.definitions`): the
 * statements that recreate a table, a view, a routine, a trigger, a synonym, a sequence, an alias type, a
 * schema or a database, as T-SQL batches separated by `GO`.
 *
 * Views, routines and triggers are stored as the text they were created with (sys.sql_modules),
 * which is given back unchanged with the SET options it was created under. Tables are written from
 * the catalogue: columns, defaults, computed columns, identity, keys, checks, references and the
 * other indexes. Partitioning, compression, temporal and memory-optimized tables, column sets and
 * extended properties are not written yet; a table that has one says so in the warnings.
 */
import type { Cell, ObjectRef } from '@bettermyadmin/engine-api'
import type { Definition, DefinitionsPort, Session } from '@bettermyadmin/engine-api/server'
import { quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { declaredType, parts } from './catalog.ts'
import { MssqlEngineError } from './errors.ts'
import { ms } from './session.ts'

const text = (c: Cell | undefined): string => (typeof c === 'string' ? c : '')
const orNull = (c: Cell | undefined): string | null => (typeof c === 'string' ? c : null)
const flag = (c: Cell | undefined): boolean => c === '1'

/** The type codes of sys.objects that hold their text in sys.sql_modules, by kind. */
const MODULE_CODES: Readonly<Record<string, readonly string[]>> = {
  view: ['V'],
  procedure: ['P'],
  function: ['FN', 'IF', 'TF'],
  trigger: ['TR'],
}

const script = (batches: readonly string[], warnings: string[] = []): Definition => ({
  query: {
    language: MSSQL_TSQL,
    text: `${batches.map((b) => `${b.replace(/\s+$/, '')}\nGO`).join('\n\n')}\n`,
  },
  warnings,
})

/** The engine writes no statements for this kind of object: the route answers "not available". */
const unwritable = (message: string) => new MssqlEngineError('other', message, { sqlState: '0A000' })

export const qualified = (schema: string, name: string): string => `${quoteName(schema)}.${quoteName(name)}`

export function createMssqlDefinitionsPort(): DefinitionsPort {
  return {
    options: () => [],
    definition: (s, ref) => definitionOf(s, ref),
  }
}

async function definitionOf(s: Session, ref: ObjectRef): Promise<Definition> {
  // a trigger of a database sits beside its schemas
  const [d, t, ...rest] = ref.path
  if (d?.kind === 'database' && t?.kind === 'trigger' && rest.length === 0)
    return databaseTriggerDefinition(s, d.name, t.name)
  const p = parts(ref)
  if (p.schema === null) return databaseDefinition(s, p.db)
  if (p.kind === null || p.name === null) return schemaDefinition(s, p.db, p.schema)
  switch (p.kind) {
    case 'table':
      return tableDefinition(s, p.db, p.schema, p.name)
    case 'synonym':
      return synonymDefinition(s, p.db, p.schema, p.name)
    case 'type':
      return typeDefinition(s, p.db, p.schema, p.name)
    case 'sequence':
      return sequenceDefinition(s, p.db, p.schema, p.name)
    default: {
      const codes = MODULE_CODES[p.kind]
      if (codes === undefined) throw unwritable(`No definition can be written for a ${p.kind}`)
      return moduleDefinition(s, p.db, p.schema, p.name, codes)
    }
  }
}

async function databaseDefinition(s: Session, db: string): Promise<Definition> {
  const r = await ms(s).row(
    'SELECT collation_name FROM sys.databases WHERE name = @p0',
    [db],
    'database definition',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no database "${db}"`)
  const collation = orNull(r[0])
  return script([`CREATE DATABASE ${quoteName(db)}${collation === null ? '' : ` COLLATE ${collation}`};`])
}

async function schemaDefinition(s: Session, db: string, schema: string): Promise<Definition> {
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT pr.name FROM ${d}.sys.schemas sc
       LEFT JOIN ${d}.sys.database_principals pr ON pr.principal_id = sc.principal_id
      WHERE sc.name = @p0`,
    [schema],
    'schema definition',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no schema "${schema}"`)
  const owner = orNull(r[0])
  return script([
    `CREATE SCHEMA ${quoteName(schema)}${owner === null ? '' : ` AUTHORIZATION ${quoteName(owner)}`};`,
  ])
}

/** The id of an object of the given type codes in a schema, or not-found. */
async function objectId(
  s: Session,
  db: string,
  schema: string,
  name: string,
  codes: readonly string[],
  what: string,
): Promise<string> {
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT CONVERT(nvarchar(20), o.object_id) FROM ${d}.sys.objects o
       JOIN ${d}.sys.schemas sc ON sc.schema_id = o.schema_id
      WHERE sc.name = @p0 AND o.name = @p1 AND o.type IN (${codes.map((c) => `'${c}'`).join(', ')})`,
    [schema, name],
    'object id',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no ${what} "${schema}.${name}"`)
  return text(r[0])
}

async function moduleDefinition(
  s: Session,
  db: string,
  schema: string,
  name: string,
  codes: readonly string[],
): Promise<Definition> {
  return moduleText(s, db, await objectId(s, db, schema, name, codes, 'object'), `${schema}.${name}`)
}

/** The text of a view, routine or trigger, under the SET options it was created with. */
export async function moduleText(s: Session, db: string, id: string, label: string): Promise<Definition> {
  const r = await ms(s).row(
    `SELECT m.definition, CONVERT(nvarchar(1), m.uses_ansi_nulls), CONVERT(nvarchar(1), m.uses_quoted_identifier)
       FROM ${quoteName(db)}.sys.sql_modules m WHERE m.object_id = @p0`,
    [id],
    'module definition',
  )
  const source = orNull(r?.[0])
  if (r === undefined || source === null)
    return {
      query: { language: MSSQL_TSQL, text: '' },
      // i18n-new: API warning of a definition the server does not show (WITH ENCRYPTION)
      warnings: [`The definition of ${label} is encrypted: the server does not show it.`],
    }
  return script([
    `SET ANSI_NULLS ${flag(r[1]) ? 'ON' : 'OFF'};`,
    `SET QUOTED_IDENTIFIER ${flag(r[2]) ? 'ON' : 'OFF'};`,
    source,
  ])
}

async function databaseTriggerDefinition(s: Session, db: string, name: string): Promise<Definition> {
  const r = await ms(s).row(
    `SELECT CONVERT(nvarchar(20), object_id) FROM ${quoteName(db)}.sys.triggers WHERE parent_class = 0 AND name = @p0`,
    [name],
    'object id',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no trigger "${name}"`)
  return moduleText(s, db, text(r[0]), name)
}

async function synonymDefinition(s: Session, db: string, schema: string, name: string): Promise<Definition> {
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT sy.base_object_name FROM ${d}.sys.synonyms sy
       JOIN ${d}.sys.schemas sc ON sc.schema_id = sy.schema_id
      WHERE sc.name = @p0 AND sy.name = @p1`,
    [schema, name],
    'synonym definition',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no synonym "${schema}.${name}"`)
  return script([`CREATE SYNONYM ${qualified(schema, name)} FOR ${text(r[0])};`])
}

async function sequenceDefinition(s: Session, db: string, schema: string, name: string): Promise<Definition> {
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT ty.name, CONVERT(nvarchar(10), sq.precision), CONVERT(nvarchar(40), sq.start_value),
            CONVERT(nvarchar(40), sq.increment), CONVERT(nvarchar(40), sq.minimum_value),
            CONVERT(nvarchar(40), sq.maximum_value), CONVERT(nvarchar(1), sq.is_cycling),
            CONVERT(nvarchar(1), sq.is_cached), CONVERT(nvarchar(20), sq.cache_size)
       FROM ${d}.sys.sequences sq
       JOIN ${d}.sys.schemas sc ON sc.schema_id = sq.schema_id
       JOIN ${d}.sys.types ty ON ty.user_type_id = sq.system_type_id
      WHERE sc.name = @p0 AND sq.name = @p1`,
    [schema, name],
    'sequence definition',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no sequence "${schema}.${name}"`)
  const type = text(r[0])
  const cache = r[7] !== '1' ? 'NO CACHE' : r[8] === null ? 'CACHE' : `CACHE ${text(r[8])}`
  return script([
    `CREATE SEQUENCE ${qualified(schema, name)} AS ${type === 'decimal' || type === 'numeric' ? `${type}(${text(r[1])},0)` : type}
    START WITH ${text(r[2])}
    INCREMENT BY ${text(r[3])}
    MINVALUE ${text(r[4])}
    MAXVALUE ${text(r[5])}
    ${r[6] === '1' ? 'CYCLE' : 'NO CYCLE'}
    ${cache};`,
  ])
}

async function typeDefinition(s: Session, db: string, schema: string, name: string): Promise<Definition> {
  const d = quoteName(db)
  const r = await ms(s).row(
    `SELECT bt.name, CONVERT(nvarchar(10), t.max_length), CONVERT(nvarchar(10), t.precision),
            CONVERT(nvarchar(10), t.scale), CONVERT(nvarchar(1), t.is_nullable), CONVERT(nvarchar(1), t.is_table_type)
       FROM ${d}.sys.types t
       JOIN ${d}.sys.schemas sc ON sc.schema_id = t.schema_id
       LEFT JOIN ${d}.sys.types bt ON bt.user_type_id = t.system_type_id
      WHERE t.is_user_defined = 1 AND sc.name = @p0 AND t.name = @p1`,
    [schema, name],
    'type definition',
  )
  if (r === undefined) throw new MssqlEngineError('not-found', `There is no type "${schema}.${name}"`)
  if (flag(r[5]) || orNull(r[0]) === null)
    throw unwritable(`No definition can be written for the type ${schema}.${name} yet`)
  const base = declaredType(text(r[0]), Number(r[1]), Number(r[2]), Number(r[3]))
  return script([`CREATE TYPE ${qualified(schema, name)} FROM ${base} ${flag(r[4]) ? 'NULL' : 'NOT NULL'};`])
}

// ── Tables ──────────────────────────────────────────────────────────────────────────────────────

interface ColumnRow {
  id: string
  name: string
  type: string
  nullable: boolean
  identity: { seed: string; increment: string } | null
  computed: { expression: string; persisted: boolean } | null
  default: { name: string; expression: string } | null
  collation: string | null
}

async function tableDefinition(s: Session, db: string, schema: string, name: string): Promise<Definition> {
  const id = await objectId(s, db, schema, name, ['U'], 'table')
  const t = await tableParts(s, db, id, schema, name)
  const batches: string[] = [t.create]
  for (const fk of t.foreignKeys) {
    batches.push(`ALTER TABLE ${t.name} ADD ${fk.clause};`)
    if (fk.disabled) batches.push(`ALTER TABLE ${t.name} NOCHECK CONSTRAINT ${quoteName(fk.name)};`)
  }
  batches.push(...t.checksOff, ...t.indexes)
  return script(batches, t.warnings)
}

/** A reference of a table to another, as the clause of ALTER TABLE … ADD. */
export interface ForeignKeyPart {
  name: string
  /** `CONSTRAINT [name] FOREIGN KEY (…) REFERENCES [s].[t] (…) [ON DELETE …] [ON UPDATE …]` */
  clause: string
  /** The schema and name of the referenced table. */
  target: { schema: string; name: string }
  disabled: boolean
  /** The server has checked every row against it (is_not_trusted = 0). */
  trusted: boolean
}

/** The statements of a table (or of a table type), apart, for the definition and the dump to order. */
export interface TableParts {
  /** `[schema].[name]` */
  name: string
  /** CREATE TABLE (or CREATE TYPE … AS TABLE) with the columns, keys, unique and check constraints. */
  create: string
  /** ALTER TABLE … NOCHECK of the disabled check constraints. */
  checksOff: string[]
  foreignKeys: ForeignKeyPart[]
  /** CREATE INDEX of the indexes that are not key or unique constraints. */
  indexes: string[]
  warnings: string[]
}

/**
 * The parts of the table `id` of `db`, written as `schema.name`. `type`: the columns of a table
 * type (sys.table_types.type_table_object_id), written as CREATE TYPE … AS TABLE, whose
 * constraints have no names and whose other indexes are left out.
 */
export async function tableParts(
  s: Session,
  db: string,
  id: string,
  schema: string,
  name: string,
  type = false,
): Promise<TableParts> {
  const d = quoteName(db)
  const session = ms(s)
  const warnings: string[] = []

  // OBJECTPROPERTY answers in the current database, so it runs there; properties older servers
  // do not know (memory-optimized from 2014, temporal from 2016) answer NULL
  const facts = await session.row(
    `EXEC ${d}.sys.sp_executesql N'SELECT CONVERT(nvarchar(10), OBJECTPROPERTY(@id, ''TableIsMemoryOptimized'')),
        CONVERT(nvarchar(10), OBJECTPROPERTY(@id, ''TableTemporalType'')),
        CONVERT(nvarchar(1), CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i
          JOIN sys.partition_schemes ps ON ps.data_space_id = i.data_space_id
          WHERE i.object_id = @id) THEN 1 ELSE 0 END),
        CONVERT(nvarchar(128), DATABASEPROPERTYEX(DB_NAME(), ''Collation''))', N'@id int', @id = @p0`,
    [id],
    'table facts',
  )
  // i18n-new: API warnings of a table definition that leaves something out
  if (flag(facts?.[0]))
    warnings.push('The table is memory-optimized; the definition is written as a disk-based table.')
  if (text(facts?.[1]) !== '' && text(facts?.[1]) !== '0')
    warnings.push('The table is system-versioned (temporal); its history table and period are not written.')
  if (flag(facts?.[2]))
    warnings.push('The table is partitioned; the definition is written without its partition scheme.')
  const databaseCollation = orNull(facts?.[3])

  const columnRows = await session.rows(
    `SELECT CONVERT(nvarchar(10), c.column_id), c.name, t.name, CONVERT(nvarchar(1), t.is_user_defined), ts.name,
            CONVERT(nvarchar(10), c.max_length), CONVERT(nvarchar(10), c.precision), CONVERT(nvarchar(10), c.scale),
            CONVERT(nvarchar(1), c.is_nullable), CONVERT(nvarchar(1), c.is_identity),
            CONVERT(nvarchar(40), ic.seed_value), CONVERT(nvarchar(40), ic.increment_value),
            cc.definition, CONVERT(nvarchar(1), cc.is_persisted), dc.name, dc.definition, c.collation_name,
            CONVERT(nvarchar(1), c.is_computed), CONVERT(nvarchar(1), CASE WHEN c.default_object_id <> 0 THEN 1 ELSE 0 END)
       FROM ${d}.sys.columns c
       JOIN ${d}.sys.types t ON t.user_type_id = c.user_type_id
       JOIN ${d}.sys.schemas ts ON ts.schema_id = t.schema_id
       LEFT JOIN ${d}.sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
       LEFT JOIN ${d}.sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN ${d}.sys.default_constraints dc ON dc.object_id = c.default_object_id
      WHERE c.object_id = @p0
      ORDER BY c.column_id`,
    [id],
    'table columns',
  )
  // a login without VIEW DEFINITION on the table reads NULL where an expression is
  let hidden = false
  const columns: ColumnRow[] = columnRows.map((x) => {
    if ((flag(x[17]) && orNull(x[12]) === null) || (flag(x[18]) && orNull(x[15]) === null)) hidden = true
    const system = text(x[2])
    const type = flag(x[3])
      ? qualified(text(x[4]), system)
      : system === 'timestamp'
        ? 'rowversion'
        : declaredType(system, Number(x[5]), Number(x[6]), Number(x[7]))
    const computed = orNull(x[12])
    const def = orNull(x[15])
    return {
      id: text(x[0]),
      name: text(x[1]),
      type,
      nullable: flag(x[8]),
      identity: flag(x[9]) ? { seed: text(x[10]) || '1', increment: text(x[11]) || '1' } : null,
      computed: computed === null ? null : { expression: computed, persisted: flag(x[13]) },
      default: def === null ? null : { name: text(x[14]), expression: def },
      collation: orNull(x[16]),
    }
  })
  const byId = new Map(columns.map((c) => [c.id, c.name]))

  const lines = columns.map((c) => {
    if (c.computed !== null)
      return `${quoteName(c.name)} AS ${c.computed.expression}${c.computed.persisted ? ' PERSISTED' : ''}${
        c.computed.persisted && !c.nullable ? ' NOT NULL' : ''
      }`
    let line = `${quoteName(c.name)} ${c.type}`
    if (c.collation !== null && c.collation !== databaseCollation) line += ` COLLATE ${c.collation}`
    if (c.identity !== null) line += ` IDENTITY(${c.identity.seed},${c.identity.increment})`
    line += c.nullable ? ' NULL' : ' NOT NULL'
    if (c.default !== null)
      line += `${type ? '' : ` CONSTRAINT ${quoteName(c.default.name)}`} DEFAULT ${c.default.expression}`
    return line
  })

  // the indexes, the key and unique constraints among them
  const indexRows = await session.rows(
    `SELECT CONVERT(nvarchar(10), i.index_id), i.name, i.type_desc, CONVERT(nvarchar(1), i.is_unique),
            CONVERT(nvarchar(1), i.is_primary_key), CONVERT(nvarchar(1), i.is_unique_constraint), i.filter_definition,
            CONVERT(nvarchar(10), ic.column_id), CONVERT(nvarchar(1), ic.is_descending_key),
            CONVERT(nvarchar(1), ic.is_included_column), CONVERT(nvarchar(10), ic.key_ordinal)
       FROM ${d}.sys.indexes i
       JOIN ${d}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      WHERE i.object_id = @p0 AND i.type IN (1, 2) AND i.is_hypothetical = 0
      ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
    [id],
    'table indexes',
  )
  const indexes_ = new Map<
    string,
    {
      name: string
      clustered: boolean
      unique: boolean
      primary: boolean
      constraint: boolean
      filter: string | null
      keys: string[]
      included: string[]
    }
  >()
  for (const x of indexRows) {
    const key = text(x[0])
    let index = indexes_.get(key)
    if (index === undefined) {
      index = {
        name: text(x[1]),
        clustered: text(x[2]) === 'CLUSTERED',
        unique: flag(x[3]),
        primary: flag(x[4]),
        constraint: flag(x[5]),
        filter: orNull(x[6]),
        keys: [],
        included: [],
      }
      indexes_.set(key, index)
    }
    const column = quoteName(byId.get(text(x[7])) ?? '')
    if (flag(x[9])) index.included.push(column)
    else index.keys.push(`${column} ${flag(x[8]) ? 'DESC' : 'ASC'}`)
  }
  const unsupportedIndexes = await session.row(
    `SELECT CONVERT(nvarchar(10), COUNT(*)) FROM ${d}.sys.indexes WHERE object_id = @p0 AND type NOT IN (0, 1, 2)`,
    [id],
    'other indexes',
  )
  if (Number(unsupportedIndexes?.[0] ?? 0) > 0)
    warnings.push('Columnstore, XML, spatial and full-text indexes of the table are not written.')

  // the primary key first: the server creates it before the unique constraints of the same
  // statement, so the statements give the same index ids where they are run again
  const keys = [...indexes_.values()].sort((x, y) => Number(y.primary) - Number(x.primary))
  for (const index of keys) {
    if (!index.primary && !index.constraint) continue
    lines.push(
      `${type ? '' : `CONSTRAINT ${quoteName(index.name)} `}${index.primary ? 'PRIMARY KEY' : 'UNIQUE'} ${
        index.clustered ? 'CLUSTERED' : 'NONCLUSTERED'
      } (${index.keys.join(', ')})`,
    )
  }

  const checks = await session.rows(
    `SELECT name, definition, CONVERT(nvarchar(1), is_disabled), CONVERT(nvarchar(1), is_not_trusted)
       FROM ${d}.sys.check_constraints WHERE parent_object_id = @p0 ORDER BY name`,
    [id],
    'table checks',
  )
  for (const x of checks) {
    if (orNull(x[1]) === null) hidden = true
    else lines.push(`${type ? '' : `CONSTRAINT ${quoteName(text(x[0]))} `}CHECK ${text(x[1])}`)
  }
  if (hidden)
    warnings.push(
      'The server does not show this login every expression of the table (that takes VIEW DEFINITION): defaults, check constraints or computed columns are missing from the definition.',
    )

  const foreignRows = await session.rows(
    `SELECT fk.name, rs.name, rt.name, pc.name, rc.name, fk.delete_referential_action_desc,
            fk.update_referential_action_desc, CONVERT(nvarchar(1), fk.is_disabled),
            CONVERT(nvarchar(1), fk.is_not_trusted)
       FROM ${d}.sys.foreign_keys fk
       JOIN ${d}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN ${d}.sys.tables rt ON rt.object_id = fk.referenced_object_id
       JOIN ${d}.sys.schemas rs ON rs.schema_id = rt.schema_id
       JOIN ${d}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
       JOIN ${d}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE fk.parent_object_id = @p0
      ORDER BY fk.name, fkc.constraint_column_id`,
    [id],
    'table references',
  )
  const foreign = new Map<
    string,
    {
      target: { schema: string; name: string }
      from: string[]
      to: string[]
      onDelete: string
      onUpdate: string
      disabled: boolean
      trusted: boolean
    }
  >()
  for (const x of foreignRows) {
    const key = text(x[0])
    let fk = foreign.get(key)
    if (fk === undefined) {
      fk = {
        target: { schema: text(x[1]), name: text(x[2]) },
        from: [],
        to: [],
        onDelete: text(x[5]).replace(/_/g, ' '),
        onUpdate: text(x[6]).replace(/_/g, ' '),
        disabled: flag(x[7]),
        trusted: !flag(x[8]),
      }
      foreign.set(key, fk)
    }
    fk.from.push(quoteName(text(x[3])))
    fk.to.push(quoteName(text(x[4])))
  }

  const table = qualified(schema, name)
  const create = type
    ? `CREATE TYPE ${table} AS TABLE (\n${lines.map((l) => `    ${l}`).join(',\n')}\n);`
    : `CREATE TABLE ${table} (\n${lines.map((l) => `    ${l}`).join(',\n')}\n);`
  const foreignKeys: ForeignKeyPart[] = [...foreign].map(([fkName, fk]) => {
    let clause = `CONSTRAINT ${quoteName(fkName)} FOREIGN KEY (${fk.from.join(', ')}) REFERENCES ${qualified(
      fk.target.schema,
      fk.target.name,
    )} (${fk.to.join(', ')})`
    if (fk.onDelete !== 'NO ACTION') clause += ` ON DELETE ${fk.onDelete}`
    if (fk.onUpdate !== 'NO ACTION') clause += ` ON UPDATE ${fk.onUpdate}`
    return { name: fkName, clause, target: fk.target, disabled: fk.disabled, trusted: fk.trusted }
  })
  const checksOff = checks
    .filter((x) => flag(x[2]))
    .map((x) => `ALTER TABLE ${table} NOCHECK CONSTRAINT ${quoteName(text(x[0]))};`)
  const indexes: string[] = []
  for (const index of indexes_.values()) {
    if (index.primary || index.constraint) continue
    let statement = `CREATE ${index.unique ? 'UNIQUE ' : ''}${index.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} INDEX ${quoteName(
      index.name,
    )} ON ${table} (${index.keys.join(', ')})`
    if (index.included.length > 0) statement += ` INCLUDE (${index.included.join(', ')})`
    if (index.filter !== null) statement += ` WHERE ${index.filter}`
    indexes.push(`${statement};`)
  }
  // i18n-new: API warning of a table type whose indexes are not written
  if (type && indexes.length > 0)
    warnings.push(`The indexes of the table type ${schema}.${name} are not written.`)
  return { name: table, create, checksOff, foreignKeys, indexes: type ? [] : indexes, warnings }
}
