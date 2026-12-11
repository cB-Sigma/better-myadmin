import type { ColumnMeta } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { backquote, quoteString } from '@bettermyadmin/sql-gen'
import {
  LINT_MSGIDS,
  createServerContext,
  formatSql,
  lintQuery,
  parseAnalyze,
  replaceClause,
  splitSql,
} from '@bettermyadmin/sql-lexer'
import { describe, expect, it } from 'vitest'
import {
  type MysqlLanguageSettings,
  appendsLimitClause,
  mysqlLanguage,
  mysqlParserContext,
  mysqlSqlLanguagePort,
  sessionDatabase,
  sessionLanguageDefaults,
} from '../src/language/index.ts'

const SERVERS: readonly MysqlLanguageSettings[] = [
  { versionInt: 80402, isMariaDb: false, sqlMode: '' },
  { versionInt: 50744, isMariaDb: false, sqlMode: 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES' },
  { versionInt: 80036, isMariaDb: false, sqlMode: 'ANSI_QUOTES' },
  { versionInt: 80402, isMariaDb: false, sqlMode: 'NO_BACKSLASH_ESCAPES' },
  { versionInt: 101108, isMariaDb: true, sqlMode: '' },
  { versionInt: 110402, isMariaDb: true, sqlMode: 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES' },
]

const STATEMENTS: readonly string[] = [
  'SELECT * FROM t',
  'SELECT 1',
  'select a, b from `shop`.`orders` where a > 1 order by b desc',
  'SELECT * FROM t LIMIT 3',
  'SELECT * FROM t LIMIT 10, 5',
  "SELECT * FROM t INTO OUTFILE '/tmp/x'",
  'SELECT * FROM t PROCEDURE ANALYSE()',
  'SELECT * FROM (SELECT 1 AS a) x',
  'SELECT a FROM t1 UNION SELECT a FROM t2',
  'SELECT DISTINCT a FROM t GROUP BY a HAVING COUNT(*) > 1',
  'SELECT COUNT(*) FROM t',
  'SELECT "a" FROM "t"',
  "SELECT 'it\\'s', 'a''b' FROM t",
  "SELECT 'é😀' FROM t -- trailing",
  '/*!50000 SELECT * FROM t */',
  'SELECT /*!80000 SQL_NO_CACHE */ * FROM t',
  '/*M!100100 SELECT * FROM t */',
  'SELECT * FROM t /*M! WHERE a = 1 */',
  '/* leading */ SELECT * FROM t # hash',
  'WITH c AS (SELECT 1 AS a) SELECT * FROM c',
  'TABLE t',
  'SHOW TABLES',
  'SHOW CREATE TABLE `t`',
  'DESC t',
  'EXPLAIN SELECT * FROM t',
  'INSERT INTO t (a) VALUES (1) RETURNING a',
  'INSERT INTO t VALUES (1), (2)',
  'REPLACE INTO t VALUES (1)',
  'UPDATE t SET a = 1 WHERE b = 2',
  'DELETE FROM t WHERE a = 1',
  "LOAD DATA INFILE '/x' INTO TABLE t",
  'TRUNCATE TABLE t',
  'CREATE TABLE a (b int, c varchar(10))',
  'CREATE TABLE t (lateral int, returning int, window int, rank int)',
  'CREATE DATABASE d',
  'CREATE OR REPLACE VIEW v AS SELECT 1',
  'ALTER TABLE a ADD COLUMN c int',
  'DROP TABLE a',
  'DROP DATABASE d',
  'RENAME TABLE a TO b',
  'ANALYZE TABLE t',
  'CHECK TABLE t',
  'CHECKSUM TABLE t',
  'OPTIMIZE TABLE t',
  'REPAIR TABLE t',
  'CALL p(1)',
  'SET @a = 1',
  "SET NAMES 'utf8mb4'",
  'USE `other`',
  'USE other;',
  'KILL 12',
  'BEGIN',
  'COMMIT',
  'FLUSH PRIVILEGES',
  "GRANT ALL ON *.* TO 'a'@'%'",
  'LOCK TABLES t READ',
  'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
  'SELEC 1',
  'SELECT FROM',
  'SELECT * FROM t WHERE (',
  '',
]

const SCRIPTS: readonly string[] = [
  'SELECT 1; SELECT 2',
  'SELECT 1;\n  /*!50000 SELECT 2 */;\n',
  "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT ';'; END$$\nDELIMITER ;\nSELECT 3;",
  'DELIMITER //\nCREATE TRIGGER g BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END//\nSELECT 1//\nDELIMITER ;\nSELECT 2',
  "USE `other`; select 'é😀; x' from t -- c; not a statement\n; /*M!100100 SELECT 3 */; SELECT 1 # c\n",
  'INSERT INTO t VALUES (\'a;b\', "c;d", `e;f`);\n\n-- only a comment\nSELECT 1;',
  '/* a; b */ SELECT 1; /*! SELECT 2 */;',
  'SELECT 1',
  ';;;',
  '',
]

const session = (settings: MysqlLanguageSettings, db: string | null = 'shop'): Session =>
  ({
    identity: {
      flavor: settings.isMariaDb ? 'mariadb' : 'mysql',
      version: String(settings.versionInt),
      versionInt: settings.versionInt,
      comment: '',
    },
    scope: db === null ? { level: 'server' } : { level: 'namespace', path: [{ kind: 'database', name: db }] },
  }) as unknown as Session

const name = (s: MysqlLanguageSettings) =>
  `${s.isMariaDb ? 'MariaDB' : 'MySQL'} ${s.versionInt} [${s.sqlMode}]`

/** A parse result without its object identity: what callers read from it. */
const shape = (r: ReturnType<typeof parseAnalyze>) => ({
  flags: r[0].flags,
  selectTables: r[0].selectTables,
  selectExpressions: r[0].selectExpressions,
  errors: r[0].parser.errors.map((e) => e.message),
  parsed: r[0].statement !== null,
  db: r[1],
  table: r[2],
  reload: r[3],
})

describe('the dialect returns what the direct calls return', () => {
  for (const settings of SERVERS) {
    const dialect = mysqlLanguage(settings)
    const context = createServerContext(settings.versionInt, settings.isMariaDb, settings.sqlMode)

    describe(name(settings), () => {
      it('analyses statements', () => {
        for (const sql of STATEMENTS) {
          expect(shape(dialect.analyse(sql, 'shop')), sql).toEqual(
            shape(parseAnalyze(sql, 'shop', true, { context })),
          )
        }
      })

      it('adds the LIMIT clause where the query pipeline does', () => {
        let appended = 0
        for (const sql of STATEMENTS) {
          const [info] = parseAnalyze(sql, 'shop', true, { context })
          for (const maxRows of [25, 'all'] as const) {
            // apps/server/src/query/pipeline.ts: isAppendLimitClause
            const expected =
              info.parser.errors.length === 0 &&
              maxRows !== 'all' &&
              !info.flags.isExport &&
              !info.flags.isAnalyse &&
              (info.flags.selectFrom || info.flags.isSubQuery) &&
              !info.flags.limit
            expect(dialect.appendsLimit(dialect.analyse(sql, 'shop')[0], maxRows), sql).toBe(expected)
          }
          if (info.statement === null || info.parser.list === null) {
            expect(dialect.withLimit(dialect.analyse(sql, 'shop')[0], 50, 25), sql).toBeNull()
            continue
          }
          expect(dialect.withLimit(dialect.analyse(sql, 'shop')[0], 50, 25), sql).toBe(
            replaceClause(info.statement, info.parser.list, 'LIMIT 50, 25'),
          )
          if (appendsLimitClause(info, 25)) appended++
        }
        expect(appended).toBeGreaterThan(5)
      })

      it('formats', () => {
        for (const sql of STATEMENTS) {
          expect(dialect.format(sql), sql).toBe(formatSql(sql, { context }))
          expect(dialect.format(sql, { singleLine: true }), sql).toBe(
            formatSql(sql, { singleLine: true, context }),
          )
        }
      })

      it('lints, with the editor type and the translated messages', () => {
        const messages = { near: '%1$s (bei <code>%2$s</code>)', tooLong: 'zu lang' }
        for (const sql of [...STATEMENTS, ...SCRIPTS]) {
          expect(dialect.lint(sql), sql).toEqual(lintQuery(sql, null, { context }))
          expect(dialect.lint(sql, { messages }), sql).toEqual(lintQuery(sql, null, { context, messages }))
          for (const editorType of ['routine', 'trigger', 'event', 'unknown']) {
            expect(dialect.lint(sql, { editorType, messages: LINT_MSGIDS }), sql).toEqual(
              lintQuery(sql, editorType, { context, messages: LINT_MSGIDS }),
            )
          }
        }
        const long = `SELECT '${'x'.repeat(10001)}'`
        expect(dialect.lint(long, { messages })).toEqual(lintQuery(long, null, { context, messages }))
      })

      it('splits scripts, obeying DELIMITER', () => {
        for (const script of SCRIPTS) {
          expect(dialect.split(script), script).toEqual(splitSql(script))
          expect(dialect.split(script, {}), script).toEqual(splitSql(script, {}))
          expect(dialect.split(script, { delimiter: '$$' }), script).toEqual(
            splitSql(script, { delimiter: '$$' }),
          )
        }
      })

      it('quotes', () => {
        const noBackslashEscapes = /\bNO_BACKSLASH_ESCAPES\b/i.test(settings.sqlMode)
        expect(dialect.noBackslashEscapes).toBe(noBackslashEscapes)
        for (const v of ['', '*', 'a', 'a`b', 'a.b', 'weird name', "it's", 'a\\b', 'é😀', 'a\nb\0c"d']) {
          expect(dialect.quoteIdentifier(v), v).toBe(backquote(v))
          expect(dialect.quoteLiteral(v), v).toBe(quoteString(v, { noBackslashEscapes }))
        }
      })
    })
  }

  it('reads SQL differently per sql_mode and flavour', () => {
    const plain = mysqlLanguage({ versionInt: 80402, isMariaDb: false, sqlMode: '' })
    const ansi = mysqlLanguage({ versionInt: 80402, isMariaDb: false, sqlMode: 'ANSI_QUOTES' })
    const old = mysqlLanguage({ versionInt: 50744, isMariaDb: false, sqlMode: '' })
    // RANK is a keyword from MySQL 8.0
    expect(plain.format('CREATE TABLE t (rank int)', { singleLine: true })).toBe('CREATE TABLE t(RANK INT)')
    expect(old.format('CREATE TABLE t (rank int)', { singleLine: true })).toBe('CREATE TABLE t(rank INT)')
    expect(ansi.context).not.toBe(plain.context)
    expect(plain.quoteLiteral('a\\b')).toBe("'a\\\\b'")
    expect(
      mysqlLanguage({ versionInt: 80402, isMariaDb: false, sqlMode: 'no_backslash_escapes' }).quoteLiteral(
        'a\\b',
      ),
    ).toBe("'a\\b'")
  })

  it('keeps one parser context per version, flavour and sql_mode', () => {
    const a = mysqlParserContext({ versionInt: 80402, isMariaDb: false, sqlMode: '' })
    expect(mysqlParserContext({ versionInt: 80402, isMariaDb: false, sqlMode: '' })).toBe(a)
    expect(mysqlParserContext({ versionInt: 80402, isMariaDb: true, sqlMode: '' })).not.toBe(a)
    expect(mysqlParserContext({ versionInt: 80402, isMariaDb: false, sqlMode: 'ANSI_QUOTES' })).not.toBe(a)
    expect(mysqlParserContext({ versionInt: 50744, isMariaDb: false, sqlMode: '' })).not.toBe(a)
  })
})

describe('SqlLanguagePort', () => {
  const settings = SERVERS[0] as MysqlLanguageSettings
  const s = session(settings)
  const port = mysqlSqlLanguagePort()

  it('takes version and flavour from the session', () => {
    expect(sessionLanguageDefaults(session(SERVERS[4] as MysqlLanguageSettings))).toEqual({
      versionInt: 101108,
      isMariaDb: true,
      sqlMode: '',
      server: 0,
    })
    expect(sessionDatabase(s)).toBe('shop')
    expect(sessionDatabase(session(settings, null))).toBe('')
  })

  it('quotes and qualifies', () => {
    expect(port.quoteIdentifier('a`b')).toBe('`a``b`')
    expect(port.quoteLiteral("it's\\", s)).toBe("'it\\'s\\\\'")
    const strict = mysqlSqlLanguagePort((x) => ({
      ...sessionLanguageDefaults(x),
      sqlMode: 'NO_BACKSLASH_ESCAPES',
    }))
    expect(strict.quoteLiteral("it's\\", s)).toBe("'it''s\\'")
    expect(
      port.qualify({
        server: 1,
        path: [
          { kind: 'database', name: 'shop' },
          { kind: 'table', name: 'order`s' },
        ],
      }),
    ).toBe('`shop`.`order``s`')
  })

  it('splits into the statements of the splitter, each at its place in the script', () => {
    for (const cfg of SERVERS) {
      for (const script of SCRIPTS) {
        const parts = port.split(script, session(cfg))
        expect(
          parts.map((p) => p.text),
          script,
        ).toEqual(splitSql(script))
        let last = 0
        for (const p of parts) {
          expect(script.slice(p.start, p.end), script).toBe(p.text)
          expect(p.start).toBeGreaterThanOrEqual(last)
          last = p.end
        }
      }
    }
    expect(port.split(SCRIPTS[2] as string, s)).toEqual([
      { text: "CREATE PROCEDURE p() BEGIN SELECT ';'; END", start: 13, end: 55 },
      { text: 'SELECT 3', start: 70, end: 78 },
    ])
  })

  it('classifies statements', () => {
    const of = (sql: string) => port.classify(sql, s)
    expect(of('SELECT * FROM t')).toEqual({
      type: 'SELECT',
      returnsRows: true,
      pageable: true,
      effect: 'read',
      standalone: false,
      switchesTo: null,
    })
    expect(of('SELECT 1').pageable).toBe(false)
    expect(of('SELECT * FROM t LIMIT 3').pageable).toBe(false)
    expect(of("SELECT * FROM t INTO OUTFILE '/x'")).toMatchObject({ returnsRows: false, pageable: false })
    expect(of('SELEC 1').pageable).toBe(false)
    expect(of('SHOW TABLES')).toMatchObject({ type: 'SHOW', returnsRows: true, effect: 'read' })
    expect(of('DESC t')).toMatchObject({ type: 'EXPLAIN', returnsRows: true, effect: 'read' })
    expect(of('WITH c AS (SELECT 1) SELECT * FROM c')).toMatchObject({ type: 'WITH', returnsRows: true })
    expect(of('INSERT INTO t VALUES (1)')).toMatchObject({
      type: 'INSERT',
      returnsRows: false,
      effect: 'data',
    })
    expect(of('TRUNCATE t').effect).toBe('data')
    expect(of('CREATE TABLE a (b int)')).toMatchObject({ type: 'CREATE', effect: 'structure' })
    expect(of('RENAME TABLE a TO b').effect).toBe('structure')
    expect(of('ANALYZE TABLE t')).toMatchObject({ returnsRows: true, effect: 'other' })
    expect(of('SET @a = 1').effect).toBe('session')
    expect(of('FLUSH PRIVILEGES')).toMatchObject({ type: 'FLUSH', returnsRows: false, effect: 'other' })
    expect(of('')).toMatchObject({ type: '', returnsRows: false, effect: 'other' })
    expect(of('/* c */ use `other`;')).toMatchObject({ type: 'USE', effect: 'session', switchesTo: null })
    expect(of('USE `other`;').switchesTo).toEqual({ server: 0, path: [{ kind: 'database', name: 'other' }] })
    const third = mysqlSqlLanguagePort((x) => ({ ...sessionLanguageDefaults(x), server: 3 }))
    expect(third.classify('use other', s).switchesTo).toEqual({
      server: 3,
      path: [{ kind: 'database', name: 'other' }],
    })
  })

  it('agrees with the parser on type and paging for the whole corpus', () => {
    for (const cfg of SERVERS) {
      const context = createServerContext(cfg.versionInt, cfg.isMariaDb, cfg.sqlMode)
      const p = mysqlSqlLanguagePort((x) => ({ ...sessionLanguageDefaults(x), sqlMode: cfg.sqlMode }))
      for (const sql of STATEMENTS) {
        const [info] = parseAnalyze(sql, 'shop', true, { context })
        const got = p.classify(sql, session(cfg))
        if (info.flags.queryType !== null) expect(got.type, sql).toBe(info.flags.queryType)
        expect(got.pageable, sql).toBe(appendsLimitClause(info, 25))
        expect(p.paginate(sql, { offset: 50, limit: 25 }, session(cfg)), sql).toBe(
          appendsLimitClause(info, 25) && info.statement !== null && info.parser.list !== null
            ? replaceClause(info.statement, info.parser.list, 'LIMIT 50, 25')
            : null,
        )
      }
    }
  })

  it('pages with the LIMIT clause of the pipeline', () => {
    expect(port.paginate('SELECT * FROM t ORDER BY a', { offset: 50, limit: 25 }, s)).toBe(
      'SELECT * FROM t ORDER BY a LIMIT 50, 25',
    )
    expect(port.paginate('SELECT * FROM t LIMIT 3', { offset: 0, limit: 25 }, s)).toBeNull()
    expect(port.paginate('SHOW TABLES', { offset: 0, limit: 25 }, s)).toBeNull()
  })

  it('formats like the formatter without a context', () => {
    for (const sql of STATEMENTS) expect(port.format(sql), sql).toBe(formatSql(sql))
  })

  it('lints with offsets into the text', () => {
    const text = "SELECT 'é😀' FROM;\nSELEC 1"
    const direct = lintQuery(text, null, { context: mysqlParserContext(settings) })
    const lints = port.lint(text, s)
    expect(lints.map((l) => [l.severity, l.message])).toEqual(direct.map((l) => [l.severity, l.message]))
    expect(lints.map((l) => text.slice(l.from, l.to))).toEqual([';', 'SELEC', '1'])
    expect(port.lint('SELECT 1', s)).toEqual([])
    const lines = (t: string, at: number) => {
      const before = Array.from(t.slice(0, at))
      const line = before.filter((c) => c === '\n').length
      return [line, before.length - (before.lastIndexOf('\n') + 1)]
    }
    for (const sql of [...STATEMENTS, ...SCRIPTS]) {
      const want = lintQuery(sql, null, { context: mysqlParserContext(settings) })
      const got = port.lint(sql, s)
      expect(got.length, sql).toBe(want.length)
      got.forEach((l, i) => {
        const w = want[i] as (typeof want)[number]
        expect(lines(sql, l.from), sql).toEqual([w.fromLine, w.fromColumn])
        expect(l.to, sql).toBeGreaterThanOrEqual(l.from)
      })
    }
  })

  it('names the one container every column comes from', () => {
    const orders = {
      server: 1,
      path: [
        { kind: 'database', name: 'shop' },
        { kind: 'table', name: 'orders' },
      ],
    }
    const items = {
      server: 1,
      path: [
        { kind: 'database', name: 'shop' },
        { kind: 'table', name: 'items' },
      ],
    }
    const column = (source: ColumnMeta['source']): ColumnMeta => ({
      name: 'c',
      nativeType: 'int',
      rep: 'text' as ColumnMeta['rep'],
      nullable: null,
      source,
    })
    const a = column({ container: orders, field: 'id' })
    const b = column({ container: { ...orders, path: [...orders.path] }, field: 'total' })
    expect(port.editableSource('SELECT id, total FROM orders', [a, b], s)).toEqual(orders)
    expect(port.editableSource('', [a, column({ container: items, field: 'id' })], s)).toBeNull()
    expect(port.editableSource('', [a, column(null)], s)).toBeNull()
    expect(port.editableSource('', [], s)).toBeNull()
  })

  it('does not compile filters before the type catalogue exists', () => {
    expect(() => port.compileFilter({ and: [] }, {} as never)).toThrow(/type catalogue/)
  })
})
