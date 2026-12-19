import { englishTranslator } from '@bettermyadmin/i18n'
import { describe, expect, it } from 'vitest'
import { Import, ImportCsv, ImportFile, type QueryRunner, createIfNotExists } from '../src/index.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
async function fast<T>(f: () => T | Promise<T>, ms = 1000): Promise<T> {
  const start = performance.now()
  const out = await f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('the import reads an uploaded file in linear time', () => {
  it('makes CREATE … TABLE statements CREATE TABLE IF NOT EXISTS as the regex did', async () => {
    expect(await fast(() => createIfNotExists('CREATE '.repeat(20_000)))).toBe('CREATE '.repeat(20_000))
    expect(createIfNotExists('CREATE TABLE `t` (a int)')).toBe('CREATE TABLE IF NOT EXISTS `t` (a int)')
    // the last TABLE before the backquote, every statement
    expect(createIfNotExists('CREATE TEMPORARY TABLE x TABLE `t`; CREATE DATABASE `d`; CREATE TABLE u')).toBe(
      'CREATE TABLE IF NOT EXISTS `t`; CREATE DATABASE `d`; CREATE TABLE IF NOT EXISTS u',
    )
    expect(createIfNotExists('create table t')).toBe('create table t')
    const reference = (s: string) => s.replace(/CREATE [^`]*(TABLE)/g, 'CREATE $1 IF NOT EXISTS')
    for (const s of [
      'CREATE TABLE a; CREATE TABLE b',
      'CREATE `x` TABLE CREATE TABLE',
      'xCREATE TABLECREATE TABLE`CREATE TABLE',
      'CREATE CREATE TABLE TABLE `',
      'CREATE  TABLE',
    ])
      expect(createIfNotExists(s), s).toBe(reference(s))
  })

  it('a CSV into a table whose column name is a long run of commas, with REPLACE', async () => {
    const column = ', '.repeat(30_000)
    const statements: string[] = []
    const runner: QueryRunner = {
      forceExecute: false,
      hasError: false,
      skipQueries: 0,
      clearError() {},
      async runQuery(sql) {
        if (sql !== '') statements.push(sql)
      },
    }
    const request = new Map([
      ['csv_replace', '1'],
      ['csv_terminated', ','],
      ['csv_enclosed', '"'],
      ['csv_escaped', '"'],
      ['csv_new_line', 'auto'],
    ])
    const imp = new Import({
      dbi: {
        tryQuery: async () => ({ numRows: 0, firstValue: null }),
        quoteString: (s) => `'${s.replace(/'/g, "''")}'`,
        getTables: async () => ['t'],
        getColumnNames: async () => [column],
        fetchSingleColumn: async () => [],
        isView: async () => false,
      },
      runner,
      tr: englishTranslator(),
      db: 'd',
      table: 't',
      importType: 'table',
      importFileName: 'x.csv',
      importFile: '/tmp/x.csv',
      localImportFile: '',
      file: new ImportFile(Buffer.from('1\n'), { gzip: false, bzip2: false, zip: false }),
      readLimit: 1310720,
      request: { get: (n) => request.get(n), has: (n) => request.has(n) },
    })
    const csv = new ImportCsv({
      importType: 'table',
      tr: englishTranslator(),
      compatibilities: [],
      localInfile: false,
    })
    await fast(() => csv.doImport(imp))
    expect(statements).toEqual([
      `INSERT INTO \`t\` VALUES ('1') ON DUPLICATE KEY UPDATE \`${column}\` = VALUES(\`${column}\`)`,
    ])
  })
})
