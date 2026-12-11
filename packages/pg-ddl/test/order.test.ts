import { describe, expect, it } from 'vitest'
import { type OrderNode, topoSort } from '../src/order.ts'

const n = (key: string, priority: number, deps: string[] = [], label = key): OrderNode => ({
  key,
  priority,
  label,
  deps: new Set(deps),
})
const keys = (nodes: OrderNode[]) => nodes.map((x) => x.key)

describe('topoSort', () => {
  it('orders by priority, then by label, whatever order the nodes come in', () => {
    const nodes = [n('t2', 2), n('s', 1), n('t1', 2), n('x', 0)]
    expect(keys(topoSort(nodes))).toEqual(['x', 's', 't1', 't2'])
    expect(keys(topoSort([...nodes].reverse()))).toEqual(['x', 's', 't1', 't2'])
  })

  it('puts a node after what it needs, even of a later kind', () => {
    expect(
      keys(
        topoSort([n('view', 1, ['constraint']), n('table', 0), n('constraint', 5, ['table']), n('other', 2)]),
      ),
    ).toEqual(['table', 'other', 'constraint', 'view'])
  })

  it('ignores what is not there and a node that names itself', () => {
    expect(keys(topoSort([n('a', 0, ['a', 'gone']), n('b', 0, ['a'])]))).toEqual(['a', 'b'])
  })

  it('hands a loop to the breaker, which may add nodes', () => {
    const table = n('table', 1, ['function'])
    const fn = n('function', 0, ['table'])
    const seen: string[][] = []
    const out = topoSort([table, fn], (cycle) => {
      seen.push(keys(cycle))
      table.deps.delete('function')
      return [n('default', 2, ['table', 'function'])]
    })
    expect(seen).toEqual([['function', 'table']])
    expect(keys(out)).toEqual(['table', 'function', 'default'])
  })

  it('drops one edge of a loop nobody breaks, and says which', () => {
    const dropped: string[] = []
    const out = topoSort(
      [n('a', 0, ['b']), n('b', 0, ['c']), n('c', 0, ['a']), n('d', 0, ['a'])],
      undefined,
      (from, to) => dropped.push(`${from.key}>${to.key}`),
    )
    expect(dropped).toEqual(['a>b'])
    expect(keys(out)).toEqual(['a', 'c', 'b', 'd'])
  })
})
