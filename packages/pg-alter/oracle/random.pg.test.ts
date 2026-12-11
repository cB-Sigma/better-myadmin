/**
 * Random edits of a generated table: columns added, dropped, retyped, made NOT NULL or nullable,
 * given and losing defaults; checks, unique constraints and indexes coming and going. Every case
 * is built twice (before and after), planned, applied to a table that holds a row, and compared.
 * The generator is seeded: a failing case has a number and can be run again.
 */
import { afterAll, describe } from 'vitest'
import { dropCreatedDatabases } from '../../../tests/pg/support/database.ts'
import { type Scenario, scenarios } from './support.ts'

afterAll(dropCreatedDatabases)

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface TypeInfo {
  type: string
  sample: string
  defaults: string[]
  check: (c: string) => string
  /** types the column can become, with the USING expression when there is no implicit cast */
  widen: string[]
}
const TYPES: TypeInfo[] = [
  {
    type: 'integer',
    sample: '5',
    defaults: ['0', '7'],
    check: (c) => `${c} >= 0`,
    widen: ['bigint', 'numeric(12,2)'],
  },
  { type: 'bigint', sample: '5', defaults: ['0'], check: (c) => `${c} >= 0`, widen: ['numeric(20,0)'] },
  {
    type: 'smallint',
    sample: '5',
    defaults: ['1'],
    check: (c) => `${c} < 100`,
    widen: ['integer', 'bigint'],
  },
  {
    type: 'varchar(10)',
    sample: `'abc'`,
    defaults: [`'x'`],
    check: (c) => `length(${c}) < 100`,
    widen: ['varchar(40)', 'text'],
  },
  {
    type: 'text',
    sample: `'abc'`,
    defaults: [`'none'`],
    check: (c) => `${c} <> ''`,
    widen: ['varchar(200)'],
  },
  {
    type: 'numeric(8,2)',
    sample: '1.5',
    defaults: ['0'],
    check: (c) => `${c} >= 0`,
    widen: ['numeric(12,2)', 'numeric'],
  },
  {
    type: 'boolean',
    sample: 'true',
    defaults: ['false', 'true'],
    check: (c) => `${c} IS NOT NULL`,
    widen: [],
  },
  {
    type: 'date',
    sample: `'2021-02-03'`,
    defaults: ['CURRENT_DATE'],
    check: (c) => `${c} > '1900-01-01'`,
    widen: ['timestamp', 'timestamptz'],
  },
  {
    type: 'timestamptz',
    sample: `'2021-02-03 00:00+00'`,
    defaults: ['now()'],
    check: (c) => `${c} IS NOT NULL`,
    widen: [],
  },
]
const info = (type: string): TypeInfo =>
  TYPES.find((t) => t.type === type) ?? {
    type,
    sample: 'NULL',
    defaults: [],
    check: (c) => `${c} IS NOT NULL`,
    widen: [],
  }

interface Col {
  name: string
  type: string
  notNull: boolean
  def: string | null
  /** the value the row holds, as SQL */
  sample: string
}
interface Spec {
  columns: Col[]
  checks: Array<{ name: string; column: string }>
  uniques: Array<{ name: string; columns: string[] }>
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>
}

function sqlOf(s: Spec): string {
  const cols = s.columns.map(
    (c) => `${c.name} ${c.type}${c.def !== null ? ` DEFAULT ${c.def}` : ''}${c.notNull ? ' NOT NULL' : ''}`,
  )
  const type = (name: string) => s.columns.find((c) => c.name === name)?.type ?? 'integer'
  return [
    `CREATE TABLE t (${cols.join(', ')});`,
    ...s.checks.map(
      (k) => `ALTER TABLE t ADD CONSTRAINT ${k.name} CHECK (${info(type(k.column)).check(k.column)});`,
    ),
    ...s.uniques.map((u) => `ALTER TABLE t ADD CONSTRAINT ${u.name} UNIQUE (${u.columns.join(', ')});`),
    ...s.indexes.map(
      (i) => `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${i.name} ON t (${i.columns.join(', ')});`,
    ),
  ].join('\n')
}

