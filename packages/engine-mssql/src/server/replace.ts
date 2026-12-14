/**
 * Find and replace in one text column of a table (capability `edit.findReplace`).
 *
 * pma: src/Controllers/Table/FindReplaceController.php — MySQL's REPLACE and REGEXP. The text is
 * matched as it is written, case and accents included, whatever the collation of the column:
 * CHARINDEX and REPLACE under a binary collation, as phpMyAdmin's `_bin` comparison does. A
 * regular expression needs the functions SQL Server has from 2025 on (REGEXP_COUNT,
 * REGEXP_REPLACE; capability `edit.findReplaceRegex`); an older server refuses one.
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type {
  Session,
  TextReplace,
  TextReplaceResult,
  TextReplacement,
} from '@bettermyadmin/engine-api/server'
import { quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { tablePlan } from './catalog.ts'
import { MssqlEngineError } from './errors.ts'
import { ms } from './session.ts'
import { baseName } from './types.ts'
import { atLeastMajor } from './version.ts'

const TEXT_TYPES = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext'])
const BINARY = 'Latin1_General_100_BIN2'

/** The major version whose T-SQL has regular expressions: SQL Server 2025. */
export const REGEX_FROM_MAJOR = 17

interface Plan {
  qualified: string
  column: string
  value: string
  match: string
  replaced: string
}

async function planOf(s: Session, req: TextReplace): Promise<Plan> {
  if (req.find === '') throw new MssqlEngineError('other', 'Nothing to find')
  if (req.regex && !atLeastMajor(ms(s).identity, REGEX_FROM_MAJOR))
    throw new MssqlEngineError(
      'other',
      'This SQL Server has no regular expressions: they came with SQL Server 2025',
      {
        sqlState: '0A000',
      },
    )
  const p = await tablePlan(s, req.container)
  if (p.kind !== 'table') throw new MssqlEngineError('other', 'Text is replaced in a table')
  const c = req.field.length === 1 ? p.byName.get(req.field[0] as string) : undefined
  if (c === undefined) throw new MssqlEngineError('not-found', `No column ${req.field.join('.')}`)
  if (!TEXT_TYPES.has(baseName(c.baseType)))
    throw new MssqlEngineError('other', `Column ${c.name} does not hold text`)
  if (c.computed || c.rowversion) throw new MssqlEngineError('other', `Column ${c.name} is not written to`)
  const column = quoteName(c.name)
  // nvarchar(max): the functions cut a result at 8000 bytes otherwise, and text and ntext are no operand of theirs
  const value = `CONVERT(nvarchar(max), ${column}) COLLATE ${BINARY}`
  return {
    qualified: p.qualified,
    column,
    value,
    // a pattern and what replaces it are no (max) type for the regular expression functions
    match: req.regex
      ? `REGEXP_COUNT(${value}, CONVERT(nvarchar(4000), @p0)) > 0`
      : `CHARINDEX(@p0 COLLATE ${BINARY}, ${value}) > 0`,
    replaced: req.regex
      ? `REGEXP_REPLACE(${value}, CONVERT(nvarchar(4000), @p0), CONVERT(nvarchar(4000), @p1))`
      : `REPLACE(${value}, @p0 COLLATE ${BINARY}, @p1)`,
  }
}

async function replacePreview(s: Session, req: TextReplace): Promise<TextReplacement[]> {
  const p = await planOf(s, req)
  const rows = await ms(s).rows(
    `SELECT x.original, x.replaced, CONVERT(nvarchar(20), COUNT_BIG(*))
       FROM (SELECT ${p.value} AS original, ${p.replaced} AS replaced FROM ${p.qualified} WHERE ${p.match}) x
      GROUP BY x.original, x.replaced ORDER BY x.original`,
    [req.find, req.replaceWith],
    'find and replace preview',
  )
  return rows.map((r) => ({
    original: typeof r[0] === 'string' ? r[0] : '',
    replaced: typeof r[1] === 'string' ? r[1] : '',
    count: Number(r[2]),
  }))
}

async function replaceText(s: Session, req: TextReplace): Promise<TextReplaceResult> {
  const p = await planOf(s, req)
  const q: NativeQuery = {
    language: MSSQL_TSQL,
    text: `UPDATE ${p.qualified} SET ${p.column} = ${p.replaced} WHERE ${p.match}`,
    params: [req.find, req.replaceWith],
  }
  const row = await ms(s).row(
    `${q.text};\nSELECT CONVERT(nvarchar(20), @@ROWCOUNT)`,
    [req.find, req.replaceWith],
    'find and replace',
  )
  return { affected: Number(row?.[0] ?? 0), executed: [q] }
}

// Under names of this engine: another engine exports helpers of the same name for its own SQL.
export const mssqlReplacePreview = replacePreview
export const mssqlReplaceText = replaceText
