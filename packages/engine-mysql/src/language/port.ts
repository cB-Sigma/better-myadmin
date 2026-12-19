import type { ColumnMeta, ContainerDescription, Filter, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  LintMessage,
  RewriteOptions,
  Session,
  SplitStatement,
  SqlLanguagePort,
  StatementInfo,
} from '@bettermyadmin/engine-api/server'
import { unQuote } from '@bettermyadmin/mysql-types'
import { backquote } from '@bettermyadmin/sql-gen'
import { LINT_MSGIDS, TokenType, getLines } from '@bettermyadmin/sql-lexer'
import {
  type MysqlLanguage,
  type MysqlLanguageSettings,
  appendsLimitClause,
  mysqlLanguage,
} from './dialect.ts'
import { type MysqlFilterColumn, compileMysqlFilter } from './filter.ts'
import { parseMysqlType } from './types.ts'

/** What the port needs to know about a session beyond its identity. */
export interface MysqlSessionLanguage extends MysqlLanguageSettings {
  /** The index of the configured server, for the references the port returns. */
  server: number
}

/**
 * What a session says about its language: version and flavour from its identity, the sql_mode from
 * its settings (`settings.sqlMode`, '' when the session does not carry one) and its server's index.
 */
export function sessionLanguageDefaults(s: Session): MysqlSessionLanguage {
  return {
    versionInt: s.identity.versionInt,
    isMariaDb: s.identity.flavor === 'mariadb',
    sqlMode: s.settings.sqlMode ?? '',
    server: s.server.index,
  }
}

/** The database a session is scoped to; '' at server level. */
export function sessionDatabase(s: Session): string {
  return s.scope.level === 'namespace' ? (s.scope.path[0]?.name ?? '') : ''
}

const READS = new Set(['SELECT', 'SHOW', 'EXPLAIN', 'DESC', 'DESCRIBE', 'HELP', 'TABLE', 'VALUES', 'WITH'])
const READ_MAINTENANCE = new Set(['CHECK', 'CHECKSUM'])
const MAINTENANCE = new Set(['ANALYZE', 'OPTIMIZE', 'REPAIR'])
const DATA = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'LOAD', 'TRUNCATE', 'IMPORT'])
const STRUCTURE = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME'])
const SESSION = new Set(['SET', 'USE'])

function effectOf(type: string): StatementInfo['effect'] {
  if (READS.has(type) || READ_MAINTENANCE.has(type)) return 'read'
  if (DATA.has(type)) return 'data'
  if (STRUCTURE.has(type)) return 'structure'
  if (SESSION.has(type)) return 'session'
  return 'other'
}

/** pma: src/Import/Import.php::lookForUse */
function usedDatabase(statement: string): string {
  const m = /^[\s]*USE[ \t\n\r\v\f]+([\S]+)/i.exec(statement)
  if (m === null) return ''
  // the semicolons around the name, cut by hand: /;+$/ takes quadratic time on a long run of them
  const name = (m[1] ?? '').trim()
  let start = 0
  let end = name.length
  while (start < end && name[start] === ';') start++
  while (end > start && name[end - 1] === ';') end--
  return unQuote(name.slice(start, end))
}

/** What separates the message and the quoted text in the linter's "near" message. */
const NEAR = '\u0001'

/** The inverse of the linter's htmlspecialchars: a lint message of the port is plain text. */
function plain(html: string): string {
  return html
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&amp;', '&')
}

/** The index in `text` of each code point, and of the end. */
function codePointOffsets(text: string): number[] {
  const offsets: number[] = []
  let at = 0
  for (const ch of text) {
    offsets.push(at)
    at += ch.length
  }
  offsets.push(at)
  return offsets
}

// Is the text nothing but white space and comments? A comment the server executes (opened with
// `/*!` or `/*M!`) or reads as a hint (`/*+`) is not one.
function isOnlyComments(text: string): boolean {
  let rest = text
  for (;;) {
    rest = rest.trimStart()
    if (rest === '') return true
    if (rest.startsWith('#') || /^--(\s|$)/.test(rest)) {
      const end = rest.indexOf('\n')
      if (end < 0) return true
      rest = rest.slice(end + 1)
    } else if (rest.startsWith('/*') && !/^\/\*(!|M!|\+)/.test(rest)) {
      const end = rest.indexOf('*/', 2)
      if (end < 0) return false
      rest = rest.slice(end + 2)
    } else {
      return false
    }
  }
}

/**
 * `SqlLanguagePort` over the dialect. `languageOf` replaces what is read from the session
 * (version, flavour, sql_mode, server index).
 */
