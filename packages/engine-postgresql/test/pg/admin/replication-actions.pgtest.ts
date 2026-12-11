import type { ReplicationActions, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { maskConnection, publicationTable } from '../../../src/server/admin/replication-actions.ts'
import { type PgReplicationPort, createPostgresqlEngine } from '../../../src/server/index.ts'
import { admin, collector, dbScope, dropDatabase, freshDatabase, named, request } from '../support.ts'

/** Publications, subscriptions and slots changed from the replication port; nothing connects anywhere. */
const DB = named(`repl_act_${process.pid}`)
const PUB = `bma_pub_${process.pid}`
const SUB = `bma_sub_${process.pid}`
const SLOT = `bma_slot_${process.pid}`
const engine = createPostgresqlEngine()
const port = engine.feature('replication') as PgReplicationPort & ReplicationActions
const log = collector()

let s: Session
const one = async (text: string): Promise<string | null> => {
  let out: string | null = null
  for await (const item of s.execute({ language: 'sql:postgresql', text }))
    if (item.kind === 'rows' && item.rows[0]) out = item.rows[0][0] as string | null
  return out
}
const texts = (qs: { text: string }[]) => qs.map((q) => q.text)

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(DB, 'CREATE SCHEMA app')
  await admin(DB, 'CREATE TABLE app.orders (id integer PRIMARY KEY, total numeric, note text)')
  await admin(DB, 'CREATE TABLE app.items (id integer PRIMARY KEY)')
  s = await engine.connector.open(request(dbScope(DB), { log }))
})
afterAll(async () => {
  // a database with a subscription cannot be dropped
  await admin(DB, `ALTER SUBSCRIPTION ${SUB} DISABLE`).catch(() => {})
  await admin(DB, `ALTER SUBSCRIPTION ${SUB} SET (slot_name = NONE)`).catch(() => {})
  await admin(DB, `DROP SUBSCRIPTION IF EXISTS ${SUB}`).catch(() => {})
  await admin(
    DB,
    `SELECT pg_drop_replication_slot('${SLOT}') FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
  ).catch(() => {})
  s?.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('pieces', () => {
  it('writes a table of a publication with its columns and filter', () => {
    expect(publicationTable('app.orders')).toBe('TABLE app.orders')
    expect(publicationTable('Order Lines')).toBe('TABLE "Order Lines"')
    expect(publicationTable('app.orders (id, total) WHERE (total > 0)')).toBe(
      'TABLE app.orders (id, total) WHERE (total > 0)',
    )
    expect(() => publicationTable('a.b.c')).toThrow(/schema\.name/)
  })
  it('masks the password of a connection string', () => {
    expect(maskConnection('host=h dbname=d user=u password=s3cret port=5')).toBe(
      'host=h dbname=d user=u password=******** port=5',
    )
    expect(maskConnection("password='with space' host=h")).toBe('password=******** host=h')
    expect(maskConnection('postgresql://u:s3cret@h/d')).toBe('postgresql://u:********@h/d')
  })
})

describe('actions of the replication port', () => {
  it('describes what can be done', () => {
    const kinds = port.actionKinds(s)
    expect(kinds.map((k) => k.kind)).toEqual(['publication', 'subscription', 'slot'])
    expect(kinds[1]?.actions.map((a) => a.id)).toEqual([
      'create',
      'enable',
      'disable',
      'refresh',
      'alter',
      'drop',
    ])
    expect(kinds[0]?.actions.find((a) => a.id === 'drop')?.destructive).toBe(true)
  })

  it('creates, changes and drops a publication', async () => {
    const create = {
      kind: 'publication',
      action: 'create',
      values: { name: PUB, tables: 'app.orders (id, total) WHERE (total > 0)', publish: 'insert, update' },
    }
    const preview = await port.previewAction(s, create)
    expect(texts(preview)).toEqual([
      `CREATE PUBLICATION ${PUB} FOR TABLE app.orders (id, total) WHERE (total > 0) WITH (publish = 'insert, update');`,
    ])
    expect(await one(`SELECT count(*)::text FROM pg_publication WHERE pubname = '${PUB}'`)).toBe('0')
    expect(texts(await port.applyAction(s, create))).toEqual(texts(preview))
    expect(
      await one(`SELECT pubinsert::text || pubdelete::text FROM pg_publication WHERE pubname = '${PUB}'`),
    ).toBe('truefalse')
    const changed = await port.applyAction(s, {
      kind: 'publication',
      action: 'alter',
      name: PUB,
      values: {
        addTables: 'app.items',
        dropTables: 'app.orders',
        publish: 'insert, update, delete',
        viaRoot: 'true',
      },
    })
    expect(texts(changed)).toEqual([
      `ALTER PUBLICATION ${PUB} DROP TABLE app.orders;`,
      `ALTER PUBLICATION ${PUB} ADD TABLE app.items;`,
      `ALTER PUBLICATION ${PUB} SET (publish = 'insert, update, delete', publish_via_partition_root = true);`,
    ])
    expect(
      await one(`SELECT string_agg(tablename, ',') FROM pg_publication_tables WHERE pubname = '${PUB}'`),
    ).toBe('items')
    const report = await port.report(s)
    const pubs = report.sections.find((x) => x.id === 'publications')?.table
    expect(JSON.stringify(pubs?.rows)).toContain(PUB)
    await port.applyAction(s, { kind: 'publication', action: 'drop', name: PUB, values: {} })
    expect(await one(`SELECT count(*)::text FROM pg_publication WHERE pubname = '${PUB}'`)).toBe('0')
  })

  it('creates a subscription without connecting, and never shows or logs its password', async () => {
    log.entries.length = 0
    const create = {
      kind: 'subscription',
      action: 'create',
      values: {
        name: SUB,
        connection: 'host=192.0.2.1 dbname=shop user=repl password=s3cret-Sub',
        publications: 'pub_a\npub_b',
        connect: 'false',
        with: 'disable_on_error = true',
      },
    }
    const done = await port.applyAction(s, create)
    expect(texts(done)).toEqual([
      `CREATE SUBSCRIPTION ${SUB} CONNECTION 'host=192.0.2.1 dbname=shop user=repl password=********' PUBLICATION pub_a, pub_b WITH (connect = false, disable_on_error = true);`,
    ])
    expect(await one(`SELECT subconninfo FROM pg_subscription WHERE subname = '${SUB}'`)).toContain(
      's3cret-Sub',
    )
    expect(await one(`SELECT subenabled::text FROM pg_subscription WHERE subname = '${SUB}'`)).toBe('false')
    const changed = await port.applyAction(s, {
      kind: 'subscription',
      action: 'alter',
      name: SUB,
      values: {
        connection: 'host=192.0.2.1 dbname=shop password=other-S3cret',
        publications: 'pub_c',
        refresh: 'false',
      },
    })
    expect(texts(changed)).toEqual([
      `ALTER SUBSCRIPTION ${SUB} CONNECTION 'host=192.0.2.1 dbname=shop password=********';`,
      `ALTER SUBSCRIPTION ${SUB} SET PUBLICATION pub_c WITH (refresh = false);`,
    ])
    expect(await one(`SELECT subpublications::text FROM pg_subscription WHERE subname = '${SUB}'`)).toBe(
      '{pub_c}',
    )
    const logged = JSON.stringify(log.entries)
    expect(logged).not.toMatch(/s3cret/i)
    expect(log.entries.filter((e) => e.redacted === true).length).toBe(2)
    // the report never reads the connection string
    expect(JSON.stringify(await port.report(s))).not.toMatch(/s3cret/i)
  })

  it('drops a subscription leaving the slot where the publisher cannot be reached', async () => {
    const preview = await port.previewAction(s, {
      kind: 'subscription',
      action: 'drop',
      name: SUB,
      values: { keepSlot: 'true' },
    })
    expect(texts(preview)).toEqual([
      `ALTER SUBSCRIPTION ${SUB} DISABLE;`,
      `ALTER SUBSCRIPTION ${SUB} SET (slot_name = NONE);`,
      `DROP SUBSCRIPTION ${SUB};`,
    ])
    await port.applyAction(s, {
      kind: 'subscription',
      action: 'drop',
      name: SUB,
      values: { keepSlot: 'true' },
    })
    expect(await one(`SELECT count(*)::text FROM pg_subscription WHERE subname = '${SUB}'`)).toBe('0')
  })

  it('creates and drops a physical slot', async () => {
    await port.applyAction(s, { kind: 'slot', action: 'create', values: { name: SLOT, type: 'physical' } })
    expect(await one(`SELECT slot_type FROM pg_replication_slots WHERE slot_name = '${SLOT}'`)).toBe(
      'physical',
    )
    await port.applyAction(s, { kind: 'slot', action: 'drop', name: SLOT, values: {} })
    expect(await one(`SELECT count(*)::text FROM pg_replication_slots WHERE slot_name = '${SLOT}'`)).toBe('0')
  })

  it('refuses what it does not know and reports what the server refuses', async () => {
    await expect(
      port.previewAction(s, { kind: 'publication', action: 'alter', name: 'x', values: {} }),
    ).rejects.toThrow(/Nothing to change/)
    await expect(
      port.previewAction(s, { kind: 'nonsense', action: 'drop', name: 'x', values: {} }),
    ).rejects.toThrow(/no "nonsense"/)
    await expect(
      port.previewAction(s, {
        kind: 'publication',
        action: 'create',
        values: { name: 'p', publish: 'select' },
      }),
    ).rejects.toThrow(/not "select"/)
    await expect(
      port.applyAction(s, { kind: 'publication', action: 'drop', name: 'bma_no_such_pub', values: {} }),
    ).rejects.toThrow()
    await expect(
      port.previewAction(s, {
        kind: 'subscription',
        action: 'create',
        values: { name: 'x', connection: 'c', publications: 'p', with: 'a; drop = 1' },
      }),
    ).rejects.toThrow(/Not an option/)
  })
})
