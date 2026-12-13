import { CompletionContext } from '@codemirror/autocomplete'
import { MySQL } from '@codemirror/lang-sql'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { MYSQL_LANGUAGE, editorLanguageOf, queryLanguagesOf } from '../../../lib/engine/language.ts'
import { highlightSql } from './highlight.ts'
import { editorDialectNow, loadEditorDialect, mysql } from './language.ts'

describe('the editor language of a server', () => {
  const pg = { id: 'sql:postgresql', label: 'SQL', editor: 'sql-postgresql' }

  it('is MySQL unless the scope declares languages', () => {
    expect(editorLanguageOf(undefined)).toBe('sql-mysql')
    expect(editorLanguageOf({})).toBe('sql-mysql')
    expect(editorLanguageOf({ neutral: { languages: [] } })).toBe('sql-mysql')
    expect(queryLanguagesOf({})).toEqual([MYSQL_LANGUAGE])
  })

  it('follows the languages the scope declares, the first being the default', () => {
    expect(editorLanguageOf({ neutral: { languages: [pg] } })).toBe('sql-postgresql')
    expect(queryLanguagesOf({ neutral: { languages: [pg] } })).toEqual([pg])
    expect(
      editorLanguageOf({
        neutral: {
          languages: [
            { id: 'mongodb:shell', label: 'Shell', editor: 'javascript' },
            { id: 'mongodb:json', label: 'JSON', editor: 'json' },
          ],
        },
      }),
    ).toBe('javascript')
  })

  it('edits a language whose editor pack this build lacks as plain SQL', () => {
    expect(editorLanguageOf({ neutral: { languages: [{ id: 'x:y', label: 'Y', editor: 'y-lang' }] } })).toBe(
      'sql-mysql',
    )
  })
})

