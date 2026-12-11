import type { DbObject, Snapshot } from '@bettermyadmin/pg-ddl'
import { describe, expect, it } from 'vitest'
import { foreignKeyOrder } from '../src/data.ts'
import { exportStatement } from '../src/export-data.ts'
import { divide, sectionScripts } from '../src/sections.ts'
import { column, table } from './support.ts'

const base = { comments: [], deps: [] as string[] }

function model(): Snapshot {
  const a = table('a', [column('id', 'integer', { notNull: true }), column('b_id', 'integer')])
  const b = table('b', [column('id', 'integer', { notNull: true })])
  const objects: DbObject[] = [
    a,
    b,
    {
      ...base,
      key: 'pg_constraint:1',
      kind: 'constraint',
      schema: 'public',
      name: 'b_pkey',
      variety: 'p',
      tableSchema: 'public',
      tableName: 'b',
      tableKey: b.key,
      tableIsPartitioned: false,
      def: 'PRIMARY KEY (id)',
      indexName: 'b_pkey',
      parentIndex: null,
      clustered: false,
      replicaIdentity: false,
    },
    {
      ...base,
      deps: ['pg_constraint:1'],
      key: 'pg_constraint:2',
      kind: 'constraint',
      schema: 'public',
      name: 'a_b_id_fkey',
      variety: 'f',
      tableSchema: 'public',
      tableName: 'a',
      tableKey: a.key,
      tableIsPartitioned: false,
      def: 'FOREIGN KEY (b_id) REFERENCES public.b(id)',
      indexName: null,
      parentIndex: null,
      clustered: false,
      replicaIdentity: false,
    },
    {
      ...base,
      key: 'pg_class:idx',
      kind: 'index',
      schema: 'public',
      name: 'a_b_id_idx',
      tableSchema: 'public',
      tableName: 'a',
      tableKey: a.key,
      def: 'CREATE INDEX a_b_id_idx ON public.a USING btree (b_id)',
      parentIndex: null,
      clustered: false,
      replicaIdentity: false,
    },
    {
      ...base,
      key: 'pg_class:plain',
      kind: 'view',
      schema: 'public',
      name: 'plain',
      def: ' SELECT id FROM public.a',
      options: [],
      accessMethod: null,
      populated: true,
      columns: [],
      deps: [a.key],
    },
    {
      ...base,
      // grouping by a primary key makes the view need the key
      key: 'pg_class:grouped',
      kind: 'view',
      schema: 'public',
      name: 'grouped',
      def: ' SELECT id FROM public.b GROUP BY id',
      options: [],
      accessMethod: null,
      populated: true,
      columns: [],
      deps: [b.key, 'pg_constraint:1'],
    },
    {
      ...base,
      key: 'pg_event_trigger:1',
      kind: 'eventTrigger',
      schema: null,
      name: 'watch',
      event: 'ddl_command_end',
      tags: [],
      func: 'public.on_ddl()',
      enabled: 'O',
    },
  ]
  return { versionNum: 170000, database: 'd', scope: 'database', objects, skipped: [] }
}

describe('sections', () => {
  it('puts tables and plain views before the rows, keys and indexes after, event triggers last', () => {
    const s = divide(model())
    expect(s.pre.objects.map((o) => o.name)).toEqual(['a', 'b', 'plain'])
    expect(s.post.objects.map((o) => o.name)).toEqual(['b_pkey', 'a_b_id_fkey', 'a_b_id_idx', 'grouped'])
    expect(s.final.objects.map((o) => o.name)).toEqual(['watch'])
    expect(s.lateTables.size).toBe(0)
  })

  it('scripts each part, and the drops of the whole in one order', () => {
    const m = model()
    const scripts = sectionScripts(m, divide(m), { owner: false, drop: true })
    expect(scripts.pre).toMatch(/^-- Table public\.a\nCREATE TABLE public\.a/)
    expect(scripts.pre).not.toMatch(/PRIMARY KEY|CREATE INDEX|SET check_function_bodies/)
    expect(scripts.post).toMatch(/ADD CONSTRAINT b_pkey PRIMARY KEY/)
    expect(scripts.post).toMatch(/ADD CONSTRAINT a_b_id_fkey FOREIGN KEY/)
    expect(scripts.post.indexOf('b_pkey')).toBeLessThan(scripts.post.indexOf('VIEW public.grouped'))
    expect(scripts.final).toMatch(/CREATE EVENT TRIGGER watch/)
    const drops = scripts.drops.trim().split('\n')
    expect(drops[0]).toBe('DROP EVENT TRIGGER IF EXISTS watch;')
    expect(
      drops.indexOf('ALTER TABLE IF EXISTS public.a DROP CONSTRAINT IF EXISTS a_b_id_fkey;'),
    ).toBeLessThan(drops.indexOf('DROP TABLE IF EXISTS public.b;'))
    expect(drops.every((l) => /^(DROP|ALTER) .* IF EXISTS .*;$/.test(l))).toBe(true)
    expect(sectionScripts(m, divide(m), { owner: false }).drops).toBe('')
  })

  it('orders tables for a data-only load by their foreign keys', () => {
    const m = model()
    const tables = m.objects.filter((o) => o.kind === 'table')
    const { tables: ordered, cycles } = foreignKeyOrder(m, tables)
    expect(ordered.map((t) => t.name)).toEqual(['b', 'a'])
    expect(cycles).toEqual([])
  })
})

describe('exportStatement', () => {
  it('writes the COPY that produces the file', () => {
    expect(exportStatement({ table: { schema: 'app', name: 'Orders' } })).toBe(
      'COPY (SELECT * FROM app."Orders"\n) TO STDOUT WITH (FORMAT csv, HEADER true)',
    )
    expect(
      exportStatement(
        { table: { schema: 'app', name: 't' }, columns: ['a', 'select'], where: 'a > 1' },
        { format: 'text', delimiter: '|', nullString: '', encoding: 'LATIN1' },
      ),
    ).toBe(
      "COPY (SELECT a, \"select\" FROM app.t WHERE a > 1\n) TO STDOUT WITH (FORMAT text, DELIMITER '|', NULL '', ENCODING 'LATIN1')",
    )
    expect(
      exportStatement(
        { query: 'SELECT 1; -- done' },
        { quote: "'", escape: '\\', forceQuote: true, header: false },
      ),
    ).toBe("COPY (SELECT 1\n) TO STDOUT WITH (FORMAT csv, QUOTE '''', ESCAPE '\\', FORCE_QUOTE *)")
    expect(() => exportStatement({ query: 'SELECT 1; SELECT 2' })).toThrow(/exactly one statement/)
  })
})
