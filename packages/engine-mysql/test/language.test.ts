import type { ColumnMeta } from '@bettermyadmin/engine-api'
import type { Catalog, Session } from '@bettermyadmin/engine-api/server'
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

const session = (settings: MysqlLanguageSettings, db: string | null = 'shop', server = 0): Session =>
  ({
    server: { index: server, engine: 'mysql' },
    settings: { sqlMode: settings.sqlMode },
    transaction: null,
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

  it('takes version, flavour, sql_mode and server from the session', () => {
    expect(sessionLanguageDefaults(session(SERVERS[4] as MysqlLanguageSettings))).toEqual({
      versionInt: 101108,
      isMariaDb: true,
      sqlMode: '',
      server: 0,
    })
    expect(sessionLanguageDefaults(session(SERVERS[5] as MysqlLanguageSettings, 'shop', 2))).toEqual({
      versionInt: 110402,
      isMariaDb: true,
      sqlMode: 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES',
      server: 2,
    })
    const bare = { ...session(settings), settings: {} } as Session
    expect(sessionLanguageDefaults(bare).sqlMode).toBe('')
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

  it('leaves out what is comments alone, and keeps a comment the server executes', () => {
    const texts = (script: string) => port.split(script, s).map((p) => p.text)
    expect(texts('-- nothing\n/* at all */\n# here\n')).toEqual([])
    expect(texts('SELECT 1; -- done\n')).toEqual(['SELECT 1'])
    expect(texts('/* first */ SELECT 1; /* between */ ; SELECT 2 # last')).toEqual([
      '/* first */ SELECT 1',
      'SELECT 2 # last',
    ])
    expect(texts('/*!50503 SET NAMES utf8mb4 */; /*M!100100 SELECT 1 */; /*+ hint */')).toEqual([
      '/*!50503 SET NAMES utf8mb4 */',
      '/*M!100100 SELECT 1 */',
      '/*+ hint */',
    ])
    // `--` is a comment only before white space
    expect(texts('--1')).toEqual(['--1'])
    const script = '/* a */;\nSELECT 2'
    const [only] = port.split(script, s)
    expect(script.slice(only?.start, only?.end)).toBe('SELECT 2')
  })

  it('reads the database of a USE with a long run of semicolons in linear time', () => {
    const name = `a${';'.repeat(100_000)}b`
    const start = performance.now()
    const info = port.classify(`USE ${name};;`, s)
    expect(performance.now() - start).toBeLessThan(1000)
    expect(info.switchesTo).toEqual({ server: 0, path: [{ kind: 'database', name }] })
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
      reloads: false,
      target: {
        server: 0,
        path: [
          { kind: 'database', name: 'shop' },
          { kind: 'table', name: 't' },
        ],
      },
    })
    expect(of('SELECT * FROM `other`.`o`').target).toEqual({
      server: 0,
      path: [
        { kind: 'database', name: 'other' },
        { kind: 'table', name: 'o' },
      ],
    })
    expect(of('SELECT * FROM a JOIN b ON a.x = b.x').target).toBeNull()
    expect(port.classify('SELECT * FROM t', session(settings, null)).target).toBeNull()
    expect(of('SELECT 1')).toMatchObject({ target: null, reloads: false })
    expect(of('CREATE TABLE a (b int)').reloads).toBe(true)
    expect(of('ALTER TABLE a ADD c int').reloads).toBe(true)
    expect(of('DROP TABLE a').reloads).toBe(true)
    expect(of('INSERT INTO t VALUES (1)').reloads).toBe(false)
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
    expect(port.classify('use other', session(settings, 'shop', 2)).switchesTo).toEqual({
      server: 2,
      path: [{ kind: 'database', name: 'other' }],
    })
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
        expect(p.rewrite(sql, { offset: 50, limit: 25 }, session(cfg)), sql).toBe(
          appendsLimitClause(info, 25) && info.statement !== null && info.parser.list !== null
            ? replaceClause(info.statement, info.parser.list, 'LIMIT 50, 25')
            : null,
        )
      }
    }
  })

  it('pages with the LIMIT clause of the pipeline', () => {
    expect(port.rewrite('SELECT * FROM t ORDER BY a', { offset: 50, limit: 25 }, s)).toBe(
      'SELECT * FROM t ORDER BY a LIMIT 50, 25',
    )
    expect(port.rewrite('SELECT * FROM t', { limit: 25 }, s)).toBe('SELECT * FROM t LIMIT 0, 25')
    expect(port.rewrite('SELECT * FROM t LIMIT 3', { offset: 0, limit: 25 }, s)).toBeNull()
    expect(port.rewrite('SHOW TABLES', { offset: 0, limit: 25 }, s)).toBeNull()
  })

  it('rewrites the order, alone and with a limit', () => {
    const by = [
      { column: 'a', dir: 'desc' },
      { column: 'b`c', dir: 'asc' },
    ] as const
    expect(port.rewrite('SELECT * FROM t', { orderBy: by }, s)).toBe(
      'SELECT * FROM t ORDER BY `a` DESC, `b``c` ASC',
    )
    expect(port.rewrite('SELECT * FROM t WHERE x = 1 ORDER BY z LIMIT 3', { orderBy: by }, s)).toBe(
      'SELECT * FROM t WHERE x = 1 ORDER BY `a` DESC, `b``c` ASC LIMIT 3',
    )
    expect(port.rewrite('SELECT * FROM t ORDER BY z', { orderBy: by, limit: 25, offset: 50 }, s)).toBe(
      'SELECT * FROM t ORDER BY `a` DESC, `b``c` ASC LIMIT 50, 25',
    )
    // an order cannot be put on what is not a plain SELECT from tables
    expect(port.rewrite('SHOW TABLES', { orderBy: by }, s)).toBeNull()
    expect(port.rewrite('SELECT 1', { orderBy: by }, s)).toBeNull()
    expect(port.rewrite('SELECT a FROM t1 UNION SELECT a FROM t2', { orderBy: by }, s)).toBeNull()
    expect(port.rewrite('SELEC * FROM t', { orderBy: by }, s)).toBeNull()
    // the statement's own limit stands in the way of a second one
    expect(port.rewrite('SELECT * FROM t LIMIT 3', { orderBy: by, limit: 25 }, s)).toBeNull()
  })

  it('returns the statement when nothing is to be rewritten, and null for an offset without a limit', () => {
    expect(port.rewrite('SHOW TABLES', {}, s)).toBe('SHOW TABLES')
    expect(port.rewrite('SELECT * FROM t', { offset: 0, orderBy: [] }, s)).toBe('SELECT * FROM t')
    expect(port.rewrite('SELECT * FROM t', { offset: 5 }, s)).toBeNull()
  })

  it('formats with the parser context of the session', () => {
    for (const cfg of SERVERS) {
      const context = mysqlParserContext(cfg)
      for (const sql of STATEMENTS) {
        expect(port.format?.(sql, session(cfg)), sql).toBe(formatSql(sql, { context }))
        expect(port.format?.(sql, session(cfg), { singleLine: true }), sql).toBe(
          formatSql(sql, { singleLine: true, context }),
        )
      }
    }
  })

  it('lints with offsets into the text, the message and what it is near as plain text', () => {
    const text = "SELECT 'é😀' FROM;\nSELEC 1"
    const messages = { near: '%1$s\u0001%2$s', tooLong: LINT_MSGIDS.tooLong }
    const direct = lintQuery(text, null, { context: mysqlParserContext(settings), messages })
    const lints = port.lint?.(text, s) ?? []
    expect(lints.map((l) => [l.severity, `${l.message}\u0001${l.near}`])).toEqual(
      direct.map((l) => [l.severity, l.message.replaceAll('&lt;', '<').replaceAll('&gt;', '>')]),
    )
    expect(lints.map((l) => text.slice(l.from, l.to))).toEqual([';', 'SELEC', '1'])
    expect(lints.map((l) => l.near)).toEqual([';', 'SELEC', '1'])
    for (const l of lints) {
      expect(l.message).not.toMatch(/<code>|&lt;|&amp;/)
      expect(l.message).not.toContain('\u0001')
    }
    expect(port.lint?.('SELECT 1', s)).toEqual([])
    expect(port.lint?.('SELECT <\'a&b"', s)?.[0]).toMatchObject({
      message: "Ending quote ' was expected.",
      near: '',
    })
    const lines = (t: string, at: number) => {
      const before = Array.from(t.slice(0, at))
      const line = before.filter((c) => c === '\n').length
      return [line, before.length - (before.lastIndexOf('\n') + 1)]
    }
    for (const sql of [...STATEMENTS, ...SCRIPTS]) {
      const want = lintQuery(sql, null, { context: mysqlParserContext(settings) })
      const got = port.lint?.(sql, s) ?? []
      expect(got.length, sql).toBe(want.length)
      got.forEach((l, i) => {
        const w = want[i] as (typeof want)[number]
        expect(lines(sql, l.from), sql).toEqual([w.fromLine, w.fromColumn])
        expect(l.to, sql).toBeGreaterThanOrEqual(l.from)
      })
    }
  })

  it('lints a routine body in its context and translates the too-long message', () => {
    const body = 'BEGIN SELECT 1; END'
    expect(port.lint?.(body, s, { context: 'routine' })).toEqual(
      lintQuery(body, 'routine', { context: mysqlParserContext(settings) }).map((l) => l.message),
    )
    const long = `SELECT '${'x'.repeat(10001)}'`
    expect(port.lint?.(long, s, { messages: { tooLong: 'Zu lang.' } })).toEqual([
      { severity: 'warning', message: 'Zu lang.', near: null, from: 0, to: 0 },
    ])
    expect(port.lint?.(long, s)?.[0]?.message).toBe(LINT_MSGIDS.tooLong)
  })

  it('splits from the delimiter the script starts with', () => {
    expect(port.split('SELECT 1; SELECT 2 $$ SELECT 3', s, { delimiter: '$$' }).map((p) => p.text)).toEqual(
      splitSql('SELECT 1; SELECT 2 $$ SELECT 3', { delimiter: '$$' }),
    )
  })

  it('quotes any name as one identifier and refuses an empty one', () => {
    expect(port.quoteIdentifier('*')).toBe('`*`')
    expect(() => port.quoteIdentifier('')).toThrow(RangeError)
    expect(port.qualify({ server: 0, path: [{ kind: 'database', name: '*' }] })).toBe('`*`')
  })

  it('names the one container every column comes from', async () => {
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
    const catalog = {} as Catalog
    expect(await port.editableSource('SELECT id, total FROM orders', [a, b], s, catalog)).toEqual(orders)
    expect(
      await port.editableSource('', [a, column({ container: items, field: 'id' })], s, catalog),
    ).toBeNull()
    expect(await port.editableSource('', [a, column(null)], s, catalog)).toBeNull()
    expect(await port.editableSource('', [], s, catalog)).toBeNull()
  })

  it('compiles a filter from the description of the container, with the quoting of the session', async () => {
    const container = {
      fields: [
        { path: ['id'], nativeType: 'int unsigned' },
        { path: ['name'], nativeType: 'varchar(40)' },
      ],
    } as never
    const filter = {
      and: [
        { field: ['id'], op: 'in', values: ['1', '2'] },
        { field: ['name'], op: 'eq', value: "it's \\" },
      ],
    }
    const ansi = session(SERVERS[3] as MysqlLanguageSettings)
    expect(await port.compileFilter(filter, container, s)).toBe("(`id` IN (1, 2) AND `name` = 'it\\'s \\\\')")
    expect(await port.compileFilter(filter, container, ansi)).toBe("(`id` IN (1, 2) AND `name` = 'it''s \\')")
    expect(await port.compileFilter({ and: [] }, container, s)).toBe('TRUE')
    expect(await port.compileFilter({ raw: { language: 'sql:mysql', text: 'id > 1' } }, container, s)).toBe(
      '(id > 1\n)',
    )
    await expect(port.compileFilter({ field: ['nope'], op: 'isNull' }, container, s)).rejects.toThrow(
      /no column/,
    )
  })
})
