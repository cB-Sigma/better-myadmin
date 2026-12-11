import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NO_INPUT, SESSION_VARIANTS, TYPE_SAMPLES } from './fixtures/type-samples.ts'
import { connect } from './support/client.ts'
import { psqlValue } from './support/docker.ts'
import { pgTarget } from './support/target.ts'
import {
  type BuiltinType,
  builtinTypes,
  directReader,
  fidelityRows,
  typeSql,
} from './support/type-fidelity.ts'

// The type-fidelity matrix (docs/architecture/18-multi-engine.md, testing; oracle O3), on the reader
// that exists today. The rows come from the live pg_type, so a major's new type fails "has samples".
const major = pgTarget().major
let client: pg.Client
let types: BuiltinType[]

beforeAll(async () => {
  client = await connect()
  types = await builtinTypes(client)
})
afterAll(async () => {
  await client.end()
})

const literalsOf = (name: string): string[] => {
  const s = TYPE_SAMPLES[name]!
  return [...s.literals, ...(s.later ?? []).filter(([since]) => major >= since).map(([, l]) => l)]
}

describe(`type fidelity on PostgreSQL ${major}`, () => {
  it('every built-in type of this server has samples, or is known to take no input', () => {
    const missing = types.filter((t) => !(t.name in TYPE_SAMPLES) && !(t.name in NO_INPUT)).map((t) => t.name)
    expect(missing).toEqual([])
  })

  it('every sampled type exists on this server, unless a later major added it', () => {
    const present = new Set(types.map((t) => t.name))
    const absent = Object.entries(TYPE_SAMPLES)
      .filter(([name, s]) => !present.has(name) && major >= (s.since ?? 0))
      .map(([name]) => name)
    expect(absent).toEqual([])
    const stale = Object.keys(NO_INPUT).filter((name) => !present.has(name))
    expect(stale).toEqual([])
  })

  it('the types listed as taking no input refuse it', async () => {
    for (const [name, { until }] of Object.entries(NO_INPUT)) {
      if (until !== undefined && major > until) continue
      await expect(client.query(`SELECT $1::${typeSql(name)}`, ['x']), name).rejects.toThrow()
    }
  })

  for (const variant of SESSION_VARIANTS) {
    it(`a stored value reads back as the output function prints it (${variant.name})`, async () => {
      const session = await connect()
      try {
        for (const [k, v] of Object.entries(variant.settings))
          await session.query('SELECT set_config($1, $2, false)', [k, v])
        const failures: string[] = []
        let checked = 0
        for (const type of types) {
          if (!(type.name in TYPE_SAMPLES)) continue
          const rows = await fidelityRows(session, directReader, type, literalsOf(type.name), {
            readBack: variant.readBack,
          })
          for (const r of rows) {
            checked++
            const where = `${type.name} ${JSON.stringify(r.literal)}`
            if (r.shown !== r.text)
              failures.push(
                `${where}: shown ${JSON.stringify(r.shown)}, output function ${JSON.stringify(r.text)}`,
              )
            if (r.shownArray !== r.textArray)
              failures.push(
                `${where}: array shown ${JSON.stringify(r.shownArray)}, output function ${JSON.stringify(r.textArray)}`,
              )
            if (r.columnType !== r.declaredType)
              failures.push(`${where}: column type ${r.columnType}, declared ${r.declaredType}`)
            // the printed form is input the server reads back to the same value
            if (!variant.readBack) continue
            if (r.reprinted !== r.text)
              failures.push(
                `${where}: printed ${JSON.stringify(r.text)} reads back as ${JSON.stringify(r.reprinted)}`,
              )
            if (r.sameValue !== null && r.sameValue !== 'true')
              failures.push(`${where}: printed form is a different value`)
          }
        }
        expect(failures).toEqual([])
        expect(checked).toBeGreaterThan(300)
      } finally {
        await session.end()
      }
    })
  }

  it('agrees with psql -XAtq on a spot check', async () => {
    const checks: Array<[string, string]> = [
      ['numeric', '123456789012345678901234567890.123456789012345678901234567890'],
      ['int8', '9223372036854775807'],
      ['timestamptz', '2024-02-29 12:34:56.789012+00'],
      ['bytea', '\\xdeadbeef'],
      ['jsonb', '{"b": 1, "a": [1, 2.50, null, true]}'],
      ['interval', '1 year 2 mons 3 days 04:05:06.789'],
    ]
    for (const [name, literal] of checks) {
      const sql = `SELECT '${literal.replaceAll("'", "''")}'::${typeSql(name)}`
      // both sessions with the same display settings: psql takes the server defaults, and so does this one
      const rows = await directReader.read(client, sql)
      expect(rows[0]![0], name).toBe(await psqlValue('postgres', sql))
    }
  })
})