export function mysqlSqlLanguagePort(
  languageOf: (s: Session) => MysqlSessionLanguage = sessionLanguageDefaults,
): SqlLanguagePort {
  const dialects = new Map<string, MysqlLanguage>()
  const dialect = (s: Session): MysqlLanguage => {
    const settings = languageOf(s)
    const key = `${settings.versionInt}|${settings.isMariaDb}|${settings.sqlMode}`
    let d = dialects.get(key)
    if (d === undefined) {
      d = mysqlLanguage({
        versionInt: settings.versionInt,
        isMariaDb: settings.isMariaDb,
        sqlMode: settings.sqlMode,
      })
      dialects.set(key, d)
    }
    return d
  }
  // Quoting an identifier does not depend on the server. phpMyAdmin's backquote leaves '' and '*'
  // as they are; the port's contract is one identifier for any name, and none for an empty one.
  const quoteIdentifier = (name: string): string => {
    if (name === '') throw new RangeError('An identifier cannot be empty')
    return name === '*' ? '`*`' : backquote(name)
  }

  return {
    quoteIdentifier,
    quoteLiteral: (value, s) => dialect(s).quoteLiteral(value),
    qualify: (ref) => ref.path.map((segment) => quoteIdentifier(segment.name)).join('.'),

    split(text, s, opts = {}): SplitStatement[] {
      // The splitter returns trimmed statements in order; each is located again in the script.
      const out: SplitStatement[] = []
      let cursor = 0
      const statements = dialect(s).split(
        text,
        opts.delimiter === undefined ? {} : { delimiter: opts.delimiter },
      )
      for (const statement of statements) {
        // what is left between two delimiters can be comments alone: no statement
        if (isOnlyComments(statement)) continue
        const found = text.indexOf(statement, cursor)
        const start = found < 0 ? cursor : found
        const end = found < 0 ? cursor : found + statement.length
        out.push({ text: statement, start, end })
        cursor = end
      }
      return out
    },

    classify(statement, s): StatementInfo {
      const current = sessionDatabase(s)
      const [info, targetDb, targetTable, reload] = dialect(s).analyse(statement, current)
      const server = languageOf(s).server
      const first = info.parser.list?.tokens.find(
        (t) => t.type !== TokenType.Whitespace && t.type !== TokenType.Comment,
      )
      const leading = first === undefined ? '' : String(first.keyword ?? first.token).toUpperCase()
      const type = info.flags.queryType ?? leading
      const db = type === 'USE' || leading === 'USE' ? usedDatabase(statement) : ''
      return {
        type,
        returnsRows:
          type === 'SELECT'
            ? !info.flags.isExport
            : READS.has(type) || READ_MAINTENANCE.has(type) || MAINTENANCE.has(type) || type === 'CALL',
        pageable: appendsLimitClause(info, 0),
        effect: effectOf(type),
        standalone: false,
        switchesTo: db === '' ? null : { server, path: [{ kind: 'database', name: db }] },
        // ALTER, CREATE and DROP
        reloads: reload,
        // the one table (or view) a query selects from
        target:
          targetTable === '' || targetDb === '' || info.flags.join || info.flags.union
            ? null
            : {
                server,
                path: [
                  { kind: 'database', name: targetDb },
                  { kind: 'table', name: targetTable },
                ],
              },
      }
    },

    rewrite(statement, opts: RewriteOptions, s) {
      const d = dialect(s)
      // an offset goes with a limit
      if (opts.limit === undefined && opts.offset !== undefined && opts.offset !== 0) return null
      let text = statement
      if (opts.orderBy !== undefined && opts.orderBy.length > 0) {
        const [info] = d.analyse(text, sessionDatabase(s))
        // what the grid's sorting replaces the clause of: a plain SELECT from tables
        if (
          info.parser.errors.length > 0 ||
          info.flags.queryType !== 'SELECT' ||
          !info.flags.selectFrom ||
          info.flags.union ||
          info.flags.isExport ||
          info.flags.isAnalyse
        )
          return null
        const order = opts.orderBy
          .map((o) => `${quoteIdentifier(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`)
          .join(', ')
        const ordered = d.withOrderBy(info, order)
        if (ordered === null) return null
        text = ordered
      }
      if (opts.limit === undefined) return text
      const [info] = d.analyse(text, sessionDatabase(s))
      return d.appendsLimit(info, opts.limit) ? d.withLimit(info, opts.offset ?? 0, opts.limit) : null
    },

    async editableSource(_statement, columns: readonly ColumnMeta[]): Promise<ObjectRef | null> {
      // Editable only when every column comes from one and the same container. The key is not
      // looked up here: the MySQL grid decides per row, from the columns of the result itself.
      let source: ObjectRef | null = null
      let key = ''
      for (const column of columns) {
        if (column.source === null) return null
        const k = JSON.stringify([column.source.container.server, column.source.container.path])
        if (source === null) {
          source = column.source.container
          key = k
        } else if (k !== key) return null
      }
      return source
    },

    format: (text, s, opts = {}) =>
      dialect(s).format(text, opts.singleLine === true ? { singleLine: true } : {}),

    lint(text, s, opts = {}): LintMessage[] {
      const lines = getLines(text)
      const offsets = codePointOffsets(text)
      const at = (line: number, column: number): number => {
        const point = Math.min((lines[line] ?? 0) + column, offsets.length - 1)
        return offsets[Math.max(point, 0)] as number
      }
      return dialect(s)
        .lint(text, {
          editorType: opts.context ?? null,
          // the message and what it is near come apart again below, as text instead of HTML
          messages: { near: `%1$s${NEAR}%2$s`, tooLong: opts.messages?.tooLong ?? LINT_MSGIDS.tooLong },
        })
        .map((l) => {
          const cut = l.message.indexOf(NEAR)
          return {
            severity: l.severity,
            message: cut < 0 ? l.message : plain(l.message.slice(0, cut)),
            near: cut < 0 ? null : plain(l.message.slice(cut + 1)),
            from: at(l.fromLine, l.fromColumn),
            to: at(l.toLine, l.toColumn),
          }
        })
    },

    async compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string> {
      // every type of the family is told from its name, so the description of the container is enough
      const columns = new Map<string, MysqlFilterColumn>()
      for (const field of container.fields) {
        const name = field.path[0]
        if (field.path.length === 1 && name !== undefined)
          columns.set(name, { name, type: parseMysqlType(field.nativeType) })
      }
      const d = dialect(s)
      // `filter.raw` is a capability of every MySQL-family connection
      return (
        compileMysqlFilter(filter, columns, {
          quote: d.quoteLiteral,
          allowRaw: true,
          context: d.context,
          noBackslashEscapes: d.noBackslashEscapes,
        }) ?? 'TRUE'
      )
    },
  }
}
