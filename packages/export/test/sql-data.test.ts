import { englishTranslator } from '@bettermyadmin/i18n'
import { MysqlType, createFieldMetadata } from '@bettermyadmin/mysql-types'
import { describe, expect, it } from 'vitest'
import {
  type ExportField,
  type ExportResult,
  type ExportSql,
  Params,
  type PluginContext,
  createPlugin,
  decodeBytes,
} from '../src/index.ts'

/**
 * ExportSql::exportData on a stubbed result (ExportSqlTest::testExportDataWith*): the value
 * written for each kind of cell.
 */
const field = (name: string, type: number, flags = 0, charsetNr = 255): ExportField => ({
  ...createFieldMetadata({
    name,
    orgName: name,
    table: 'table',
    orgTable: 'table',
    type,
    flags,
    charsetNr,
    length: 0,
  }),
  type,
  db: 'test_db',
})

async function exportData(fields: ExportField[], rows: Array<Array<string | null>>): Promise<string> {
  const chunks: string[] = []
  const select = async (): Promise<ExportResult> => ({
    fields,
    rows: (async function* () {
      yield* rows
    })(),
  })
  const ctx = {
    dbi: { select, getError: () => '', quoteString: (s: string) => `'${s.replaceAll("'", "''")}'` },
    out: { addLine: async (s: string) => void chunks.push(s) },
    relation: { relationFeature: false, browserTransformationFeature: false, columnCommentsFeature: false },
    tables: { isMerge: async () => false, isView: async () => false, getNonGeneratedColumns: async () => [] },
    tr: englishTranslator(),
    exportType: 'table',
    singleTable: true,
    compatibilities: [],
    settings: {},
    db: 'test_db',
    table: 'test_table',
    timeZone: 'UTC',
    now: new Date(Date.UTC(2027, 0, 2)),
  } as unknown as PluginContext
  const plugin = createPlugin('sql', ctx) as ExportSql
  plugin.setExportOptions(new Params([['sql_backquotes', 'true']]), {})
  await plugin.exportData('test_db', 'test_table', 'SELECT * FROM test_table')
  return chunks.join('')
}

describe('ExportSql::exportData', () => {
  // testExportDataWithEmptyGeometry (phpMyAdmin ad2eb6ffc2, a143ef3664; #20540): a zero-length
  // geometry value is written as '' (it was 0x, which is not a valid value). The field is a
  // geometry without the binary flag, as in the PHPUnit case (a binary one is hex-or-'' already).
  it("writes an empty geometry value as '' [p07-1b4279]", async () => {
    const out = await exportData([field('geom', MysqlType.GEOMETRY)], [[''], [null]])
    expect(out).toContain("INSERT INTO `test_table` (`geom`) VALUES\n(''),\n(NULL);")
  })

  it('writes other geometry values as hex, binary values as before', async () => {
    const wkb = decodeBytes(Buffer.from('000000000101000000000000000000f03f0000000000000040', 'hex'))
    const out = await exportData(
      [field('geom', MysqlType.GEOMETRY), field('b', MysqlType.BLOB, 128, 63)],
      [
        [wkb, ''],
        [wkb, null],
      ],
    )
    expect(out).toContain(
      "VALUES\n(0x000000000101000000000000000000f03f0000000000000040, ''),\n(0x000000000101000000000000000000f03f0000000000000040, NULL);",
    )
  })
})
