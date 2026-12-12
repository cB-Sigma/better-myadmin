import { describe, expect, it } from 'vitest'
import { headingActions, nodeActions, parentOf } from './actions.ts'

const schema = {
  server: 1,
  path: [
    { kind: 'database', name: 'd' },
    { kind: 'schema', name: 's' },
  ],
}
const seq = { server: 1, path: [...schema.path, { kind: 'sequence', name: 'q' }] }

describe("a tree node's menu", () => {
  it('offers only what the server listed', () => {
    expect(nodeActions(seq, 'sequence')).toEqual([])
    expect(nodeActions(seq, 'sequence', [])).toEqual([])
    expect(nodeActions(seq, 'sequence', ['drop'])).toEqual([
      { action: 'drop', kind: 'sequence', target: seq },
    ])
    expect(nodeActions(seq, 'sequence', ['alter', 'rename', 'drop', 'other']).map((a) => a.action)).toEqual([
      'alter',
      'drop',
    ])
    // a kind that can only be renamed still has its form
    expect(nodeActions(seq, 'sequence', ['rename']).map((a) => a.action)).toEqual(['alter'])
  })
  it('offers a new object under a heading whose kind can be made', () => {
    expect(headingActions(schema, 'sequence', ['create'])).toEqual([
      { action: 'create', kind: 'sequence', target: schema },
    ])
    expect(headingActions(schema, 'function', [])).toEqual([])
  })
  it('knows the level a change is made in', () => {
    expect(parentOf({ action: 'create', kind: 'sequence', target: schema })).toEqual(schema)
    expect(parentOf({ action: 'drop', kind: 'sequence', target: seq })).toEqual(schema)
  })
})
