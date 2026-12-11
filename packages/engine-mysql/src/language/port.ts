import type { ColumnMeta, ContainerDescription, Filter, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  LintMessage,
  Session,
  SplitStatement,
  SqlLanguagePort,
  StatementInfo,
} from '@bettermyadmin/engine-api/server'
import { unQuote } from '@bettermyadmin/mysql-types'
import { TokenType, getLines } from '@bettermyadmin/sql-lexer'
import {
  type MysqlLanguage,
  type MysqlLanguageSettings,
  appendsLimitClause,
  mysqlLanguage,
} from './dialect.ts'

/** What the port needs to know about a session beyond its identity. */
export interface MysqlSessionLanguage extends MysqlLanguageSettings {
  /** The index of the configured server, for the references the port returns. */
  server: number
}

/**
 * The settings a session's identity gives: version and flavour. The sql_mode and the server index
 * are not part of a `Session`; a caller that knows them passes its own function.
 */
export function sessionLanguageDefaults(s: Session): MysqlSessionLanguage {
  return {
    versionInt: s.identity.versionInt,
    isMariaDb: s.identity.flavor === 'mariadb',
    sqlMode: '',
    server: 0,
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
  return unQuote((m[1] ?? '').trim().replace(/^;+|;+$/g, ''))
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

/**
 * `SqlLanguagePort` over the dialect. `languageOf` supplies what a session does not carry
 * (sql_mode, server index); by default only version and flavour are used.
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
  // Quoting an identifier does not depend on the server.
  const anyDialect = mysqlLanguage({ versionInt: 0, isMariaDb: false, sqlMode: '' })

  return {
    quoteIdentifier: (name) => anyDialect.quoteIdentifier(name),
    quoteLiteral: (value, s) => dialect(s).quoteLiteral(value),
    qualify: (ref) => ref.path.map((segment) => anyDialect.quoteIdentifier(segment.name)).join('.'),

    split(text, s): SplitStatement[] {
      // The splitter returns trimmed statements in order; each is located again in the script.
      const out: SplitStatement[] = []
      let cursor = 0
      for (const statement of dialect(s).split(text)) {
        const found = text.indexOf(statement, cursor)
        const start = found < 0 ? cursor : found
        const end = found < 0 ? cursor : found + statement.length
        out.push({ text: statement, start, end })
        cursor = end
      }
      return out
    },

    classify(statement, s): StatementInfo {
      const [info] = dialect(s).analyse(statement, sessionDatabase(s))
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
        switchesTo:
          db === '' ? null : { server: languageOf(s).server, path: [{ kind: 'database', name: db }] },
      }
    },

    paginate(statement, page, s) {
      const d = dialect(s)
      const [info] = d.analyse(statement, sessionDatabase(s))
      return d.appendsLimit(info, page.limit) ? d.withLimit(info, page.offset, page.limit) : null
    },

    editableSource(_statement, columns: ColumnMeta[]): ObjectRef | null {
      // Editable only when every column comes from one and the same container.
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

    format: (text) => anyDialect.format(text),

    lint(text, s): LintMessage[] {
      const lines = getLines(text)
      const offsets = codePointOffsets(text)
      const at = (line: number, column: number): number => {
        const point = Math.min((lines[line] ?? 0) + column, offsets.length - 1)
        return offsets[Math.max(point, 0)] as number
      }
      return dialect(s)
        .lint(text)
        .map((l) => ({
          severity: l.severity,
          message: l.message,
          from: at(l.fromLine, l.fromColumn),
          to: at(l.toLine, l.toColumn),
        }))
    },

    compileFilter(_filter: Filter, _container: ContainerDescription): string {
      // The operators of a filter are those of the type catalogue, which this engine does not have yet.
      throw new Error('mysql: compileFilter needs the type catalogue')
    },
  }
}
