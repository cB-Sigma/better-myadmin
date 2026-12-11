import { backquote, quoteString } from '@bettermyadmin/sql-gen'
import {
  type Context,
  type LintMessage,
  type LintMessages,
  type StatementInfo,
  createServerContext,
  formatSql,
  lintQuery,
  parseAnalyze,
  replaceClause,
  splitSql,
} from '@bettermyadmin/sql-lexer'

/** What decides how a MySQL-family server reads SQL text. */
export interface MysqlLanguageSettings {
  /** 80402, 110402. */
  versionInt: number
  isMariaDb: boolean
  /** `@@sql_mode` of the connection; '' when unknown. */
  sqlMode: string
}

/** `[info, database, table, reload]`, as phpMyAdmin's `ParseAnalyze::sqlQuery` returns it. */
export type MysqlAnalysis = [info: StatementInfo, db: string, table: string, reload: boolean]

/**
 * The dialect of one server. Every member returns exactly what the call it wraps returns;
 * the settings only choose the parser context and the string escaping.
 */
export interface MysqlLanguage {
  readonly settings: MysqlLanguageSettings
  /** The parser context: keywords of the closest known version, and the sql_mode. */
  readonly context: Context
  /** NO_BACKSLASH_ESCAPES is part of the sql_mode. */
  readonly noBackslashEscapes: boolean
  quoteIdentifier(name: string): string
  quoteLiteral(value: string): string
  /** The statements of a script, trimmed, without their delimiters; `DELIMITER` lines are obeyed. */
  split(text: string, options?: { delimiter?: string }): string[]
  analyse(statement: string, currentDb: string): MysqlAnalysis
  /** Whether browsing adds a LIMIT clause to the statement (`Sql::isAppendLimitClause`). */
  appendsLimit(info: StatementInfo, maxRows: number | 'all'): boolean
  /** The analysed statement with `LIMIT pos, maxRows` as its LIMIT clause; null when nothing was parsed. */
  withLimit(info: StatementInfo, pos: number, maxRows: number): string | null
  /** The analysed statement with `ORDER BY order` as its ORDER BY clause; null when nothing was parsed. */
  withOrderBy(info: StatementInfo, order: string): string | null
  format(text: string, options?: { singleLine?: boolean }): string
  lint(text: string, options?: { editorType?: string | null; messages?: LintMessages }): LintMessage[]
}

const contexts = new Map<string, Context>()

/** The parser context of a server; one per version, flavour and sql_mode. */
export function mysqlParserContext(settings: MysqlLanguageSettings): Context {
  const key = `${settings.versionInt}|${settings.isMariaDb}|${settings.sqlMode}`
  let context = contexts.get(key)
  if (context === undefined) {
    context = createServerContext(settings.versionInt, settings.isMariaDb, settings.sqlMode)
    contexts.set(key, context)
  }
  return context
}

/** pma: src/Sql.php::isAppendLimitClause */
export function appendsLimitClause(info: StatementInfo, maxRows: number | 'all'): boolean {
  return (
    info.parser.errors.length === 0 &&
    maxRows !== 'all' &&
    !info.flags.isExport &&
    !info.flags.isAnalyse &&
    (info.flags.selectFrom || info.flags.isSubQuery) &&
    !info.flags.limit
  )
}

export function mysqlLanguage(settings: MysqlLanguageSettings): MysqlLanguage {
  const context = mysqlParserContext(settings)
  const noBackslashEscapes = /\bNO_BACKSLASH_ESCAPES\b/i.test(settings.sqlMode)
  return {
    settings,
    context,
    noBackslashEscapes,
    quoteIdentifier: (name) => backquote(name),
    quoteLiteral: (value) => quoteString(value, { noBackslashEscapes }),
    split: (text, options = {}) =>
      splitSql(text, options.delimiter === undefined ? {} : { delimiter: options.delimiter }),
    analyse: (statement, currentDb) => parseAnalyze(statement, currentDb, true, { context }),
    appendsLimit: appendsLimitClause,
    withLimit: (info, pos, maxRows) =>
      info.statement !== null && info.parser.list !== null
        ? replaceClause(info.statement, info.parser.list, `LIMIT ${pos}, ${maxRows}`)
        : null,
    withOrderBy: (info, order) =>
      info.statement !== null && info.parser.list !== null
        ? replaceClause(info.statement, info.parser.list, `ORDER BY ${order}`)
        : null,
    format: (text, options = {}) =>
      formatSql(text, options.singleLine === true ? { singleLine: true, context } : { context }),
    lint: (text, options = {}) =>
      lintQuery(
        text,
        options.editorType ?? null,
        options.messages === undefined ? { context } : { context, messages: options.messages },
      ),
  }
}
