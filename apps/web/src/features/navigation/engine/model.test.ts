import type { ServerListEntry } from '@bettermyadmin/contracts'
import type { ObjectRef, TreeNode } from '@bettermyadmin/engine-api'
import { refKey } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { scopeRef } from '../../../lib/engine/ref.ts'
import {
  type EngineTreeState,
  type LoadedLevel,
  ancestorsToOpen,
  buildEngineRows,
  groupKey,
  headingsToOpen,
  kindsOf,
  listedKind,
  mergeLevel,
  nodeAddress,
  nodeHref,
} from './model.ts'
import { engineBadges, listedAsNeutral, serverEngine } from './servers.ts'

const n = (ref: ObjectRef, o: Partial<TreeNode> = {}): TreeNode => ({
  ref,
  kind: ref.path.at(-1)?.kind ?? 'server',
  label: ref.path.at(-1)?.name ?? '',
  icon: 's_db',
  hasChildren: true,
  features: [],
  ...o,
})
const below = (parent: ObjectRef, kind: string, name: string): ObjectRef => ({
  server: parent.server,
  path: [...parent.path, { kind, name }],
})

const root = scopeRef(1)
const shop = scopeRef(1, 'shop')
const pub = scopeRef(1, 'shop', 'public')
const tablesGroup = below(pub, 'group', 'tables')
const orders = below(pub, 'table', 'orders')
const ordersView = below(pub, 'view', 'orders')
const seq = below(pub, 'sequence', 'orders_id_seq')

function state(
  o: Partial<Omit<EngineTreeState, 'levels'>> & { levels: Array<[ObjectRef, LoadedLevel]> },
): EngineTreeState {
  return {
    root,
    expanded: new Set(),
    loading: new Set(),
    current: null,
    ...o,
    levels: new Map(o.levels.map(([r, l]) => [refKey(r), l])),
  }
}