function generate(seed: number): Scenario {
  const r = rng(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)] as T
  let n = 0
  const column = (): Col => {
    const t = pick(TYPES)
    return {
      name: `c${++n}`,
      type: t.type,
      notNull: r() < 0.3,
      def: r() < 0.4 ? pick(t.defaults) : null,
      sample: t.sample,
    }
  }
  const a: Spec = { columns: [], checks: [], uniques: [], indexes: [] }
  const count = 3 + Math.floor(r() * 5)
  for (let i = 0; i < count; i++) a.columns.push(column())
  let k = 0
  const some = (s: Spec, max: number) => {
    const names = s.columns.map((c) => c.name)
    const out: string[] = []
    for (let i = 0; i < max && names.length > 0; i++)
      out.push(...names.splice(Math.floor(r() * names.length), 1))
    return out
  }
  const addCheck = (s: Spec) => s.checks.push({ name: `k${++k}`, column: pick(s.columns).name })
  const addUnique = (s: Spec) =>
    s.uniques.push({ name: `u${++k}`, columns: some(s, 1 + Math.floor(r() * 2)) })
  const addIndex = (s: Spec) =>
    s.indexes.push({ name: `i${++k}`, columns: some(s, 1 + Math.floor(r() * 2)), unique: r() < 0.2 })
  if (r() < 0.6) addCheck(a)
  if (r() < 0.5) addUnique(a)
  if (r() < 0.7) addIndex(a)
  if (r() < 0.3) addIndex(a)

  const b: Spec = structuredClone(a)
  const using: Record<string, string> = {}
  const edits: string[] = []
  const steps = 2 + Math.floor(r() * 5)
  for (let i = 0; i < steps; i++) {
    const roll = r()
    const c = pick(b.columns)
    if (roll < 0.18) {
      b.columns.push(column())
      // a new NOT NULL column needs a default for the row that exists
      const added = b.columns[b.columns.length - 1] as Col
      if (added.notNull && added.def === null) added.def = pick(info(added.type).defaults)
      edits.push('add')
    } else if (roll < 0.3 && b.columns.length > 2) {
      b.columns.splice(b.columns.indexOf(c), 1)
      b.checks = b.checks.filter((x) => x.column !== c.name)
      b.uniques = b.uniques.filter((x) => !x.columns.includes(c.name))
      b.indexes = b.indexes.filter((x) => !x.columns.includes(c.name))
      edits.push('drop')
    } else if (roll < 0.48) {
      const to = info(c.type).widen
      if (to.length > 0 && a.columns.some((x) => x.name === c.name)) {
        c.type = pick(to)
        // the default is written for the new type by whoever creates the table directly
        if (c.def !== null) c.def = info(c.type).defaults[0] ?? null
        edits.push('type')
      }
    } else if (roll < 0.6) {
      c.notNull = !c.notNull
      edits.push('null')
    } else if (roll < 0.72) {
      c.def = c.def === null ? (info(c.type).defaults[0] ?? null) : null
      edits.push('default')
    } else if (roll < 0.8) {
      addCheck(b)
      edits.push('check')
    } else if (roll < 0.86 && b.checks.length > 0) {
      b.checks.splice(Math.floor(r() * b.checks.length), 1)
      edits.push('uncheck')
    } else if (roll < 0.91) {
      addUnique(b)
      edits.push('unique')
    } else if (roll < 0.95 && b.uniques.length > 0) {
      b.uniques.splice(Math.floor(r() * b.uniques.length), 1)
      edits.push('ununique')
    } else if (roll < 0.98) {
      addIndex(b)
      edits.push('index')
    } else if (b.indexes.length > 0) {
      b.indexes.splice(Math.floor(r() * b.indexes.length), 1)
      edits.push('unindex')
    }
  }
  // a column that is new and NOT NULL needs a default for the row that exists
  for (const c of b.columns)
    if (c.notNull && c.def === null && !a.columns.some((x) => x.name === c.name))
      c.def = info(c.type).defaults[0] ?? null
  const kept = a.columns.filter((c) => b.columns.some((x) => x.name === c.name))
  const first = kept[0]
  return {
    name: `seed ${seed}: ${edits.join(', ') || 'nothing'}`,
    from: sqlOf(a),
    to: sqlOf(b),
    using,
    options: { lowLock: seed % 3 === 0, concurrently: seed % 4 === 0 },
    rows: `INSERT INTO t (${a.columns.map((c) => c.name).join(', ')}) VALUES (${a.columns.map((c) => c.sample).join(', ')});`,
    keeps: first
      ? [`SELECT count(*) FROM t WHERE ${first.name} IS NOT NULL`, '1']
      : ['SELECT count(*) FROM t', '1'],
  }
}

const SEEDS = Number(process.env.BMA_ALTER_SEEDS ?? 60)
describe('random column and constraint edits', () =>
  scenarios(Array.from({ length: SEEDS }, (_, i) => generate(1000 + i))))
