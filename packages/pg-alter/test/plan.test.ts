import { describe, expect, it } from 'vitest'
import { dependentsOf, keepsStorage, planDrop, planRefresh, planReindex, planTruncate } from '../src/index.ts'
import { mentions } from '../src/table.ts'
import { classes, column, constraint, index, planned, sql, table, view } from './fixtures.ts'

const t = table('pg_class:1', 't', [
  column('id', 'integer', { notNull: true }),
  column('name', 'character varying(10)'),
  column('n', 'integer'),
  column('old', 'text'),
])
const pk = constraint('pg_constraint:2', 't_pkey', t, 'p', 'PRIMARY KEY (id)')
const ix = index('pg_class:3', 't_n', t, 'CREATE INDEX t_n ON app.t USING btree (n)')
const fk = constraint('pg_constraint:4', 't_n_fkey', t, 'f', 'FOREIGN KEY (n) REFERENCES app.t(id)', {
  deps: [t.key, pk.key],
})
const ck = constraint('pg_constraint:5', 't_n_check', t, 'c', 'CHECK ((n > 0)) NOT VALID')
const v = view('pg_class:6', 'v', ' SELECT id, old FROM app.t', [t.key], ['id', 'old'])
const w = view('pg_class:7', 'w', ' SELECT id FROM app.v', [v.key])

describe('safety classes', () => {
  const wanted = table('pg_class:1', 't', [
    column('id', 'bigint', { notNull: true }),
    column('name', 'character varying(40)', { notNull: true }),
    column('n', 'integer', { defaultExpr: '0' }),
    column('added', 'text', { defaultExpr: "'x'::text", notNull: true }),
    column('stamp', 'uuid', { defaultExpr: 'gen_random_uuid()' }),
  ])

  it('tells a catalog change from a scan, a rewrite and a loss', () => {
    expect(classes(planned([t], [wanted]))).toEqual([
      ['ALTER TABLE app.t DROP COLUMN old', 'destructive'],
      ["ALTER TABLE app.t ADD COLUMN added text DEFAULT 'x'::text NOT NULL", 'metadata'],
      ['ALTER TABLE app.t ADD COLUMN stamp uuid DEFAULT gen_random_uuid()', 'rewrite+long-lock'],
      ['ALTER TABLE app.t ALTER COLUMN id TYPE bigint', 'rewrite+long-lock'],
      ['ALTER TABLE app.t ALTER COLUMN name TYPE character varying(40)', 'metadata'],
      ['ALTER TABLE app.t ALTER COLUMN name SET NOT NULL', 'long-lock'],
      ['ALTER TABLE app.t ALTER COLUMN n SET DEFAULT 0', 'metadata'],
    ])
  })

  it('every statement says what it does and to what', () => {
    for (const s of planned([t], [wanted, pk, ix]).statements) {
      expect(s.note.length).toBeGreaterThan(10)
      expect(s.object).toMatch(/app\.t/)
      expect(s.safety.length).toBeGreaterThan(0)
    }
    expect(planned([], [t, pk, ix, v]).statements.map((s) => s.object)).toEqual([
      'table app.t',
      'table app.t',
      'view app.v',
      'view app.v',
      'constraint t_pkey on app.t',
      'index app.t_n',
    ])
  })

  it('takes the low-lock way to NOT NULL when asked', () => {
    const p = planned([t], [wanted], { lowLock: true })
    expect(classes(p).slice(5, 9)).toEqual([
      [
        'ALTER TABLE app.t ADD CONSTRAINT t_name_not_null_check CHECK (name IS NOT NULL) NOT VALID',
        'metadata',
      ],
      ['ALTER TABLE app.t VALIDATE CONSTRAINT t_name_not_null_check', 'scan'],
      ['ALTER TABLE app.t ALTER COLUMN name SET NOT NULL', 'metadata'],
      ['ALTER TABLE app.t DROP CONSTRAINT t_name_not_null_check', 'metadata'],
    ])
  })

  it('builds keys and indexes under a lock, or outside a transaction', () => {
    expect(classes(planned([t], [t, pk, ix, fk, ck])).map(([, c]) => c)).toEqual([
      'long-lock',
      'long-lock',
      'metadata',
      'long-lock',
    ])
    expect(classes(planned([t], [t, pk, ix, fk, ck], { lowLock: true, concurrently: true }))).toEqual([
      ['CREATE UNIQUE INDEX CONCURRENTLY t_pkey ON app.t (id)', 'non-transactional+scan'],
      ['ALTER TABLE app.t ADD CONSTRAINT t_pkey PRIMARY KEY USING INDEX t_pkey', 'metadata'],
      ['CREATE INDEX CONCURRENTLY t_n ON app.t USING btree (n)', 'non-transactional+scan'],
      ['ALTER TABLE app.t\n    ADD CONSTRAINT t_n_check CHECK ((n > 0)) NOT VALID', 'metadata'],
      [
        'ALTER TABLE ONLY app.t\n    ADD CONSTRAINT t_n_fkey FOREIGN KEY (n) REFERENCES app.t(id) NOT VALID',
        'metadata',
      ],
      ['ALTER TABLE app.t VALIDATE CONSTRAINT t_n_fkey', 'scan'],
    ])
  })

  it('a rewrite of the whole table is said to be one', () => {
    expect(classes(planned([t], [{ ...t, unlogged: true, options: ['fillfactor=70'] }]))).toEqual([
      ['ALTER TABLE app.t SET UNLOGGED', 'rewrite+long-lock'],
      ["ALTER TABLE app.t SET (fillfactor='70')", 'metadata'],
    ])
  })

  it('knows the type changes that keep the stored bytes', () => {
    expect(keepsStorage('character varying(10)', 'character varying(40)')).toBe(true)
    expect(keepsStorage('character varying(40)', 'character varying(10)')).toBe(false)
    expect(keepsStorage('character varying(10)', 'character varying')).toBe(true)
    expect(keepsStorage('character varying(10)', 'text')).toBe(true)
    expect(keepsStorage('text', 'character varying')).toBe(true)
    expect(keepsStorage('text', 'character varying(5)')).toBe(false)
    expect(keepsStorage('numeric(8,2)', 'numeric(12,2)')).toBe(true)
    expect(keepsStorage('numeric(8,2)', 'numeric(12,3)')).toBe(false)
    expect(keepsStorage('numeric(8,2)', 'numeric')).toBe(true)
    expect(keepsStorage('integer', 'bigint')).toBe(false)
    expect(keepsStorage('timestamp without time zone', 'timestamp with time zone')).toBe(false)
  })
})

