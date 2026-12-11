import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { PgEngineError, normalisePgError } from '../errors.ts'
import { type PgResult, type PgSession, pg, toCells } from '../session.ts'

/** A result as a table of cells, for pages that show what the server answered. */
export interface AdminTable {
  columns: ColumnMeta[]
  rows: Cell[][]
}

/** A row by column name; every value is the server's text. */
export type TextRecord = Record<string, string | null>

/** Throws what the server answered in neutral form, so a caller reads `engineError.kind`. */
export function rethrowNeutral(e: unknown, statement: string): never {
  if (e instanceof PgEngineError) throw e
  const n = normalisePgError(e, statement)
  if (n === null) throw e
  throw new PgEngineError(n.kind, n.message, n)
}

/** One statement; a server error is thrown as a `PgEngineError`. */
export async function run(
  session: Session | PgSession,
  text: string,
  params: readonly (string | null)[] = [],
  label = 'admin',
  /** What the statement log records in place of a text that holds a secret. */
  logAs?: string,
): Promise<PgResult> {
  const s = pg(session as Session)
  try {
    return await s.q(text, params, label, false, logAs)
  } catch (e) {
    rethrowNeutral(e, logAs ?? text)
  }
}

export function records(res: PgResult): TextRecord[] {
  const names = res.fields.map((f) => f.name)
  return res.rows.map((row) => {
    const out: TextRecord = {}
    names.forEach((name, i) => {
      out[name] = row[i] ?? null
    })
    return out
  })
}

export async function adminTable(
  session: Session,
  text: string,
  params: readonly (string | null)[] = [],
  label = 'admin',
): Promise<AdminTable> {
  const s = pg(session)
  const res = await run(s, text, params, label)
  return { columns: await s.columnMeta(res.fields), rows: toCells(res.fields, res.rows) }
}

/**
 * Statements that belong together, in one transaction when the session is not already in one
 * (inside a transaction of the caller's they are simply run: the caller ends it).
 */
export async function runAll(
  session: Session,
  statements: readonly string[],
  label: string,
  /** The same statements with their secrets masked: what the statement log records. */
  logAs?: readonly string[],
): Promise<void> {
  const s = pg(session)
  if (statements.length === 0) return
  const own = s.txStatus === 'I' && statements.length > 1
  if (own) await run(s, 'BEGIN', [], label)
  try {
    for (const [i, text] of statements.entries()) {
      const shown = logAs?.[i]
      await run(s, text, [], label, shown !== undefined && shown !== text ? shown : undefined)
    }
    if (own) await run(s, 'COMMIT', [], label)
  } catch (e) {
    if (own) await s.q('ROLLBACK', [], label).catch(() => {})
    throw e
  }
}

export const isTrue = (v: string | null | undefined): boolean => v === 't'

/** A `text[]` value as the server prints it (`{a,"b c",NULL}`), one dimension. */
export function parseTextArray(text: string | null): (string | null)[] {
  if (text === null || text === '{}' || text === '') return []
  const out: (string | null)[] = []
  let i = 1
  const end = text.length - 1
  while (i < end) {
    if (text[i] === '"') {
      let v = ''
      i++
      while (i < end && text[i] !== '"') {
        if (text[i] === '\\') i++
        v += text[i]
        i++
      }
      i++
      out.push(v)
    } else {
      let j = i
      while (j < end && text[j] !== ',') j++
      const raw = text.slice(i, j)
      out.push(raw === 'NULL' ? null : raw)
      i = j
    }
    if (text[i] === ',') i++
  }
  return out
}
