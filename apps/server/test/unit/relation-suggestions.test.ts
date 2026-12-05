import type { RelationSuggestion } from '@bettermyadmin/contracts'
import type { GSchema, Suggestion } from '@bettermyadmin/graph-export'
import { describe, expect, it } from 'vitest'
import {
  OWN_JOIN,
  SAMPLE_VALUES,
  currentSuggestions,
  dataCheckSql,
  fkBlocked,
  isStale,
  schemaFingerprint,
  validRelations,
} from '../../src/database/relation-suggestions.ts'

/** Suggested relations (X66): the parts that need no database. */
const col = (name: string, type = 'int') => ({
  name,
  type,
  dataType: type,
  nullable: false,
  comment: '',
  maxLength: null,
  precision: null,
})
const schema = (relations: GSchema['relations'] = []): GSchema => ({
  db: 'shop',
  tables: [
    { name: 'customers', view: false, comment: '', columns: [col('id')], primaryKey: ['id'], uniqueKeys: [] },
    {
      name: 'orders',
      view: false,
      comment: '',
      columns: [col('id'), col('customer_id')],
      primaryKey: ['id'],
      uniqueKeys: [],
    },
  ],
  relations,
})
const sug = (o: Partial<RelationSuggestion> = {}): RelationSuggestion => ({
  id: 'a',
  table: 'orders',
  columns: ['customer_id'],
  refTable: 'customers',
  refColumns: ['id'],
  confidence: 'high',
  ambiguous: false,
  selected: true,
  join: null,
  name: 'table_key',
  typeNotes: [],
  data: { sampled: 3, matched: 3, limited: false },
  fkBlocked: null,
  ...o,
})

describe('the stored result against the schema as it is now', () => {
  it('the fingerprint follows tables, columns, keys and relations, not their order of relations', () => {
    const a = schemaFingerprint(schema())
    expect(schemaFingerprint(schema())).toBe(a)
    const withFk = schema([
      {
        kind: 'fk',
        name: 'x',
        table: 'orders',
        columns: ['customer_id'],
        refTable: 'customers',
        refColumns: ['id'],
      },
    ])
    expect(schemaFingerprint(withFk)).not.toBe(a)
    const changed = schema()
    changed.tables[1]?.columns.push(col('note', 'text'))
    expect(schemaFingerprint(changed)).not.toBe(a)
  })

  it('stale: never computed, another schema, or older than the interval (0: age never counts)', () => {
    const now = 1_000_000_000
    expect(isStale({ computedAt: null, fingerprint: null }, 'f', 60, now)).toBe(true)
    expect(isStale({ computedAt: now, fingerprint: 'other' }, 'f', 60, now)).toBe(true)
    expect(isStale({ computedAt: now - 59_000, fingerprint: 'f' }, 'f', 60, now)).toBe(false)
    expect(isStale({ computedAt: now - 61_000, fingerprint: 'f' }, 'f', 60, now)).toBe(true)
    expect(isStale({ computedAt: now - 10 ** 9, fingerprint: 'f' }, 'f', 0, now)).toBe(false)
  })

  it('leaves out what is rejected, what lost a table or column, and what has a relation by now', () => {
    const list = [sug(), sug({ id: 'b', columns: ['gone'] }), sug({ id: 'c', refTable: 'nope' })]
    expect(currentSuggestions(list, schema(), []).map((s) => s.id)).toEqual(['a'])
    expect(currentSuggestions(list, schema(), ['a'])).toEqual([])
    const related = schema([
      {
        kind: 'internal',
        name: 'x',
        table: 'orders',
        columns: ['customer_id'],
        refTable: 'customers',
        refColumns: ['id'],
      },
    ])
    expect(currentSuggestions(list, related, [])).toEqual([])
  })

  it('validRelations keeps known tables and columns once', () => {
    const ok = { table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }
    expect(
      validRelations(schema(), [
        ok,
        ok,
        { ...ok, columns: ['nope'] },
        { ...ok, refTable: 'x' },
        { ...ok, refColumns: ['id', 'id'] },
      ]),
    ).toEqual([ok])
  })
})