describe('order', () => {
  it('creates what is depended on first, whatever order it is given in', () => {
    expect(
      sql(planned([], [w, v, fk, ix, pk, t])).map((s) => s.split('\n')[0]?.replace(/ \($| AS$/, '')),
    ).toEqual([
      'CREATE TABLE app.t',
      'ALTER TABLE app.t OWNER TO alice',
      'CREATE VIEW app.v',
      'ALTER VIEW app.v OWNER TO alice',
      'CREATE VIEW app.w',
      'ALTER VIEW app.w OWNER TO alice',
      'ALTER TABLE ONLY app.t',
      'CREATE INDEX t_n ON app.t USING btree (n)',
      'ALTER TABLE ONLY app.t',
    ])
  })

  it('drops dependents first and the table last', () => {
    expect(sql(planned([t, pk, ix, v, w], []))).toEqual([
      'DROP VIEW app.w',
      'DROP VIEW app.v',
      'DROP TABLE app.t',
    ])
    expect(sql(planned([t, pk, ix, fk, ck], [t], { concurrently: true }))).toEqual([
      'DROP INDEX CONCURRENTLY app.t_n',
      'ALTER TABLE app.t DROP CONSTRAINT t_n_fkey',
      'ALTER TABLE app.t DROP CONSTRAINT t_pkey',
      'ALTER TABLE app.t DROP CONSTRAINT t_n_check',
    ])
  })

  it('moves a view aside while the column it reads goes, and puts what stood on it back', () => {
    const fewer = table('pg_class:1', 't', t.columns.slice(0, 3))
    const p = planned([t, v, w], [fewer, view('pg_class:6', 'v', ' SELECT id FROM app.t', [t.key]), w])
    expect(sql(p).map((s) => s.split('\n')[0])).toEqual([
      'DROP VIEW app.w',
      'DROP VIEW app.v',
      'ALTER TABLE app.t DROP COLUMN old',
      'CREATE VIEW app.v AS',
      'ALTER VIEW app.v OWNER TO alice',
      'CREATE VIEW app.w AS',
      'ALTER VIEW app.w OWNER TO alice',
    ])
    // the views come back: dropping them loses nothing
    expect(p.statements[0]?.safety).toEqual(['metadata'])
    expect(p.statements[2]?.safety).toEqual(['destructive'])
  })

  it('renames before anything else, and a rename is not a drop and an add', () => {
    const renamed = table('pg_class:1', 't', [
      t.columns[0]!,
      column('title', 'character varying(10)'),
      t.columns[2]!,
      t.columns[3]!,
      column('extra', 'text'),
    ])
    expect(
      sql(planned([t], [renamed], { columnRenames: [{ object: 'pg_class:1', from: 'name', to: 'title' }] })),
    ).toEqual(['ALTER TABLE app.t RENAME COLUMN name TO title', 'ALTER TABLE app.t ADD COLUMN extra text'])
    const moved = { ...t, name: 'u' }
    expect(
      sql(
        planned(
          [t, ix],
          [moved, { ...ix, tableName: 'u', def: 'CREATE INDEX t_n ON app.u USING btree (n)' }],
        ),
      ),
    ).toEqual(['ALTER TABLE app.t RENAME TO u'])
  })

  it('statements that cannot share a transaction are marked, the rest are not', () => {
    const p = planned([t], [t, pk, ix], { lowLock: true, concurrently: true })
    expect(p.statements.filter((s) => s.safety.includes('non-transactional')).map((s) => s.sql)).toEqual([
      'CREATE UNIQUE INDEX CONCURRENTLY t_pkey ON app.t (id)',
      'CREATE INDEX CONCURRENTLY t_n ON app.t USING btree (n)',
    ])
  })
})

describe('what cannot be done', () => {
  it('warns that columns cannot be moved', () => {
    const p = planned(
      [t],
      [table('pg_class:1', 't', [t.columns[1]!, t.columns[0]!, t.columns[2]!, t.columns[3]!])],
    )
    expect(p.statements).toEqual([])
    expect(p.warnings[0]).toContain('no statement that moves a column')
  })

  it('refuses a change of the partition key, and plans nothing for it', () => {
    const a = { ...t, relkind: 'p' as const, partitionKey: 'RANGE (id)' }
    const p = planned([a], [{ ...a, partitionKey: 'RANGE (n)' }])
    expect(p.refused[0]).toContain('partition key cannot be changed')
  })

  it('warns about what a concurrent detach leaves behind before 19', () => {
    const parent = {
      ...table('pg_class:10', 'm', [column('id', 'integer')]),
      relkind: 'p' as const,
      partitionKey: 'RANGE (id)',
    }
    const part = table('pg_class:11', 'm_1', [column('id', 'integer')], {
      isPartition: true,
      partitionBound: 'FOR VALUES FROM (0) TO (10)',
      parents: [{ key: parent.key, schema: 'app', name: 'm' }],
      deps: [parent.key],
    })
    const alone = table('pg_class:11', 'm_1', [column('id', 'integer')])
    const old = planned([parent, part], [parent, alone], { concurrently: true })
    expect(classes(old)).toEqual([
      ['ALTER TABLE app.m DETACH PARTITION app.m_1 CONCURRENTLY', 'non-transactional+metadata'],
    ])
    expect(old.warnings[0]).toContain('leaves a CHECK constraint')
    expect(
      planned([parent, part], [parent, alone], { concurrently: true, versionNum: 190000 }).warnings,
    ).toEqual([])
    expect(classes(planned([parent, part], [parent, alone]))).toEqual([
      ['ALTER TABLE app.m DETACH PARTITION app.m_1', 'metadata'],
    ])
  })

  it('a plan from a state to itself is empty', () => {
    const all = [t, pk, ix, fk, ck, v, w]
    expect(planned(all, structuredClone(all))).toEqual({ statements: [], warnings: [], refused: [] })
  })
})

describe('operations', () => {
  const all = [t, pk, ix, v, w]

  it('lists what stands on an object, nearest first, without what belongs to it', () => {
    expect(dependentsOf(all, t.key).map((o) => o.name)).toEqual(['v', 'w'])
    expect(dependentsOf(all, v.key).map((o) => o.name)).toEqual(['w'])
    expect(dependentsOf(all, w.key)).toEqual([])
  })

  it('refuses a drop that would take others along, unless CASCADE is asked for', () => {
    const no = planDrop(all, t.key)
    expect(no.statements).toEqual([])
    expect(no.refused[0]).toMatch(/view app\.v.*view app\.w/)
    const yes = planDrop(all, t.key, { cascade: true })
    expect(classes(yes)).toEqual([['DROP TABLE app.t CASCADE', 'destructive']])
    expect(yes.statements[0]?.note).toMatch(/view app\.v.*view app\.w/)
    expect(sql(planDrop(all, w.key))).toEqual(['DROP VIEW app.w'])
    expect(planDrop(all, 'pg_class:404').refused).toHaveLength(1)
  })

  it('quotes what needs quoting', () => {
    expect(
      sql(
        planTruncate([
          { schema: 'App', name: 'order' },
          { schema: null, name: 'x' },
        ]),
      ),
    ).toEqual(['TRUNCATE TABLE "App"."order", x'])
    expect(sql(planReindex({ kind: 'index', schema: 'app', name: 'Ix' }))).toEqual(['REINDEX INDEX app."Ix"'])
    expect(classes(planRefresh({ schema: 'app', name: 'mv' }))).toEqual([
      ['REFRESH MATERIALIZED VIEW app.mv', 'rewrite+long-lock'],
    ])
  })

  it('finds a column in a definition only as a whole word', () => {
    expect(mentions(' SELECT id, old FROM t', 'old')).toBe(true)
    expect(mentions(' SELECT id, older FROM t', 'old')).toBe(false)
    expect(mentions(' SELECT t.old FROM t', 'old')).toBe(true)
    expect(mentions(' SELECT "Old" FROM t', 'Old')).toBe(true)
    expect(mentions(' SELECT "Older" FROM t', 'Old')).toBe(false)
    expect(mentions(null, 'old')).toBe(false)
  })
})
