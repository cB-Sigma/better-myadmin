import type { DdlConnection } from '@bettermyadmin/pg-ddl'
import { describe, expect, it } from 'vitest'
import { type PlannedStatement, type Safety, apply } from '../src/index.ts'

const st = (sql: string, ...safety: Safety[]): PlannedStatement => ({ sql, safety, note: '', object: '' })

/** Records what is sent; fails on the statements named. */
function fake(failing: string[] = []): { conn: DdlConnection; sent: string[] } {
  const sent: string[] = []
  const conn = {
    query: async (sql: string) => {
      sent.push(sql)
      if (failing.includes(sql)) throw new Error(`no: ${sql}`)
      return { rows: [] }
    },
  } as unknown as DdlConnection
  return { conn, sent }
}

const statements = [
  st('a', 'metadata'),
  st('b', 'rewrite'),
  st('c', 'non-transactional', 'scan'),
  st('d', 'metadata'),
  st('e', 'non-transactional'),
]

describe('apply', () => {
  it('runs what can share a transaction in one, and the rest on its own', async () => {
    const { conn, sent } = fake()
    const report = await apply(conn, { statements })
    expect(sent).toEqual(['BEGIN', 'a', 'b', 'COMMIT', 'c', 'BEGIN', 'd', 'COMMIT', 'e'])
    expect(report).toEqual({
      ok: true,
      done: [0, 1, 2, 3, 4],
      failed: null,
      rolledBack: [],
      pending: [],
      advice: null,
    })
  })

  it('rolls the run back when a statement in it fails', async () => {
    const { conn, sent } = fake(['b'])
    const report = await apply(conn, { statements })
    expect(sent).toEqual(['BEGIN', 'a', 'b', 'ROLLBACK'])
    expect(report).toMatchObject({
      ok: false,
      done: [],
      rolledBack: [0],
      pending: [2, 3, 4],
      advice: 'Nothing was changed.',
    })
    expect(report.failed).toEqual({ index: 1, sql: 'b', message: 'no: b' })
  })

  it('says what is in effect when a later part fails', async () => {
    const { conn, sent } = fake(['d'])
    const report = await apply(conn, { statements })
    expect(sent).toEqual(['BEGIN', 'a', 'b', 'COMMIT', 'c', 'BEGIN', 'd', 'ROLLBACK'])
    expect(report).toMatchObject({ ok: false, done: [0, 1, 2], rolledBack: [], pending: [4] })
    expect(report.advice).toContain('3 of 5 statements are in effect')
  })

  it('a failed COMMIT takes its run with it', async () => {
    const { conn } = fake(['COMMIT'])
    const report = await apply(conn, { statements })
    expect(report).toMatchObject({ ok: false, done: [], rolledBack: [0], pending: [2, 3, 4] })
    expect(report.failed?.index).toBe(1)
  })

  it('warns about the invalid index a failed concurrent build leaves', async () => {
    const { conn } = fake(['CREATE INDEX CONCURRENTLY i ON t (a)'])
    const report = await apply(conn, {
      statements: [st('CREATE INDEX CONCURRENTLY i ON t (a)', 'non-transactional', 'scan')],
    })
    expect(report.advice).toContain('INVALID index')
  })

  it('an empty plan is done', async () => {
    const { conn, sent } = fake()
    expect((await apply(conn, { statements: [] })).ok).toBe(true)
    expect(sent).toEqual([])
  })
})
