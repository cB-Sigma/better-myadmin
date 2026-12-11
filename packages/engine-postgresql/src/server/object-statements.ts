/**
 * Statements written for the user to read and send from the query page (`DdlPort.statement`):
 * the call of a function or a procedure with the values of a form, the refresh of a materialized
 * view, and the query a table's query page starts with. Nothing is run here.
 */
import type { Cell, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type { ObjectStatementArgument } from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { PG_CONTAINER_KINDS, PG_SQL } from '../descriptor/index.ts'
import { PgEngineError } from './errors.ts'
import { isInputMode, readAddress, readFacts } from './object-facts.ts'
import type { PgSession } from './session.ts'

export const PG_STATEMENT_ACTIONS = ['invoke', 'refresh', 'select'] as const
const RELATIONS: readonly string[] = PG_CONTAINER_KINDS

export interface CallArgument {
  name: string
  mode: string
  /** As `format_type` prints it: safe to write after `::`. */
  type: string
}

/**
 * `SELECT * FROM f(…)` for a function, `CALL p(…)` for a procedure. Each value is a constant cast
 * to the argument's type; an argument left to its default is left out. Values go by position
 * until one is left out, and by name from there on, which needs every input argument to have a
 * name: a gap among unnamed arguments is refused.
 */
export function routineCallText(
  schema: string,
  name: string,
  procedure: boolean,
  args: readonly CallArgument[],
  values: readonly ObjectStatementArgument[],
): string {
  const inputs = args.filter((a) => isInputMode(a.mode))
  if (values.length > inputs.length) {
    throw new PgEngineError('other', `The routine takes ${inputs.length} values, not ${values.length}`)
  }
  const named = inputs.every((a) => a.name !== '')
  const parts: string[] = []
  let skipped = false
  inputs.forEach((a, i) => {
    const v = values[i]
    if (v === undefined || 'default' in v) {
      skipped = true
      return
    }
    if (skipped && !named) {
      throw new PgEngineError(
        'other',
        'An argument without a name cannot be given after one that is left to its default',
      )
    }
    // the escape form where there is a backslash: right whatever standard_conforming_strings is then
    const constant =
      v.value === null
        ? `NULL::${a.type}`
        : `${quoteLiteral(v.value, { standardConformingStrings: false })}::${a.type}`
    const passed = skipped ? `${quoteIdentAlways(a.name)} => ${constant}` : constant
    // the rest of the arguments as one array constant
    parts.push(a.mode === 'v' ? `VARIADIC ${passed}` : passed)
  })
  const target = `${quoteQualifiedAlways(schema, name)}(${parts.join(', ')})`
  return procedure ? `CALL ${target};` : `SELECT * FROM ${target};`
}

const argsOf = (cell: Cell | undefined): CallArgument[] => {
  if (cell === null || cell === undefined || typeof cell !== 'object' || !('list' in cell)) return []
  return cell.list.flatMap((item) => {
    if (item === null || typeof item !== 'object' || !('map' in item)) return []
    const text = (k: string): string => {
      const v = item.map[k]
      return typeof v === 'string' ? v : ''
    }
    return [{ name: text('name'), mode: text('mode') || 'i', type: text('type') }]
  })
}

export async function objectStatement(
  s: PgSession,
  ref: ObjectRef,
  action: string,
  values: readonly ObjectStatementArgument[] = [],
): Promise<NativeQuery[]> {
  const no = (): never => {
    throw new PgEngineError('other', `There is no "${action}" statement for this kind of object`, {
      sqlState: '0A000',
    })
  }
  if (action === 'refresh' || action === 'select') {
    const [db, schema, obj, ...rest] = ref.path
    if (
      ref.server !== s.serverIndex ||
      rest.length > 0 ||
      db?.kind !== 'database' ||
      db.name !== s.database ||
      schema?.kind !== 'schema' ||
      obj === undefined ||
      !(action === 'refresh' ? obj.kind === 'matview' : RELATIONS.includes(obj.kind))
    ) {
      return no()
    }
    const name = quoteQualifiedAlways(schema.name, obj.name)
    return [
      {
        language: PG_SQL,
        text: action === 'refresh' ? `REFRESH MATERIALIZED VIEW ${name};` : `SELECT * FROM ${name}`,
      },
    ]
  }
  if (action !== 'invoke') return no()
  const a = readAddress(s, ref)
  if (a === null || (a.kind !== 'function' && a.kind !== 'procedure')) return no()
  const facts = await readFacts(s, a)
  const kind = facts.routineKind
  if (kind !== 'function' && kind !== 'procedure') {
    throw new PgEngineError('other', 'An aggregate or a window function is called inside a query, not alone')
  }
  const name = typeof facts.name === 'string' ? facts.name : a.name
  return [
    {
      language: PG_SQL,
      text: routineCallText(a.schema, name, kind === 'procedure', argsOf(facts.args), values),
    },
  ]
}
