/**
 * What the object pages read of a procedure, a function and a user-defined type
 * (`DdlPort.facts`), and the statements written for the query page (`DdlPort.statement`): the call
 * of a routine with the values of a form, and the query a table's query page starts with.
 *
 * A procedure is called the way Management Studio's "Execute Stored Procedure" writes it: a
 * variable for the return value and one for each OUTPUT parameter, the EXEC, and a SELECT that
 * shows them after the procedure's own result sets.
 */
import {
  type Cell,
  type NativeQuery,
  type ObjectRef,
  type PropertySpec,
  listOf,
} from '@bettermyadmin/engine-api'
import type { ObjectFacts, ObjectStatementArgument } from '@bettermyadmin/engine-api/server'
import { parametersWithDefault } from '@bettermyadmin/mssql-sql'
import { MSSQL_CONTAINER_KINDS, MSSQL_TSQL } from '../../descriptor/index.ts'
import { declaredType } from '../catalog.ts'
import type { MssqlSession } from '../session.ts'
import {
  bit,
  mssqlFlag as flag,
  inDatabase,
  lit,
  missing,
  orNull,
  p,
  q,
  mssqlQn as qn,
  refuse,
  mssqlServerOf as serverOf,
  str,
  mssqlUnsupported as unsupported,
} from './common.ts'
import { tableTypeColumns } from './kinds.ts'

interface Parameter {
  name: string
  type: string
  output: boolean
  /** A table-valued parameter: passed as a variable of its type. */
  readOnly: boolean
  hasDefault: boolean
  binary: boolean
}

interface Routine {
  schema: string
  name: string
  /** 'P' a procedure; 'FN' a scalar function; 'IF', 'TF' table-valued; the CLR codes beside them. */
  code: string
  definition: string | null
  comment: string | null
  parameters: Parameter[]
  returns: string | null
  columns: { name: string; type: string }[]
}

const PROCEDURES = ['P', 'PC', 'X']
const SCALAR = ['FN', 'FS']
const FUNCTIONS = ['FN', 'IF', 'TF', 'FS', 'FT', 'AF']

async function routine(
  s: MssqlSession,
  schema: string,
  name: string,
  codes: readonly string[],
): Promise<Routine> {
  const head = await s.row(
    `SELECT CONVERT(nvarchar(20), o.object_id), RTRIM(o.type), m.definition,
            (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
              WHERE ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
       FROM sys.all_objects o
       JOIN sys.schemas sc ON sc.schema_id = o.schema_id
       LEFT JOIN sys.all_sql_modules m ON m.object_id = o.object_id
      WHERE sc.name = @p0 AND o.name = @p1 AND o.type IN (${codes.map((c) => `'${c}'`).join(', ')})`,
    [schema, name],
    'ddl routine',
  )
  if (head === undefined) return missing(`routine "${schema}.${name}"`)
  const id = str(head[0])
  const rows = await s.rows(
    `SELECT pa.name, CONVERT(nvarchar(10), pa.parameter_id), t.name, CONVERT(nvarchar(1), t.is_user_defined), ts.name,
            CONVERT(nvarchar(10), pa.max_length), CONVERT(nvarchar(10), pa.precision), CONVERT(nvarchar(10), pa.scale),
            CONVERT(nvarchar(1), pa.is_output), CONVERT(nvarchar(1), pa.is_readonly),
            CONVERT(nvarchar(1), pa.has_default_value)
       FROM sys.all_parameters pa
       JOIN sys.types t ON t.user_type_id = pa.user_type_id
       JOIN sys.schemas ts ON ts.schema_id = t.schema_id
      WHERE pa.object_id = @p0 ORDER BY pa.parameter_id`,
    [id],
    'ddl parameters',
  )
  const definition = orNull(head[2])
  const typeOf = (x: Cell[]) =>
    bit(x[3]) ? qn(str(x[4]), str(x[2])) : declaredType(str(x[2]), Number(x[5]), Number(x[6]), Number(x[7]))
  const named = rows.filter((x) => x[1] !== '0')
  const defaults =
    definition === null
      ? new Set<string>()
      : parametersWithDefault(
          definition,
          named.map((x) => str(x[0])),
        )
  const result = rows.find((x) => x[1] === '0')
  const code = str(head[1])
  const columns =
    code === 'IF' || code === 'TF' || code === 'FT'
      ? (await tableTypeColumns(s, id)).map((c) => ({ name: c.name, type: c.type }))
      : []
  return {
    schema,
    name,
    code,
    definition,
    comment: orNull(head[3]),
    parameters: named.map((x) => ({
      name: str(x[0]),
      type: typeOf(x),
      output: bit(x[8]),
      readOnly: bit(x[9]),
      hasDefault: bit(x[10]) || defaults.has(str(x[0]).toLowerCase()),
      binary: /^(var)?binary|^image$|^timestamp$/.test(str(x[2])),
    })),
    returns: result === undefined ? null : typeOf(result),
    columns,
  }
}