describe('engine tree rows', () => {
  it('links namespaces, record containers and objects of a namespace, not groups', () => {
    expect(nodeHref(n(shop))).toBe('/s/1/db/shop/')
    expect(nodeHref(n(pub))).toBe('/s/1/db/shop/schema/public/')
    expect(nodeHref(n(orders))).toBe('/s/1/db/shop/schema/public/t/orders/')
    expect(nodeHref(n(ordersView, { features: ['browse'] }))).toBe('/s/1/db/shop/schema/public/t/orders/')
    // a view the role may not read has no table address: it gets the object page, which shows what it can
    expect(nodeHref(n(ordersView, { hasChildren: false }))).toBe('/s/1/db/shop/schema/public/o/view/orders')
    expect(nodeHref(n(tablesGroup, { hasChildren: true }))).toBeNull()
    expect(nodeHref(n(seq, { hasChildren: false }))).toBe(
      '/s/1/db/shop/schema/public/o/sequence/orders_id_seq',
    )
    expect(nodeHref(n(below(pub, 'function', 'add(a integer, b/c integer)'), { hasChildren: false }))).toBe(
      '/s/1/db/shop/schema/public/o/function/add(a%20integer%2C%20b%2Fc%20integer)',
    )
    // an index or a column of a table has no page
    expect(nodeHref(n(below(orders, 'index', 'orders_pkey'), { hasChildren: false }))).toBeNull()
    // a column of a table opens nothing even if it says so: there is no route below a table
    expect(nodeAddress(n(below(orders, 'column', 'id'), { features: ['open'] }))).toBeNull()
    expect(nodeHref(n(scopeRef(1, 'a/b', 'c d', 'e?')))).toBe('/s/1/db/a%2Fb/schema/c%20d/t/e%3F/')
  })

  it('opens the headings the ancestors of the shown object stand under', () => {
    // the schema of a table stands under "Schemas" where the database lists other kinds beside them
    expect(headingsToOpen(orders)).toEqual([groupKey(shop, 'schema')])
    expect(headingsToOpen(pub)).toEqual([])
    expect(headingsToOpen(shop)).toEqual([])
  })

  it('opens the list of a kind for a row that stands for all of that kind', () => {
    const group = (parent: ObjectRef, kind: string) =>
      n(below(parent, 'object-group', kind), {
        kind: 'object-group',
        hasChildren: false,
        features: [`list:${kind}`],
      })
    expect(listedKind(group(shop, 'foreign-server'))).toBe('foreign-server')
    expect(listedKind(n(orders))).toBeNull()
    expect(nodeHref(group(shop, 'foreign-server'))).toBe('/s/1/db/shop/objects/foreign-server')
    expect(nodeHref(group(pub, 'collation'))).toBe('/s/1/db/shop/schema/public/objects/collation')
  })

  it('flattens the expanded levels with depth, the schema level included', () => {
    const rows = buildEngineRows(
      state({
        levels: [
          [root, { nodes: [n(shop), n(scopeRef(1, 'crm'))], total: 2 }],
          [shop, { nodes: [n(pub), n(scopeRef(1, 'shop', 'audit'))], total: 2 }],
          [pub, { nodes: [n(tablesGroup, { label: 'Tables' })], total: 1 }],
          [tablesGroup, { nodes: [n(orders, { hasChildren: false })], total: 1 }],
        ],
        expanded: new Set([shop, pub, tablesGroup].map(refKey)),
        current: orders,
      }),
    )
    expect(
      rows.map((r) =>
        r.type === 'node' ? `${'  '.repeat(r.depth)}${r.node.label}${r.current ? ' *' : ''}` : r.type,
      ),
    ).toEqual(['shop *', '  public *', '    Tables', '      orders *', '  audit', 'crm'])
  })

  it('does not descend into a collapsed or unloaded node and marks loading', () => {
    const rows = buildEngineRows(
      state({
        levels: [
          [root, { nodes: [n(shop)], total: 1 }],
          [shop, { nodes: [n(pub)], total: 1 }],
        ],
        loading: new Set([refKey(shop)]),
      }),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'node', expanded: false, loading: true })
  })

  it('shows what is left to load, an empty level and an error', () => {
    const rows = buildEngineRows(
      state({
        levels: [
          [root, { nodes: [n(shop), n(scopeRef(1, 'crm'))], total: 40 }],
          [shop, { nodes: [], total: 0 }],
          [scopeRef(1, 'crm'), { nodes: [], total: null, error: 'permission denied' }],
        ],
        expanded: new Set([refKey(shop), refKey(scopeRef(1, 'crm'))]),
      }),
    )
    expect(rows.map((r) => r.type)).toEqual(['node', 'empty', 'node', 'error', 'more'])
    expect(rows.at(-1)).toMatchObject({ pos: 2, remaining: 38, depth: 0 })
    // an empty root shows nothing (the panel says so itself)
    expect(buildEngineRows(state({ levels: [[root, { nodes: [], total: 0 }]] }))).toEqual([])
  })

  it('a leaf is never expanded, whatever the state says', () => {
    const rows = buildEngineRows(
      state({
        levels: [[root, { nodes: [n(shop, { hasChildren: false })], total: 1 }]],
        expanded: new Set([refKey(shop)]),
      }),
    )
    expect(rows[0]).toMatchObject({ expanded: false })
  })

  it('opens the ancestors of the shown object and merges pages without repeats', () => {
    expect(ancestorsToOpen(orders)).toEqual([shop, pub])
    expect(ancestorsToOpen(shop)).toEqual([])
    const first = mergeLevel(undefined, { nodes: [n(shop)], total: 3 }, 0)
    const second = mergeLevel(first, { nodes: [n(shop), n(scopeRef(1, 'crm'))], total: 3 }, 1)
    expect(second.nodes.map((x) => x.label)).toEqual(['shop', 'crm'])
    expect(mergeLevel(second, { nodes: [n(scopeRef(1, 'z'))], total: 1 }, 0).nodes).toHaveLength(1)
  })
})

