import { describe, expect, it } from 'vitest'
import { compareGroups, keptDestroys, scriptOf } from './model.ts'

const st = (object: string, text: string, safety: string[], note = '') => ({
  query: { language: 'sql:postgresql', text },
  safety,
  note,
  object,
})
const result = {
  differences: [
    { object: 'app.orders', change: 'alter' as const },
    { object: 'app.old', change: 'drop' as const },
    { object: 'app.v', change: 'create' as const },
    { object: 'app.odd', change: 'alter' as const },
  ],
  statements: [
    st('app.orders', 'ALTER TABLE app.orders ADD COLUMN note text', ['metadata'], 'quick'),
    st('app.v', 'CREATE VIEW app.v AS SELECT 1;', ['metadata']),
    st('app.orders', 'CREATE INDEX ON app.orders (note)', ['scan']),
    st('app.old', 'DROP TABLE app.old', ['destructive']),
  ],
}

describe('a comparison as the page shows it', () => {
  it('groups the statements by object, in the order the first of each runs', () => {
    const groups = compareGroups(result)
    expect(groups.map((g) => [g.object, g.change, g.plan.steps.length])).toEqual([
      ['app.orders', 'alter', 2],
      ['app.v', 'create', 1],
      ['app.old', 'drop', 1],
      // a difference no statement was written for is still listed
      ['app.odd', 'alter', 0],
    ])
    expect(groups[0]?.plan).toEqual({
      warnings: [],
      classed: true,
      steps: [
        { sql: 'ALTER TABLE app.orders ADD COLUMN note text', classes: ['metadata'], note: 'quick' },
        { sql: 'CREATE INDEX ON app.orders (note)', classes: ['scan'], note: '' },
      ],
    })
  })

  it('names a group about something that is not a listed difference without a change', () => {
    const groups = compareGroups({
      differences: [],
      statements: [st('app.seq', 'ALTER SEQUENCE app.seq', [])],
    })
    expect(groups).toEqual([
      {
        object: 'app.seq',
        change: null,
        plan: {
          warnings: [],
          classed: true,
          steps: [{ sql: 'ALTER SEQUENCE app.seq', classes: [], note: '' }],
        },
      },
    ])
  })

  it('writes the kept groups in the order of the comparison, each statement ended once', () => {
    expect(scriptOf(result, new Set(['app.orders', 'app.v']))).toBe(
      [
        'ALTER TABLE app.orders ADD COLUMN note text;',
        'CREATE VIEW app.v AS SELECT 1;',
        'CREATE INDEX ON app.orders (note);',
      ].join('\n\n'),
    )
    expect(scriptOf(result, new Set())).toBe('')
  })

  it('knows when what is kept loses data', () => {
    expect(keptDestroys(result, new Set(['app.orders', 'app.v']))).toBe(false)
    expect(keptDestroys(result, new Set(['app.old']))).toBe(true)
  })
})
