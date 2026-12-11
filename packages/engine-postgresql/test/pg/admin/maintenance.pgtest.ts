import { type Cell, type ResultItem, ref } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PgExplainPort, PgPlanNode } from '../../../src/server/admin/explain.ts'
import type { MaintenanceCommand, PgMaintenancePort } from '../../../src/server/admin/maintenance.ts'
import type { AdminTable } from '../../../src/server/admin/run.ts'
import { PgEngineError } from '../../../src/server/errors.ts'
import { createPostgresqlEngine } from '../../../src/server/index.ts'
import { atLeast, major } from '../../../src/server/version.ts'
import {
  PLAIN,
  SUPER,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  ofKind,
  request,
  rowsOf,
  sql,
} from '../support.ts'

/** Maintenance commands and query plans against a real server, in a database of this file's own. */
const DB = named('adm_maint')
const engine = createPostgresqlEngine()
const maintenance = engine.feature('maintenance') as PgMaintenancePort
const explain = engine.feature('explain') as PgExplainPort

let s: Session
let plain: Session
let v = 0

const open = (creds = SUPER) => engine.connector.openDedicated(request(dbScope(DB), { creds }))
const col = (t: AdminTable, name: string) => t.columns.findIndex((c) => c.name === name)
const tableRef = (name: string, kind = 'table') => ref(1, ['database', DB], ['schema', 'app'], [kind, name])
const errorsOf = (items: ResultItem[]) => ofKind(items, 'error').map((e) => e.error)
const value = async (session: Session, text: string): Promise<Cell> =>
  rowsOf(await collect(session.execute(sql(text))))[0]?.[0] ?? null
const kindOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
    return 'no error'
  } catch (e) {
    return e instanceof PgEngineError ? e.engineError.kind : `not an engine error: ${String(e)}`
  }
}
const walk = (n: PgPlanNode): PgPlanNode[] => [n, ...n.children.flatMap(walk)]

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA app;
     CREATE TABLE app."Order Lines" (id int PRIMARY KEY, qty int, note text);
     INSERT INTO app."Order Lines" SELECT g, g % 7, repeat('x', 50) FROM generate_series(1, 5000) g;
     CREATE INDEX "Qty idx" ON app."Order Lines" (qty);
     DELETE FROM app."Order Lines" WHERE id > 4000;
     CREATE TABLE app.small (id int PRIMARY KEY, line int REFERENCES app."Order Lines" (id));
     INSERT INTO app.small SELECT g, g FROM generate_series(1, 50) g;
     CREATE TABLE app.quiet (id int) WITH (autovacuum_enabled = false);
     CREATE VIEW app.v AS SELECT * FROM app.small;
     CREATE MATERIALIZED VIEW app.mv AS SELECT * FROM app.small;
     CREATE FUNCTION app.audit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER small_audit BEFORE INSERT ON app.small FOR EACH ROW EXECUTE FUNCTION app.audit();
     GRANT USAGE ON SCHEMA app TO "${PLAIN.user}";
     GRANT SELECT ON ALL TABLES IN SCHEMA app TO "${PLAIN.user}"`,
  )
  s = await open()
  plain = await open(PLAIN)
  v = s.identity.versionInt
})
afterAll(async () => {
  s?.destroy()
  plain?.destroy()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('maintenance', () => {
  it('offers the operations each kind of object has', async () => {
    const ids = async (r: Parameters<typeof maintenance.operations>[1]) =>
      (await maintenance.operations(s, r)).map((o) => o.id)
    expect(await ids(tableRef('Order Lines'))).toEqual([
      'vacuum',
      'vacuum-analyze',
      'vacuum-full',
      'vacuum-freeze',
      'analyze',
      'reindex',
      'reindex-concurrently',
    ])
    expect(await ids(tableRef('mv', 'matview'))).toContain('vacuum')
    expect(await ids(tableRef('v', 'view'))).toEqual([])
    expect(await ids(ref(1, ['database', DB]))).toEqual(['vacuum', 'vacuum-analyze', 'analyze', 'reindex'])
    expect(await ids(ref(1, ['database', DB], ['schema', 'app']))).toEqual([
      'reindex',
      'reindex-concurrently',
    ])
    expect(
      await ids(ref(1, ['database', DB], ['schema', 'app'], ['table', 'Order Lines'], ['index', 'Qty idx'])),
    ).toEqual(['reindex', 'reindex-concurrently', 'cluster'])
  })

  it('runs each operation of a table; VACUUM is not wrapped in a transaction', async () => {
    const r = tableRef('Order Lines')
    for (const { id } of await maintenance.operations(s, r)) {
      const items = await collect(maintenance.run(s, r, id))
      expect(errorsOf(items), id).toEqual([])
      expect(ofKind(items, 'done'), id).toHaveLength(1)
    }
    expect(await value(s, 'SELECT count(*) FROM app."Order Lines"')).toBe('4000')
    const unknown = await collect(maintenance.run(s, r, 'defragment'))
    expect(errorsOf(unknown)[0]?.message).toMatch(/no maintenance operation/)
  })

  it('clusters on an index, and then offers to repeat it', async () => {
    const index = ref(1, ['database', DB], ['schema', 'app'], ['table', 'Order Lines'], ['index', 'Qty idx'])
    expect(errorsOf(await collect(maintenance.run(s, index, 'cluster')))).toEqual([])
    expect((await maintenance.operations(s, tableRef('Order Lines'))).map((o) => o.id)).toContain('cluster')
    expect(errorsOf(await collect(maintenance.run(s, tableRef('Order Lines'), 'cluster')))).toEqual([])
  })

  it('runs commands with the options of this version, reporting progress as notices', async () => {
    const target = { schema: 'app', name: 'Order Lines' }
    const commands: MaintenanceCommand[] = [
      {
        command: 'vacuum',
        target: { ...target, columns: ['qty'] },
        options: {
          analyze: true,
          verbose: true,
          skipLocked: true,
          indexCleanup: 'on',
          truncate: false,
          parallel: 0,
          processToast: false,
        },
      },
      {
        command: 'vacuum',
        target,
        options: { freeze: true, disablePageSkipping: true, indexCleanup: 'auto' },
      },
      { command: 'analyze', target: { ...target, columns: ['qty', 'note'] }, options: { verbose: true } },
      {
        command: 'reindex',
        target: { kind: 'index', schema: 'app', name: 'Qty idx' },
        options: { verbose: true, concurrently: true },
      },
      { command: 'reindex', target: { kind: 'table', ...target }, options: { tablespace: 'pg_default' } },
      { command: 'reindex', target: { kind: 'schema', name: 'app' } },
      { command: 'cluster', target: { ...target, index: 'Qty idx' }, verbose: true },
    ]
    if (atLeast(v, major(16))) {
      commands.push(
        {
          command: 'vacuum',
          target,
          options: { processMain: true, skipDatabaseStats: true, bufferUsageLimit: '1MB' },
        },
        { command: 'vacuum', target: null, options: { onlyDatabaseStats: true } },
        { command: 'analyze', target, options: { bufferUsageLimit: '512kB' } },
      )
    }
    for (const command of commands) {
      const text = maintenance.statement(s, command)
      const items = await collect(maintenance.execute(s, command))
      expect(errorsOf(items), text).toEqual([])
      if ('options' in command && (command.options as { verbose?: boolean } | undefined)?.verbose === true) {
        expect(ofKind(items, 'notice').length, text).toBeGreaterThan(0)
      }
    }
    if (!atLeast(v, major(16))) {
      expect(() =>
        maintenance.statement(s, { command: 'vacuum', target, options: { processMain: false } }),
      ).toThrow(PgEngineError)
    }
  })

  it('refuses what cannot run in a transaction before the server does, and runs the rest there', async () => {
    const tx = await open()
    try {
      await collect(tx.execute(sql('BEGIN')))
      const target = { schema: 'app', name: 'small' }
      const refused = errorsOf(await collect(maintenance.execute(tx, { command: 'vacuum', target })))
      expect(refused[0]).toMatchObject({ sqlState: '25001' })
      expect(tx.transaction).toBe('open')
      expect(errorsOf(await collect(maintenance.execute(tx, { command: 'analyze', target })))).toEqual([])
      expect(
        errorsOf(
          await collect(
            maintenance.execute(tx, { command: 'reindex', target: { kind: 'table', ...target } }),
          ),
        ),
      ).toEqual([])
      expect(tx.transaction).toBe('open')
    } finally {
      tx.destroy()
    }
  })

  it("gives the server's refusal to a role that does not own the table", async () => {
    const items = await collect(maintenance.run(plain, tableRef('small'), 'reindex'))
    expect(errorsOf(items)[0]?.kind).toBe('permission')
    // VACUUM of a table that is not one's own is skipped with a warning, not an error
    const vac = await collect(maintenance.run(plain, tableRef('small'), 'vacuum'))
    expect(errorsOf(vac)).toEqual([])
    expect(ofKind(vac, 'notice').some((n) => n.level === 'warning')).toBe(true)
  })

  it('lists sizes, row estimates and the last maintenance of tables', async () => {
    await collect(
      maintenance.execute(s, {
        command: 'vacuum',
        target: { schema: 'app', name: 'small' },
        options: { analyze: true },
      }),
    )
    let row: Cell[] | undefined
    let t!: AdminTable
    // the statistics collector reports a moment after the command
    for (let i = 0; i < 50; i++) {
      t = await maintenance.tables(s, 'app')
      row = t.rows.find((r) => r[col(t, 'name')] === 'small')
      if (row?.[col(t, 'last_vacuum')] != null) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(t.rows.map((r) => r[col(t, 'name')])).toEqual(['Order Lines', 'mv', 'quiet', 'small'])
    expect(row?.[col(t, 'kind')]).toBe('table')
    expect(row?.[col(t, 'estimated_rows')]).toBe('50')
    expect(Number(row?.[col(t, 'total_bytes')])).toBeGreaterThan(Number(row?.[col(t, 'table_bytes')]))
    expect(row?.[col(t, 'last_vacuum')]).not.toBeNull()
    expect(row?.[col(t, 'last_analyze')]).not.toBeNull()
    expect(Number(row?.[col(t, 'xid_age')])).toBeGreaterThanOrEqual(0)
    const auto = (name: string) => t.rows.find((r) => r[col(t, 'name')] === name)?.[col(t, 'autovacuum')]
    const serverAuto = await value(s, "SELECT current_setting('autovacuum')")
    expect(auto('small')).toBe(serverAuto === 'on' ? 't' : 'f')
    expect(auto('quiet')).toBe('f')
    expect(t.rows.find((r) => r[col(t, 'name')] === 'mv')?.[col(t, 'kind')]).toBe('matview')
    // every schema but the system's, for a role that only reads
    const all = await maintenance.tables(plain, null)
    expect(all.rows.some((r) => r[col(all, 'schema')] === 'app')).toBe(true)
    expect(all.rows.some((r) => r[col(all, 'schema')] === 'pg_catalog')).toBe(false)
  })

  it('lists the indexes of a table', async () => {
    const t = await maintenance.indexes(plain, 'app', 'Order Lines')
    expect(t.rows.map((r) => r[col(t, 'name')])).toEqual(['Order Lines_pkey', 'Qty idx'])
    const qty = t.rows[1] as Cell[]
    expect(qty[col(t, 'method')]).toBe('btree')
    expect(qty[col(t, 'valid')]).toBe('t')
    expect(qty[col(t, 'clustered')]).toBe('t')
    expect(qty[col(t, 'unique')]).toBe('f')
    expect(Number(qty[col(t, 'bytes')])).toBeGreaterThan(0)
    expect(qty[col(t, 'definition')]).toContain('CREATE INDEX "Qty idx"')
  })
})

describe('explain', () => {
  const q = (text: string, params?: string[]) => sql(text, params)

  it('plans a query without running it', async () => {
    const { format, plan } = await explain.explain(plain, q('SELECT * FROM app.small WHERE id = 7'), {
      analyze: false,
    })
    expect(format).toBe('tree')
    expect(plan.statement).toBe('EXPLAIN (FORMAT JSON) SELECT * FROM app.small WHERE id = 7')
    expect(plan.executionMs).toBeNull()
    const scan = walk(plan.root).find((n) => n.relation === 'small')
    expect(scan).toMatchObject({ alias: 'small', actual: null, exclusiveMs: null })
    expect(scan?.cost?.total).toBeGreaterThan(0)
    expect(Object.values(scan?.conditions ?? {}).join()).toContain('id = 7')
  })

  it('runs a query with ANALYZE and reads times, rows and buffers', async () => {
    const { plan } = await explain.explain(
      s,
      q(
        'SELECT l.qty, count(*) FROM app."Order Lines" l JOIN app.small m ON m.line = l.id WHERE l.qty > $1 GROUP BY l.qty',
        ['2'],
      ),
      { analyze: true, buffers: true, verbose: true, settings: true },
    )
    expect(plan.planningMs).toBeGreaterThanOrEqual(0)
    expect(plan.executionMs).toBeGreaterThan(0)
    const nodes = walk(plan.root)
    expect(nodes.length).toBeGreaterThan(2)
    for (const n of nodes) {
      expect(n.type).not.toBe('')
      expect(n.actual).not.toBeNull()
      if ((n.actual?.loops ?? 0) > 0) expect(n.exclusiveMs).toBeGreaterThanOrEqual(0)
    }
    expect(nodes.some((n) => n.joinType === 'Inner')).toBe(true)
    const lines = nodes.find((n) => n.relation === 'Order Lines')
    expect(lines?.schema).toBe('app')
    expect(nodes.some((n) => 'Shared Hit Blocks' in n.details)).toBe(true)
    expect(s.transaction).toBe('idle')
  })

  it('undoes what an analysed statement changed, triggers included', async () => {
    const before = await value(s, 'SELECT count(*) FROM app.small')
    const { plan } = await explain.explain(
      s,
      q('INSERT INTO app.small SELECT g, 1 FROM generate_series(1000, 1009) g'),
      {
        analyze: true,
        wal: true,
      },
    )
    expect(plan.root.type).toBe('ModifyTable')
    expect(plan.triggers.map((t) => t.name)).toContain('small_audit')
    expect(plan.triggers.find((t) => t.name === 'small_audit')?.calls).toBe(10)
    expect(await value(s, 'SELECT count(*) FROM app.small')).toBe(before)
    expect(s.transaction).toBe('idle')
    await explain.explain(s, q('DELETE FROM app.small'), { analyze: true })
    expect(await value(s, 'SELECT count(*) FROM app.small')).toBe(before)
  })

  it("keeps the caller's transaction open, with its earlier changes", async () => {
    const tx = await open()
    try {
      await collect(tx.execute(sql('BEGIN; INSERT INTO app.small VALUES (2000, 1)')))
      await explain.explain(tx, q('DELETE FROM app.small'), { analyze: true })
      expect(tx.transaction).toBe('open')
      expect(await value(tx, 'SELECT count(*) FROM app.small')).toBe('51')
      // a statement that fails under ANALYZE does not take the transaction with it
      expect(
        await kindOf(explain.explain(tx, q('SELECT 1 / (id - id) FROM app.small'), { analyze: true })),
      ).toBe('invalid-value')
      expect(tx.transaction).toBe('open')
      expect(await value(tx, 'SELECT count(*) FROM app.small')).toBe('51')
      await collect(tx.execute(sql('ROLLBACK')))
    } finally {
      tx.destroy()
    }
  })

  it('takes the options this version has and refuses the others', async () => {
    const select = q('SELECT * FROM app.small WHERE id = $1')
    if (atLeast(v, major(16))) {
      const { plan } = await explain.explain(s, select, { analyze: false, genericPlan: true })
      expect(walk(plan.root).some((n) => n.relation === 'small')).toBe(true)
    } else {
      expect(await kindOf(explain.explain(s, select, { analyze: false, genericPlan: true }))).toBe('other')
    }
    const one = q('SELECT note FROM app."Order Lines"')
    if (atLeast(v, major(17))) {
      const { plan } = await explain.explain(s, one, { analyze: true, memory: true, serialize: 'text' })
      expect(plan.details).toHaveProperty('Serialization')
      expect(JSON.stringify(plan.raw)).toContain('Memory')
    } else {
      expect(() => explain.statement(s, one, { analyze: true, memory: true })).toThrow(/PostgreSQL 17/)
      expect(() => explain.statement(s, one, { analyze: true, serialize: 'text' })).toThrow(/PostgreSQL 17/)
    }
    expect(
      explain.statement(s, one, { analyze: true, timing: false, costs: false, summary: true }).text,
    ).toBe(
      'EXPLAIN (FORMAT JSON, ANALYZE TRUE, COSTS FALSE, TIMING FALSE, SUMMARY TRUE) SELECT note FROM app."Order Lines"',
    )
  })

  it("takes one statement, and gives the server's error for what cannot be explained", async () => {
    expect(await kindOf(explain.explain(s, q('SELECT 1; SELECT 2'), { analyze: false }))).toBe('other')
    expect(await kindOf(explain.explain(s, q(''), { analyze: false }))).toBe('other')
    expect(await kindOf(explain.explain(s, q('VACUUM app.small'), { analyze: false }))).toBe('syntax')
    expect(await kindOf(explain.explain(s, q('SELECT * FROM app.nope'), { analyze: true }))).toBe('not-found')
    expect(s.transaction).toBe('idle')
    expect(await kindOf(explain.explain(plain, q('DELETE FROM app.small'), { analyze: true }))).toBe(
      'permission',
    )
    expect(plain.transaction).toBe('idle')
    // a trailing semicolon and a comment are part of one statement
    const { plan } = await explain.explain(s, q('SELECT 1 -- one\n;'), { analyze: false })
    expect(plan.root.type).toBe('Result')
  })
})