describe('a level that mixes kinds', () => {
  const schema = scopeRef(1, 'shop', 'public')
  const nodes = [
    n(below(schema, 'table', 'orders'), { features: ['browse'] }),
    n(below(schema, 'view', 'big'), { features: ['browse'] }),
    n(below(schema, 'table', 'customers'), { features: ['browse'] }),
    n(below(schema, 'sequence', 'seq'), { hasChildren: false }),
  ]
  const state = (expanded: string[], current: ObjectRef | null = null): EngineTreeState => ({
    root: schema,
    levels: new Map<string, LoadedLevel>([[refKey(schema), { nodes, total: 4 }]]),
    expanded: new Set(expanded),
    loading: new Set(),
    current,
  })

  it('lists its kinds in order of first appearance', () => {
    expect(kindsOf(nodes)).toEqual(['table', 'view', 'sequence'])
    expect(kindsOf(nodes.slice(0, 1))).toEqual(['table'])
  })

  it('shows a heading per kind with its count, closed until opened', () => {
    const closed = buildEngineRows(state([]))
    expect(closed.map((r) => (r.type === 'group' ? `${r.kind}:${r.count}` : r.type))).toEqual([
      'table:2',
      'view:1',
      'sequence:1',
    ])
    const open = buildEngineRows(state([groupKey(schema, 'table')]))
    expect(
      open.map((r) => (r.type === 'group' ? r.kind : r.type === 'node' ? r.node.label : r.type)),
    ).toEqual(['table', 'orders', 'customers', 'view', 'sequence'])
  })

  it("shows the server's headings with their whole counts, and their children as levels of their own", () => {
    const heading = (kind: string, count: number, actions?: string[]) =>
      ({
        ref: schema,
        kind: 'group',
        label: kind,
        icon: 'group',
        hasChildren: count > 0,
        features: [],
        group: { kinds: [kind], count },
        ...(actions !== undefined ? { actions } : {}),
      }) as never
    const grouped = (expanded: string[], loaded = true): EngineTreeState => ({
      root: schema,
      levels: new Map<string, LoadedLevel>([
        [
          refKey(schema),
          {
            nodes: [heading('table', 700), heading('view', 0), heading('sequence', 0, ['create'])],
            total: null,
          },
        ],
        ...(loaded
          ? ([
              [groupKey(schema, 'table'), { nodes: nodes.filter((x) => x.kind === 'table'), total: 700 }],
            ] as const)
          : []),
      ]),
      expanded: new Set(expanded),
      loading: new Set(),
      current: null,
    })
    // an empty heading is shown only where something can be made under it
    expect(
      buildEngineRows(grouped([])).map((r) =>
        r.type === 'group' ? `${r.kind}:${r.count}:${r.partial}` : r.type,
      ),
    ).toEqual(['table:700:false', 'sequence:0:false'])
    const open = buildEngineRows(grouped([groupKey(schema, 'table')]))
    expect(open.map((r) => (r.type === 'node' ? r.node.label : r.type))).toEqual([
      'group',
      'orders',
      'customers',
      'more',
      'group',
    ])
    expect(open.find((r) => r.type === 'more')).toMatchObject({ pos: 2, remaining: 698, kinds: ['table'] })
    expect(open[0]).toMatchObject({ kinds: ['table'], parent: schema, actions: [] })
    expect(open.at(-1)).toMatchObject({ actions: ['create'], expanded: false })
    // open before its children arrived: the heading alone
    expect(buildEngineRows(grouped([groupKey(schema, 'table')], false))).toHaveLength(2)
  })

  it('marks a view as the shown object although its address says table', () => {
    const rows = buildEngineRows(state([groupKey(schema, 'view')], scopeRef(1, 'shop', 'public', 'big')))
    const big = rows.find((r) => r.type === 'node' && r.node.label === 'big')
    expect(big).toMatchObject({ current: true })
  })
})

describe('the engine of the listed servers', () => {
  const LABELS: Record<string, string> = { postgresql: 'PostgreSQL', mongodb: 'MongoDB' }
  const s = (index: number, engine?: string): ServerListEntry =>
    ({
      index,
      label: `srv${index}`,
      authType: 'cookie',
      ...(engine === undefined ? {} : { engine: { id: engine, label: LABELS[engine] ?? engine } }),
    }) as ServerListEntry

  it('names engines only when there is more than one', () => {
    expect(engineBadges([s(1), s(2)]).size).toBe(0)
    expect(engineBadges([s(1, 'postgresql'), s(2, 'postgresql')]).size).toBe(0)
    expect([...engineBadges([s(1), s(2, 'postgresql'), s(3, 'mongodb')])]).toEqual([
      [1, 'MySQL'],
      [2, 'PostgreSQL'],
      [3, 'MongoDB'],
    ])
  })

  it('knows from the list alone which servers the neutral pages serve', () => {
    expect(listedAsNeutral(undefined, 1)).toBe(false)
    expect(listedAsNeutral([s(1), s(2, 'postgresql')], 1)).toBe(false)
    expect(listedAsNeutral([s(1), s(2, 'postgresql')], 2)).toBe(true)
    expect(listedAsNeutral([s(1), s(2, 'postgresql')], 3)).toBe(false)
  })

  it('takes the engine from the scope, then the list, then MySQL', () => {
    expect(serverEngine(undefined, 1, undefined).pmaPages).toBe(true)
    expect(serverEngine([s(1)], 1, undefined).pmaPages).toBe(true)
    expect(serverEngine([s(1, 'postgresql')], 1, undefined)).toMatchObject({
      engine: 'postgresql',
      pmaPages: false,
    })
    expect(serverEngine([s(1, 'postgresql')], 2, undefined).pmaPages).toBe(true)
    expect(
      serverEngine([s(1)], 1, {
        engine: 'postgresql',
        flavor: 'postgresql',
        namespaceLevels: ['database', 'schema'],
        neutral: {},
      }),
    ).toMatchObject({ pmaPages: false, hasSchemas: true })
    expect(
      serverEngine([s(1, 'postgresql')], 1, {
        engine: 'mysql',
        flavor: 'mariadb',
        namespaceLevels: ['database'],
      }),
    ).toMatchObject({ pmaPages: true, hasSchemas: false, flavor: 'mariadb' })
  })
})