const ROUTINE_FACTS: readonly PropertySpec[] = [
  p('text', 'name', 'Name'),
  p('text', 'arguments', 'Parameters'),
  p('text', 'returns', 'Returns'),
  p('text', 'language', 'Language'),
  p('textarea', 'definition', 'Definition'),
  p('textarea', 'comment', 'Comment'),
]
const TYPE_FACTS: readonly PropertySpec[] = [
  p('text', 'name', 'Name'),
  p('text', 'typeKind', 'Kind'),
  p('text', 'base', 'Base type'),
  p('boolean', 'notNull', 'Not null'),
  p('textarea', 'definition', 'Definition'),
  p('textarea', 'comment', 'Comment'),
]

function routineValues(r: Routine): Record<string, Cell> {
  const procedure = PROCEDURES.includes(r.code)
  const table = r.columns.length > 0
  return {
    name: r.name,
    routineKind: procedure ? 'procedure' : 'function',
    arguments: r.parameters
      .map((a) => `${a.name} ${a.type}${a.output ? ' OUTPUT' : ''}${a.readOnly ? ' READONLY' : ''}`)
      .join(', '),
    args: listOf([
      ...r.parameters.map((a) => ({
        name: a.name,
        // an OUTPUT parameter takes a value in and gives one back; it may be left to the variable the call declares
        mode: a.output ? 'b' : 'i',
        type: a.type,
        hasDefault: flag(a.hasDefault || a.output || a.readOnly),
      })),
      ...r.columns.map((c) => ({ name: c.name, mode: 't', type: c.type, hasDefault: 'false' as Cell })),
    ]),
    returns: procedure ? null : table ? 'TABLE' : r.returns,
    returnsSet: flag(table),
    language: r.definition === null && !['P', 'FN', 'IF', 'TF'].includes(r.code) ? 'CLR' : 'T-SQL',
    comment: r.comment,
    source: '',
    definition: r.definition,
  }
}

interface Place {
  kind: string
  schema: string
  name: string
}

function placeOf(s: MssqlSession, ref: ObjectRef): Place | null {
  serverOf(s, ref)
  const [db, schema, obj, ...rest] = ref.path
  if (db?.kind !== 'database' || schema?.kind !== 'schema' || obj === undefined || rest.length > 0)
    return null
  inDatabase(s, db.name)
  return { kind: obj.kind, schema: schema.name, name: obj.name }
}

export async function objectFacts(s: MssqlSession, ref: ObjectRef): Promise<ObjectFacts> {
  const at = placeOf(s, ref)
  if (at === null) return unsupported('There are no facts to read for this kind of object')
  if (at.kind === 'procedure' || at.kind === 'function') {
    const r = await routine(s, at.schema, at.name, at.kind === 'procedure' ? PROCEDURES : FUNCTIONS)
    return { kind: at.kind, properties: ROUTINE_FACTS, values: routineValues(r) }
  }
  if (at.kind === 'type') {
    const row = await s.row(
      `SELECT bt.name, CONVERT(nvarchar(10), t.max_length), CONVERT(nvarchar(10), t.precision),
              CONVERT(nvarchar(10), t.scale), CONVERT(nvarchar(1), t.is_nullable), CONVERT(nvarchar(1), t.is_table_type),
              CONVERT(nvarchar(20), tt.type_table_object_id), CONVERT(nvarchar(1), t.is_assembly_type),
              (SELECT CONVERT(nvarchar(max), ep.value) FROM sys.extended_properties ep
                WHERE ep.class = 6 AND ep.major_id = t.user_type_id AND ep.minor_id = 0 AND ep.name = 'MS_Description')
         FROM sys.types t
         JOIN sys.schemas sc ON sc.schema_id = t.schema_id
         LEFT JOIN sys.types bt ON bt.user_type_id = t.system_type_id AND t.is_table_type = 0 AND t.is_assembly_type = 0
         LEFT JOIN sys.table_types tt ON tt.user_type_id = t.user_type_id
        WHERE t.is_user_defined = 1 AND sc.name = @p0 AND t.name = @p1`,
      [at.schema, at.name],
      'ddl type',
    )
    if (row === undefined) return missing(`type "${at.schema}.${at.name}"`)
    const table = bit(row[5])
    const columns = table ? await tableTypeColumns(s, str(row[6])) : []
    const base =
      typeof row[0] === 'string' ? declaredType(row[0], Number(row[1]), Number(row[2]), Number(row[3])) : null
    const named = `${q(at.schema as string)}.${q(at.name)}`
    const definition = table
      ? `CREATE TYPE ${named} AS TABLE (\n${columns.map((c) => `    ${c.line}`).join(',\n')}\n);`
      : base !== null
        ? `CREATE TYPE ${named} FROM ${base}${bit(row[4]) ? ' NULL' : ' NOT NULL'};`
        : null
    return {
      kind: 'type',
      properties: TYPE_FACTS,
      values: {
        name: at.name,
        typeKind: table ? 'table type' : bit(row[7]) ? 'CLR type' : 'alias',
        base,
        definition,
        notNull: flag(!table && !bit(row[4])),
        default: null,
        comment: orNull(row[8]),
        labels: { list: [] },
        attributes: listOf(
          columns.map((c) => ({ name: c.name, type: c.line.slice(q(c.name).length + 1), comment: null })),
        ),
        constraints: { list: [] },
      },
    }
  }
  return unsupported('There are no facts to read for this kind of object')
}