describe('the value check', () => {
  const rel = { table: 'order items', columns: ['a`b', 'c'], refTable: 'p', refColumns: ['x', 'y'] }
  it('quotes every name, samples distinct non-NULL values and limits its own run time', () => {
    const my = dataCheckSql('d`b', rel, false)
    expect(my).toBe(
      `SELECT /*+ MAX_EXECUTION_TIME(3000) */ COUNT(*) AS \`n\`, COALESCE(SUM(p.\`x\` IS NULL), 0) AS \`orphans\` FROM (SELECT DISTINCT \`a\`\`b\`, \`c\` FROM \`d\`\`b\`.\`order items\` WHERE \`a\`\`b\` IS NOT NULL AND \`c\` IS NOT NULL LIMIT ${SAMPLE_VALUES}) s LEFT JOIN \`d\`\`b\`.\`p\` p ON p.\`x\` = s.\`a\`\`b\` AND p.\`y\` = s.\`c\``,
    )
    expect(dataCheckSql('d', rel, true)).toMatch(/^SET STATEMENT max_statement_time=3 FOR SELECT COUNT\(\*\)/)
  })
  it("the export's own joins of inferred relations are recognised in a digest", () => {
    expect(OWN_JOIN.test('SELECT ... JOIN `p` `p` ON `c` . `x` = `p` . `y` AND ? IS NOT NULL ORDER BY')).toBe(
      true,
    )
    expect(OWN_JOIN.test('SELECT * FROM a JOIN b ON a.x = b.y WHERE a.z IS NOT NULL')).toBe(false)
  })
})

describe('whether a foreign key can be offered', () => {
  const facts = (
    o: Record<string, { engine?: string; partitioned?: boolean; collations?: [string, string][] }>,
  ) =>
    new Map(
      Object.entries(o).map(([k, v]) => [
        k,
        {
          engine: v.engine ?? 'InnoDB',
          partitioned: v.partitioned ?? false,
          collations: new Map(v.collations ?? []),
        },
      ]),
    )
  const s = (o: Partial<Suggestion> = {}): Suggestion => ({
    id: 'a',
    table: 'orders',
    columns: ['customer_id'],
    refTable: 'customers',
    refColumns: ['id'],
    join: null,
    name: 'table_key',
    typeNotes: [],
    exactTypes: true,
    refPrimary: true,
    data: { sampled: 3, matched: 3, limited: false },
    confidence: 'medium',
    ambiguous: false,
    selected: true,
    ...o,
  })
  it('every reason', () => {
    const ok = facts({ orders: {}, customers: {} })
    expect(fkBlocked(s(), ok)).toBeNull()
    expect(fkBlocked(s(), facts({ orders: { engine: 'MyISAM' }, customers: {} }))).toBe('engine')
    expect(fkBlocked(s(), facts({ orders: {}, customers: { engine: 'MyISAM' } }))).toBe('engine')
    expect(fkBlocked(s(), facts({ orders: {} }))).toBe('engine')
    expect(fkBlocked(s(), facts({ orders: { partitioned: true }, customers: {} }))).toBe('partitioned')
    expect(fkBlocked(s({ exactTypes: false }), ok)).toBe('types')
    expect(
      fkBlocked(
        s(),
        facts({
          orders: { collations: [['customer_id', 'utf8mb4_bin']] },
          customers: { collations: [['id', 'utf8mb4_general_ci']] },
        }),
      ),
    ).toBe('types')
    expect(fkBlocked(s({ data: null }), ok)).toBe('unchecked')
    expect(fkBlocked(s({ data: { sampled: 5000, matched: 5000, limited: true } }), ok)).toBe('unchecked')
    expect(fkBlocked(s({ data: { sampled: 3, matched: 2, limited: false } }), ok)).toBe('orphans')
  })
})
