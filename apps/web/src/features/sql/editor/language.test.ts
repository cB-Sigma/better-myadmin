import { MySQL } from '@codemirror/lang-sql'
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
    expect(tsql?.statements).toBeNull()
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