/** A value of the form as a constant: text converts to the parameter's type; bytes are written as `0x…`. */
const constant = (a: Parameter, value: string | null): string =>
  value === null ? 'NULL' : a.binary && /^0x([0-9a-f]{2})*$/i.test(value) ? value : lit(value)

/** A parameter name as a local variable: `@p`. */
const variable = (name: string): string =>
  /^@[\p{L}_#@$][\p{L}\p{N}_#@$]*$/u.test(name) ? name : refuse(`"${name}" is no parameter name`)

function routineCallText(r: Routine, values: readonly ObjectStatementArgument[]): string {
  if (values.length > r.parameters.length)
    refuse(`The routine takes ${r.parameters.length} values, not ${values.length}`)
  const target = qn(r.schema, r.name)
  const given = (i: number): { value: string | null } | null => {
    const v = values[i]
    return v === undefined || 'default' in v ? null : v
  }
  if (!PROCEDURES.includes(r.code)) {
    // a function takes every argument; DEFAULT stands for one that is left out
    const args = r.parameters.map((a, i) => {
      const v = given(i)
      if (v === null && !a.hasDefault) refuse(`The parameter ${a.name} has no default`)
      return v === null ? 'DEFAULT' : constant(a, v.value)
    })
    if (r.code === 'AF') refuse('An aggregate function is called inside a query, not alone')
    return SCALAR.includes(r.code)
      ? `SELECT ${target}(${args.join(', ')}) AS [Result];`
      : `SELECT * FROM ${target}(${args.join(', ')});`
  }
  const declared = ['@return_value int']
  const passed: string[] = []
  const shown = ['@return_value AS [Return value]']
  r.parameters.forEach((a, i) => {
    const v = given(i)
    const name = variable(a.name)
    if (a.output || a.readOnly) {
      declared.push(`${name} ${a.type}${v !== null && !a.readOnly ? ` = ${constant(a, v.value)}` : ''}`)
      passed.push(`${name} = ${name}${a.output ? ' OUTPUT' : ''}`)
      if (a.output) shown.push(`${name} AS ${q(a.name)}`)
    } else if (v !== null) passed.push(`${name} = ${constant(a, v.value)}`)
    else if (!a.hasDefault) refuse(`The parameter ${a.name} has no default`)
  })
  return [
    `DECLARE ${declared.join(', ')};`,
    `EXEC @return_value = ${target}${passed.length > 0 ? ` ${passed.join(', ')}` : ''};`,
    `SELECT ${shown.join(', ')};`,
  ].join('\n')
}

async function objectStatement(
  s: MssqlSession,
  ref: ObjectRef,
  action: string,
  values: readonly ObjectStatementArgument[] = [],
): Promise<NativeQuery[]> {
  const no = (): never => unsupported(`There is no "${action}" statement for this kind of object`)
  const at = placeOf(s, ref)
  if (at === null) return no()
  if (action === 'select') {
    if (!(MSSQL_CONTAINER_KINDS as readonly string[]).includes(at.kind)) return no()
    return [{ language: MSSQL_TSQL, text: `SELECT * FROM ${qn(at.schema, at.name)}` }]
  }
  if (action !== 'invoke' || (at.kind !== 'procedure' && at.kind !== 'function')) return no()
  const r = await routine(s, at.schema, at.name, at.kind === 'procedure' ? PROCEDURES : FUNCTIONS)
  return [{ language: MSSQL_TSQL, text: routineCallText(r, values) }]
}

export const factsInternals = { routineCallText }

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlRoutineCallText = routineCallText
export const mssqlObjectStatement = objectStatement
