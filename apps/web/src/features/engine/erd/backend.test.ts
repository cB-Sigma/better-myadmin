import type { EngineDesignerResponse } from '@bettermyadmin/contracts'
import { describe, expect, it } from 'vitest'
import { addAsk, dropAsk, engineDesigner } from './backend'

const data = {
  tables: [
    { db: 'shop', table: 'orders' },
    { db: 'my.schema', table: 'log' },
  ],
  relations: [
    {
      constraint: 'orders_customer_id_fkey',
      masterTable: 'shop.orders',
      masterField: 'customer_id',
      foreignTable: 'shop.customers',
      foreignField: 'id',
    },
    {
      constraint: 'log_order_fkey',
      masterTable: 'my.schema.log',
      masterField: 'order_id',
      foreignTable: 'shop.orders',
      foreignField: 'id',
    },
  ],
} as unknown as EngineDesignerResponse

describe('relation requests of the canvas', () => {
  it('takes the first column picked as the referenced one', () => {
    expect(
      addAsk({
        DB1: 'shop',
        T1: 'customers',
        F1: 'id',
        DB2: 'audit',
        T2: 'log',
        F2: 'customer_id',
        on_delete: 'CASCADE',
        on_update: 'nix',
      }),
    ).toEqual({
      action: 'add',
      source: { owner: 'audit', table: 'log', field: 'customer_id' },
      target: { owner: 'shop', table: 'customers', field: 'id' },
      onDelete: 'CASCADE',
    })
  })

  it('finds the constraint of a relation line, whatever dots the names have', () => {
    expect(dropAsk(data, { T1: 'shop.customers', F1: 'id', T2: 'shop.orders', F2: 'customer_id' })).toEqual({
      action: 'drop',
      owner: 'shop',
      table: 'orders',
      constraint: 'orders_customer_id_fkey',
    })
    expect(dropAsk(data, { T1: 'shop.orders', F1: 'id', T2: 'my.schema.log', F2: 'order_id' })).toEqual({
      action: 'drop',
      owner: 'my.schema',
      table: 'log',
      constraint: 'log_order_fkey',
    })
    expect(dropAsk(data, { T1: 'shop.orders', F1: 'id', T2: 'shop.gone', F2: 'x' })).toBeNull()
    expect(dropAsk(null, { T1: 'a', F1: 'b', T2: 'c', F2: 'd' })).toBeNull()
  })
})

describe('the Designer backend of an engine-neutral server', () => {
  const make = (schema?: string) =>
    engineDesigner({
      ns: {
        server: 2,
        path: [
          { kind: 'database', name: 'my db' },
          ...(schema !== undefined ? [{ kind: 'schema', name: schema }] : []),
        ],
      },
      loaded: { current: null },
      confirm: () => Promise.reject(new Error('unused')),
      go: () => {},
      onError: () => {},
    })

  it('links to the pages of the same server, database and schema', () => {
    const be = make('shop')
    const r = { server: 2, db: 'my db' }
    expect(be.hrefs.designer(r)).toBe('/s/2/db/my%20db/schema/shop/designer')
    expect(be.hrefs.structure(2, 'audit', 'log')).toBe('/s/2/db/my%20db/schema/audit/t/log/structure')
    expect(be.hrefs.sql(r)).toBe('/s/2/db/my%20db/schema/shop/sql')
    expect(make().hrefs.designer(r)).toBe('/s/2/db/my%20db/designer')
  })

  it('prints the schema only when the canvas has tables of several', () => {
    const be = make()
    expect(be.owner('shop', new Set(['shop']))).toBe('')
    expect(be.owner('shop', new Set(['shop', 'audit']))).toBe('shop')
  })

  it('keeps the canvases of a database and of its schemas apart, and has no MySQL-only parts', () => {
    expect(make('shop').keys).not.toEqual(make().keys)
    expect(make().features).toEqual({ displayField: false, schemaExport: false, help: false })
  })
})