describe('editor dialects', () => {
  it('T-SQL loads on demand and writes names in brackets', async () => {
    expect(
      editorLanguageOf({
        neutral: { languages: [{ id: 'sql:mssql', label: 'T-SQL', editor: 'sql-mssql' }] },
      }),
    ).toBe('sql-mssql')
    const tsql = await loadEditorDialect('sql-mssql')
    expect(tsql?.quoteIdentifier('order]s')).toBe('[order]]s]')
    expect(tsql?.qualifiedNames).toBe(true)
    expect(tsql?.extensions).toBeDefined()
  })

  it('SQLite loads on demand, writes names in double quotes and keeps a trigger whole', async () => {
    expect(
      editorLanguageOf({
        neutral: { languages: [{ id: 'sql:sqlite', label: 'SQL', editor: 'sql-sqlite' }] },
      }),
    ).toBe('sql-sqlite')
    const sqlite = await loadEditorDialect('sql-sqlite')
    expect(sqlite?.quoteIdentifier('we"ird')).toBe('"we""ird"')
    const text = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; SELECT 2; END;\nSELECT 3'
    expect(sqlite?.statements?.(text).map((s) => text.slice(s.from, s.to))).toEqual([
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; SELECT 2; END',
      'SELECT 3',
    ])
  })

  it('SQLite is highlighted with its own keywords, the types people declare and its functions', async () => {
    const sqlite = await loadEditorDialect('sql-sqlite')
    if (sqlite === null) throw new Error('no dialect')
    const cls = (word: string, text = `${word} `) =>
      highlightSql(text, sqlite).find((s) => s.text === word)?.cls
    for (const word of ['SELECT', 'PRAGMA', 'ATTACH', 'VACUUM', 'RETURNING', 'WITHOUT', 'AUTOINCREMENT'])
      expect(cls(word), word).toBe('cm-keyword')
    for (const word of ['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC', 'ANY'])
      expect(cls(word), word).toBe('cm-builtin')
    // functions are completed as the dialect's built-in words, and are no keywords
    const builtin = (sqlite.dialect.spec.builtin ?? '').split(' ')
    for (const word of ['typeof', 'json_extract', 'unixepoch', 'group_concat', 'pragma_table_info']) {
      expect(builtin, word).toContain(word)
      expect(cls(word), word).not.toBe('cm-keyword')
    }
    expect(builtin).not.toContain('tables')
    // the commands of the sqlite3 shell are no SQL
    expect(cls('tables')).not.toBe('cm-keyword')
    expect(cls('orders')).not.toBe('cm-keyword')
    // a name in double quotes or backticks is one word
    const quoted = highlightSql('SELECT "a b", `c d`', sqlite).map((x) => x.text)
    expect(quoted).toContain('"a b"')
    expect(quoted).toContain('`c d`')
    // a backslash does not escape in SQLite
    expect(highlightSql("SELECT 'a\\', 1", sqlite).find((s) => s.text === '1')?.cls).toBe('cm-number')
    expect(sqlite.qualifiedNames).toBe(true)
  })

  it('SQLite completes the names of PRAGMAs after the word, bare or behind a schema', async () => {
    const { sqlitePragmaCompletion, SQLITE_PRAGMAS } = await import('./dialects/sqlite.ts')
    const at = (doc: string, explicit = false) =>
      sqlitePragmaCompletion(new CompletionContext(EditorState.create({ doc }), doc.length, explicit))
    const labels = (doc: string) => at(doc)?.options.map((o) => o.label)
    expect(labels('PRAGMA jour')).toContain('journal_mode')
    expect(at('PRAGMA jour')?.from).toBe('PRAGMA '.length)
    expect(labels('select 1;\npragma main.for')).toContain('foreign_keys')
    expect(at('select 1;\npragma main.for')?.from).toBe('select 1;\npragma main.'.length)
    expect(labels('PRAGMA ')).toEqual([...SQLITE_PRAGMAS])
    // anywhere else the other sources answer
    expect(at('SELECT jour')).toBeNull()
    expect(at('PRAGMA journal_mode = w')).toBeNull()
    expect(at('PRAGMA')).toBeNull()
    for (const name of ['foreign_keys', 'journal_mode', 'table_xinfo', 'user_version', 'busy_timeout'])
      expect(SQLITE_PRAGMAS).toContain(name)
    expect(new Set(SQLITE_PRAGMAS).size).toBe(SQLITE_PRAGMAS.length)
  })

  it('T-SQL is cut into batches at GO lines, as the server cuts it', async () => {
    const tsql = await loadEditorDialect('sql-mssql')
    const text = "SELECT 'a\nGO\nb' AS x\ngo\nPRINT 1; SELECT 2\nGO 3 -- thrice\nSELECT 3"
    expect(tsql?.statements?.(text).map((s) => text.slice(s.from, s.to))).toEqual([
      "SELECT 'a\nGO\nb' AS x",
      'PRINT 1; SELECT 2',
      'SELECT 3',
    ])
  })

  it('T-SQL is highlighted with the words, types and functions of the server', async () => {
    const tsql = await loadEditorDialect('sql-mssql')
    if (tsql === null) throw new Error('no dialect')
    const cls = (word: string, text = `${word} `) =>
      highlightSql(text, tsql).find((s) => s.text === word)?.cls
    for (const word of ['SELECT', 'TOP', 'GO', 'MERGE', 'TRY', 'THROW', 'NOCOUNT', 'OUTPUT', 'RAISERROR'])
      expect(cls(word), word).toBe('cm-keyword')
    for (const word of ['nvarchar', 'datetime2', 'uniqueidentifier', 'rowversion', 'BIT'])
      expect(cls(word), word).toBe('cm-builtin')
    expect(cls('orders')).not.toBe('cm-keyword')
    expect(cls('@total', 'SET @total = 1')).toBe('cm-variable-2')
    expect(highlightSql("SELECT N'x y'", tsql).find((s) => s.text.includes("'x y'"))?.cls).toBe('cm-string')
    // a backslash does not escape in T-SQL
    expect(highlightSql("SELECT 'a\\', 1", tsql).find((s) => s.text === '1')?.cls).toBe('cm-number')
    const text = 'SELECT [order].id FROM dbo.[order] -- c'
    expect(
      highlightSql(text, tsql)
        .map((s) => s.text)
        .join(''),
    ).toBe(text)
    expect(highlightSql(text, tsql).every((s) => s.doc === undefined)).toBe(true)
  })

  it('MySQL is there at once, with the set-up the editor always had', async () => {
    expect(editorDialectNow('sql-mysql')).toBe(mysql)
    expect(mysql.dialect).toBe(MySQL)
    expect(await loadEditorDialect('sql-mysql')).toBe(mysql)
    expect(mysql.quoteIdentifier('a`b')).toBe('`a``b`')
    expect(mysql.statements).toBeNull()
  })

  it('PostgreSQL loads on demand and brings its dialect, quoting and splitter', async () => {
    expect(editorDialectNow('sql-postgresql')).toBeUndefined()
    const pg = await loadEditorDialect('sql-postgresql')
    expect(editorDialectNow('sql-postgresql')).toBe(pg)
    expect(pg?.quoteIdentifier('orders')).toBe('orders')
    expect(pg?.quoteIdentifier('Order Items')).toBe('"Order Items"')
    expect(pg?.quoteIdentifier('select')).toBe('"select"')
    expect(pg?.quoteIdentifier('a"b')).toBe('"a""b"')
    const text =
      "select ';' as a; -- c\ncreate function f() returns int as $$ select 1; $$ language sql;\nselect 2"
    expect(pg?.statements?.(text).map((s) => text.slice(s.from, s.to))).toEqual([
      "select ';' as a",
      // a statement starts at its leading comment
      '-- c\ncreate function f() returns int as $$ select 1; $$ language sql',
      'select 2',
    ])
    expect(pg?.docs).toBeNull()
  })

  it('a language without a pack is plain text', async () => {
    expect(await loadEditorDialect('json')).toBeNull()
    expect(await loadEditorDialect('javascript')).toBeNull()
  })

  it('highlights another language with its own dialect and without MySQL manual links', async () => {
    const pg = await loadEditorDialect('sql-postgresql')
    if (pg === null) throw new Error('no dialect')
    const sql = "SELECT $tag$it's$tag$::text, `x` FROM t"
    const spans = highlightSql(sql, pg)
    expect(spans.map((s) => s.text).join('')).toBe(sql)
    expect(spans.every((s) => s.doc === undefined)).toBe(true)
    // dollar quoting is a string in PostgreSQL only
    expect(spans.find((s) => s.text.startsWith('$tag$'))?.cls).toBe('cm-string')
    expect(highlightSql(sql).find((s) => s.text.startsWith('$tag$'))?.cls).not.toBe('cm-string')
    // the server's keywords and types, not MySQL's
    const cls = (word: string) => highlightSql(`${word} `, pg).find((s) => s.text === word)?.cls
    expect(cls('ILIKE')).toBe('cm-keyword')
    expect(cls('returning')).toBe('cm-keyword')
    expect(cls('jsonb')).toBe('cm-builtin')
    expect(cls('timestamptz')).toBe('cm-builtin')
    expect(cls('orders')).not.toBe('cm-keyword')
    // MySQL keeps its links
    expect(highlightSql('SELECT 1').some((s) => s.doc !== undefined)).toBe(true)
  })
})
