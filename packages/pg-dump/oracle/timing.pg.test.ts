/**
 * Not a check: prints how fast Pagila is dumped and loaded in each form. Run with BMA_PG_TIMING=1.
 */
import { afterAll, describe, it } from 'vitest'
import { PAGILA, createFromTemplate, dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import type { DumpOptions } from '../src/index.ts'
import { dumpOf, restoredWithLoad } from './support.ts'

afterAll(dropCreatedDatabases)

describe.runIf(process.env.BMA_PG_TIMING === '1')('timings on Pagila', () => {
  it('dump and load, COPY and INSERT', async () => {
    const a = await createFromTemplate(PAGILA)
    const forms: Array<[string, DumpOptions]> = [
      ['COPY', {}],
      ['INSERT', { data: 'insert' }],
      ['INSERT x100', { data: 'insert', insert: { rowsPerInsert: 100 } }],
    ]
    for (const [label, options] of forms) {
      let rows = 0
      let t = performance.now()
      const script = await dumpOf(a, {
        ...options,
        onProgress: (p) => {
          rows = p.totalRows
        },
      })
      const dumped = performance.now() - t
      t = performance.now()
      await restoredWithLoad(script)
      const loaded = performance.now() - t
      const rate = (ms: number) => `${Math.round(ms)} ms, ${Math.round((rows / ms) * 1000)} rows/s`
      console.log(
        `${label}: ${rows} rows, ${(script.length / 1e6).toFixed(2)} MB; dump ${rate(dumped)}; load ${rate(loaded)}`,
      )
    }
  })
})
