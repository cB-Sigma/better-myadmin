import { describe, expect, it } from 'vitest'
import {
  type GraphSource,
  buildGraphSchema,
  defaultBaseIri,
  selectTables,
} from '../../src/database/knowledge-graph.ts'

type Row = Record<string, string | null>
const table = (name: string, type = 'BASE TABLE', comment = '', rows: string | null = '3'): Row => ({
  TABLE_NAME: name,
  TABLE_TYPE: type,
  TABLE_COMMENT: comment,
  TABLE_ROWS: rows,
})
const column = (t: string, name: string, type: string, o: Partial<Row> = {}): Row => ({
  TABLE_NAME: t,
  COLUMN_NAME: name,
  COLUMN_TYPE: type,
  DATA_TYPE: /^[a-z]+/.exec(type)?.[0] ?? '',
  IS_NULLABLE: 'YES',
  COLUMN_COMMENT: '',
  CHARACTER_MAXIMUM_LENGTH: null,
  NUMERIC_PRECISION: null,
  ...o,
})
const index = (t: string, name: string, col: string | null, unique = true): Row => ({
  TABLE_NAME: t,
  INDEX_NAME: name,
  NON_UNIQUE: unique ? '0' : '1',
  COLUMN_NAME: col,
})
const fk = (t: string, name: string, col: string, refTable: string, refCol: string, refDb = 'd'): Row => ({
  TABLE_NAME: t,
  CONSTRAINT_NAME: name,
  COLUMN_NAME: col,
  REFERENCED_TABLE_SCHEMA: refDb,
  REFERENCED_TABLE_NAME: refTable,
  REFERENCED_COLUMN_NAME: refCol,
})
const rel = (
  master_table: string,
  master_field: string,
  foreign_table: string,
  foreign_field: string,
  foreign_db = 'd',
) => ({
  master_table,
  master_field,
  foreign_db,
  foreign_table,
  foreign_field,
})

const src = (o: Partial<GraphSource> = {}): GraphSource => ({
  tables: [table('b', 'BASE TABLE', 'bees'), table('a'), table('v', 'VIEW', 'VIEW', null), table('loose')],
  columns: [
    column('a', 'id', 'int', { IS_NULLABLE: 'NO', NUMERIC_PRECISION: '10' }),
    column('a', 'code', 'varchar(8)', {
      IS_NULLABLE: 'NO',
      CHARACTER_MAXIMUM_LENGTH: '8',
      COLUMN_COMMENT: 'short name',
    }),
    column('b', 'id', 'int', { IS_NULLABLE: 'NO' }),
    column('b', 'a_id', 'int'),
    column('b', 'a_code', 'varchar(8)'),
    column('v', 'id', 'int'),
    column('loose', 'x', 'int', { IS_NULLABLE: 'NO' }),
    column('loose', 'y', 'int'),
    column('loose', 'doc', 'longtext'),
  ],
  indexes: [
    index('a', 'PRIMARY', 'id'),
    index('a', 'code', 'code'),
    index('b', 'PRIMARY', 'id'),
    index('b', 'by_a', 'a_id', false),
    index('loose', 'u_y', 'y'),
    index('loose', 'u_x', 'x'),
    index('loose', 'expr', null),
  ],
  foreignKeys: [fk('b', 'fk_b_a', 'a_id', 'a', 'id')],
  internal: [],
  ...o,
})

describe('buildGraphSchema (X66)', () => {
  it('tables in natural order with their columns, comments, keys and row counts', () => {
    const { schema, rowCounts } = buildGraphSchema('d', src())
    expect(schema.db).toBe('d')
    expect(schema.tables.map((t) => [t.name, t.view, t.comment, t.primaryKey, t.uniqueKeys])).toEqual([
      ['a', false, '', ['id'], [['code']]],
      ['b', false, 'bees', ['id'], []],
      // no PRIMARY KEY: the unique key without NULLs (u_x) names the rows; u_y stays a unique key;
      // an index on an expression is not a key of columns
      ['loose', false, '', ['x'], [['y']]],
      ['v', true, '', [], []],
    ])
    expect(schema.tables[0]?.columns[1]).toEqual({
      name: 'code',
      type: 'varchar(8)',
      dataType: 'varchar',
      nullable: false,
      comment: 'short name',
      maxLength: 8,
      precision: null,
    })
    expect([...rowCounts]).toEqual([
      ['b', 3],
      ['a', 3],
      ['v', null],
      ['loose', 3],
    ])
  })

  it('foreign keys inside the database; internal relations unless a foreign key already says it', () => {
    const { schema } = buildGraphSchema(
      'd',
      src({
        foreignKeys: [
          fk('b', 'fk_b_a', 'a_id', 'a', 'id'),
          fk('b', 'fk_out', 'a_id', 'far', 'id', 'other'),
          fk('b', 'fk_hidden', 'a_id', 'a', 'secret'),
        ],
        internal: [
          rel('b', 'a_id', 'a', 'id'),
          rel('b', 'a_code', 'a', 'code', ''),
          rel('b', 'a_code', 'a', 'gone'),
          rel('b', 'a_id', 'far', 'id', 'other'),
          rel('loose', 'y', 'b', 'id'),
        ],
      }),
    )
    expect(schema.relations).toEqual([
      { kind: 'fk', name: 'fk_b_a', table: 'b', columns: ['a_id'], refTable: 'a', refColumns: ['id'] },
      {
        kind: 'internal',
        name: 'b_a_code',
        table: 'b',
        columns: ['a_code'],
        refTable: 'a',
        refColumns: ['code'],
      },
      {
        kind: 'internal',
        name: 'loose_y',
        table: 'loose',
        columns: ['y'],
        refTable: 'b',
        refColumns: ['id'],
      },
    ])
  })

  it("an internal relation's name never repeats a foreign key's", () => {
    const { schema } = buildGraphSchema(
      'd',
      src({
        foreignKeys: [fk('b', 'b_a_code', 'a_id', 'a', 'id')],
        internal: [rel('b', 'a_code', 'a', 'code')],
      }),
    )
    expect(schema.relations.map((r) => r.name)).toEqual(['b_a_code', 'b_a_code_'])
  })

  it('MariaDB: a LONGTEXT column with a json_valid() check is a JSON column', () => {
    const { schema } = buildGraphSchema(
      'd',
      src({
        checks: [
          { TABLE_NAME: 'loose', CONSTRAINT_NAME: 'doc', CHECK_CLAUSE: 'json_valid(`doc`)' },
          { TABLE_NAME: 'loose', CONSTRAINT_NAME: 'y', CHECK_CLAUSE: '`y` > 0' },
        ],
      }),
    )
    const loose = schema.tables.find((t) => t.name === 'loose')
    expect(loose?.columns.map((c) => c.dataType)).toEqual(['int', 'int', 'json'])
  })

  it('selectTables: every table without the views, or the named ones, with the relations between them', () => {
    const { schema } = buildGraphSchema('d', src())
    const pick = (tables: string[], includeViews = false) => {
      const s = selectTables(schema, { tables, includeViews })
      return [s.tables.map((t) => t.name), s.relations.map((r) => r.name)]
    }
    expect(pick([])).toEqual([['a', 'b', 'loose'], ['fk_b_a']])
    expect(pick([], true)).toEqual([['a', 'b', 'loose', 'v'], ['fk_b_a']])
    expect(pick(['b', 'v'])).toEqual([['b', 'v'], []])
    expect(defaultBaseIri('my db')).toBe('http://example.org/my%20db/')
  })
})
