/**
 * Query plans (`engine.feature('explain')`). The estimated plan is the showplan the server compiles
 * under SET SHOWPLAN_XML, without running anything. The actual plan comes from SET STATISTICS XML:
 * the statement runs, inside a transaction that is rolled back (a savepoint when the session is in
 * one already), so a plan of an INSERT, UPDATE, DELETE or MERGE leaves the data as it was. Both
 * need SHOWPLAN permission in the database.
 */
import type { Cell, NativeQuery } from '@bettermyadmin/engine-api'
import type { ExplainPort, ExplainRequest, Session } from '@bettermyadmin/engine-api/server'
import { classifyBatch, lexTsql, quoteConstantOrNull } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { MssqlEngineError } from '../errors.ts'
import { type MssqlSession, ms, paramOfCell } from '../session.ts'
import { rethrowNeutral } from './run.ts'
import { planTree } from './showplan.ts'

/** The column of the results SET STATISTICS XML adds, one per statement. */
const SHOWPLAN_COLUMN = /XML Showplan$/
const SAVEPOINT = 'bma_explain'

/** A batch the plan cannot be taken of: one that ends, starts or names transactions itself, or that a transaction cannot hold. */
function refuseControl(text: string, analyze: boolean): void {
  const words = new Set(
    lexTsql(text)
      .filter((t) => t.kind === 'word')
      .map((t) => t.text.toLowerCase()),
  )
  for (const w of ['commit', 'rollback', 'save'])
    if (words.has(w))
      throw new MssqlEngineError(
        'other',
        'A plan is not taken of a statement that ends or saves a transaction',
      )
  if (words.has('go')) throw new MssqlEngineError('other', 'A plan is taken of one batch: remove GO')
  if (analyze && classifyBatch(text).noTransaction)
    throw new MssqlEngineError(
      'other',
      'This statement cannot run inside a transaction, so its actual plan is not taken',
    )
}

export interface MssqlExplainPort extends ExplainPort {
  statement(s: Session, q: NativeQuery, opts: ExplainRequest): NativeQuery
}

function sent(text: string, analyze: boolean): string {
  return analyze
    ? `BEGIN TRANSACTION;\nSET STATISTICS XML ON;\n${text}\nSET STATISTICS XML OFF;\nROLLBACK TRANSACTION;`
    : `SET SHOWPLAN_XML ON;\nGO\n${text}\nGO\nSET SHOWPLAN_XML OFF;`
}

/**
 * Under SHOWPLAN_XML an sp_executesql call is not compiled, so the parameters of an estimated plan
 * are declared as variables of the batch, with their values: the plan is the one for values not
 * sniffed, as for a local variable.
 */
export function withDeclaredParams(text: string, params: readonly Cell[] | undefined): string {
  if (params === undefined || params.length === 0) return text
  const declared = params.map((p, i) => {
    const bound = paramOfCell(p)
    return bound instanceof Uint8Array
      ? `@p${i} varbinary(max) = 0x${Buffer.from(bound).toString('hex')}`
      : `@p${i} nvarchar(max) = ${quoteConstantOrNull(bound)}`
  })
  return `DECLARE ${declared.join(', ')};\n${text}`
}

async function estimated(
  s: MssqlSession,
  text: string,
  params: readonly Cell[] | undefined,
): Promise<string[]> {
  // SET SHOWPLAN_XML must be the only statement of its batch
  await s.exec('SET SHOWPLAN_XML ON', undefined, 'explain')
  try {
    const results = await s.tables(withDeclaredParams(text, params), undefined, 'explain')
    return results.flatMap((r) => r.rows.map((row) => String(row[0] ?? '')))
  } finally {
    await s.exec('SET SHOWPLAN_XML OFF', undefined, 'explain')
  }
}

async function actual(s: MssqlSession, text: string, params: readonly Cell[] | undefined): Promise<string[]> {
  const nested = s.conn.inTransaction
  await s.exec(nested ? `SAVE TRANSACTION ${SAVEPOINT}` : 'BEGIN TRANSACTION', undefined, 'explain')
  try {
    await s.exec('SET STATISTICS XML ON', undefined, 'explain')
    try {
      const results = await s.tables(text, params?.map(paramOfCell), 'explain')
      return results
        .filter((r) => r.columns.length === 1 && SHOWPLAN_COLUMN.test(r.columns[0]?.name ?? ''))
        .flatMap((r) => r.rows.map((row) => String(row[0] ?? '')))
    } finally {
      await s.exec('SET STATISTICS XML OFF', undefined, 'explain')
    }
  } finally {
    // whatever the statement did is undone; a transaction the statement doomed is the server's to end
    await s.exec(
      nested
        ? `IF XACT_STATE() = 1 ROLLBACK TRANSACTION ${SAVEPOINT}`
        : 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION',
      undefined,
      'explain',
    )
  }
}

export function createMssqlExplainPort(): MssqlExplainPort {
  return {
    options: () => [],
    statement: (_s, q, opts) => ({ language: MSSQL_TSQL, text: sent(q.text, opts.analyze) }),
    async explain(session, q, opts) {
      if (q.language !== MSSQL_TSQL)
        throw new MssqlEngineError('other', `Not a T-SQL statement: ${q.language}`)
      if (opts.options !== undefined && Object.keys(opts.options).length > 0)
        throw new MssqlEngineError('invalid-value', 'A SQL Server plan takes no options')
      refuseControl(q.text, opts.analyze)
      const s = ms(session)
      let xmls: string[]
      try {
        xmls = opts.analyze ? await actual(s, q.text, q.params) : await estimated(s, q.text, q.params)
      } catch (e) {
        rethrowNeutral(e, q.text)
      }
      if (xmls.length === 0)
        throw new MssqlEngineError('other', 'The server returned no plan for this statement')
      return { format: 'tree', plan: planTree(xmls, q.text, opts.analyze) }
    },
  }
}
