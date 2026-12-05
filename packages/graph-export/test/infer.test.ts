import { describe, expect, it } from 'vitest'
import {
  type DataCheck,
  type GColumn,
  type GSchema,
  type GTable,
  candidateId,
  commonPrefix,
  compatibleTypes,
  confidenceOf,
  extractJoins,
  findCandidates,
  nameMatch,
  scoreSuggestions,
  singular,
  snake,
} from '../src/index.ts'

const c = (name: string, type = 'int', nullable = false): GColumn => ({
  name,
  type,
  dataType: type
    .replace(/\(.*$/, '')
    .replace(/ unsigned$/, '')
    .trim(),
  nullable,
  comment: '',
  maxLength: /char\((\d+)\)/.test(type) ? Number(/char\((\d+)\)/.exec(type)?.[1]) : null,
  precision: null,
})
const t = (name: string, columns: GColumn[], primaryKey: string[], uniqueKeys: string[][] = []): GTable => ({
  name,
  view: false,
  comment: '',
  columns,
  primaryKey,
  uniqueKeys,
})

const shop: GSchema = {
  db: 'shop',
  tables: [
    t('customers', [c('id'), c('email', 'varchar(100)'), c('name', 'varchar(100)')], ['id'], [['email']]),
    t('orders', [c('id'), c('customer_id'), c('status', 'varchar(10)')], ['id']),
    t('products', [c('id'), c('sku', 'varchar(20)')], ['id'], [['sku']]),
    t('order_items', [c('order_id'), c('line_no'), c('product_id'), c('qty')], ['order_id', 'line_no']),
    t('shipments', [c('id'), c('order_id'), c('line_no')], ['id']),
    t('employees', [c('id'), c('manager_id', 'int', true), c('parent_id', 'int', true)], ['id']),
    t('notes', [c('id'), c('body', 'text'), c('owner')], ['id']),
  ],
  relations: [],
}
const ctx = (defaultDb: string | null = 'shop') => ({
  db: 'shop',
  defaultDb,
  tables: new Map(shop.tables.map((x) => [x.name, x.columns.map((y) => y.name)])),
})

describe('extractJoins', () => {
  it('reads a digest: backticks, spaced dots, aliases, placeholders', () => {
    const sql =
      'SELECT `o` . `id` , `c` . `name` FROM `orders` `o` JOIN `customers` `c` ON `o` . `customer_id` = `c` . `id` WHERE `o` . `status` = ? LIMIT ?'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'orders', right: 'customers', pairs: [['customer_id', 'id']] },
    ])
  })

  it('AS aliases, LEFT JOIN, database-qualified names and no default database', () => {
    const sql =
      'select * from shop.orders as o left join shop.customers as c on c.id = o.customer_id left join other.products p on p.id = o.id'
    expect(extractJoins(sql, ctx(null))).toEqual([
      { left: 'orders', right: 'customers', pairs: [['customer_id', 'id']] },
    ])
  })

  it('ignores tables of another default database', () => {
    expect(
      extractJoins('SELECT 1 FROM orders o JOIN customers c ON o.customer_id = c.id', ctx('other')),
    ).toEqual([])
  })

  it('comma joins with the condition in WHERE, and unqualified columns that only one table has', () => {
    const sql = 'SELECT * FROM orders, customers WHERE customer_id = customers.id AND status = ?'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'orders', right: 'customers', pairs: [['customer_id', 'id']] },
    ])
  })

  it('USING', () => {
    const sql = 'SELECT * FROM order_items i JOIN shipments s USING (order_id, line_no)'
    expect(extractJoins(sql, ctx())).toEqual([
      {
        left: 'order_items',
        right: 'shipments',
        pairs: [
          ['order_id', 'order_id'],
          ['line_no', 'line_no'],
        ],
      },
    ])
  })

  it('a composite join keeps its equalities together', () => {
    const sql =
      'SELECT * FROM shipments s JOIN order_items i ON s.order_id = i.order_id AND s.line_no = i.line_no AND i.qty > ?'
    expect(extractJoins(sql, ctx())[0]?.pairs).toEqual([
      ['order_id', 'order_id'],
      ['line_no', 'line_no'],
    ])
  })

  it('a self-join is two references to one table', () => {
    const sql = 'SELECT * FROM employees e JOIN employees m ON e.manager_id = m.id'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'employees', right: 'employees', pairs: [['manager_id', 'id']] },
    ])
  })

  it('a derived table is skipped, the joins inside it and around it are read', () => {
    const sql =
      'SELECT * FROM (SELECT o.id, o.customer_id FROM orders o JOIN order_items i ON i.order_id = o.id) x JOIN customers c ON x.customer_id = c.id JOIN products p ON p.id = c.id'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'customers', right: 'products', pairs: [['id', 'id']] },
      { left: 'orders', right: 'order_items', pairs: [['id', 'order_id']] },
    ])
  })

  it('a correlated subquery sees the outer aliases', () => {
    const sql =
      'SELECT * FROM customers c WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.status = ?)'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'customers', right: 'orders', pairs: [['id', 'customer_id']] },
    ])
  })

  it('a digest cut off in the middle keeps what was read', () => {
    const sql =
      'SELECT * FROM `orders` `o` JOIN `customers` `c` ON `o` . `customer_id` = `c` . `id` JOIN `order_items` `i` ON `i` . `order_id` = `o` ...'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'orders', right: 'customers', pairs: [['customer_id', 'id']] },
    ])
  })

  it('does not read arithmetic, function calls, literals or FROM inside a function as joins', () => {
    for (const sql of [
      'SELECT * FROM orders o JOIN customers c ON o.customer_id + 1 = c.id',
      'SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id + 1',
      'SELECT * FROM orders o JOIN customers c ON f(o.customer_id) = c.id',
      'SELECT * FROM orders o JOIN customers c ON o.customer_id = 5',
      'SELECT EXTRACT(YEAR FROM o.status) FROM orders o WHERE o.id = ?',
      'SELECT * FROM orders o JOIN customers c ON o.customer_id > c.id',
      'not sql at all (((',
      '',
    ])
      expect(extractJoins(sql, ctx()), sql).toEqual([])
  })

  it('UPDATE with a join and UNION branches with their own tables', () => {
    expect(
      extractJoins('UPDATE orders o JOIN customers c ON o.customer_id = c.id SET o.status = ?', ctx()),
    ).toHaveLength(1)
    const sql =
      'SELECT o.id FROM orders o JOIN customers x ON o.customer_id = x.id UNION SELECT x.id FROM products x JOIN order_items i ON i.product_id = x.id'
    expect(extractJoins(sql, ctx())).toEqual([
      { left: 'orders', right: 'customers', pairs: [['customer_id', 'id']] },
      { left: 'products', right: 'order_items', pairs: [['id', 'product_id']] },
    ])
  })
})

describe('names', () => {
  it('snake, singular, commonPrefix', () => {
    expect(snake('customerId')).toBe('customer_id')
    expect(snake('HTTPRequestID')).toBe('http_request_id')
    expect(['customers', 'categories', 'boxes', 'addresses', 'status', 'order_items'].map(singular)).toEqual([
      'customer',
      'category',
      'box',
      'address',
      'status',
      'order_item',
    ])
    expect(commonPrefix(['wp_posts', 'wp_users', 'wp_post_meta'])).toBe('wp_')
    expect(commonPrefix(['orders', 'order_items', 'order_notes'])).toBe('')
    expect(commonPrefix(['a_x', 'a_y'])).toBe('')
  })

  it('nameMatch', () => {
    const o = { prefix: '', self: false, keyIsPrimary: true }
    expect(nameMatch('customer_id', 'customers', 'id', o)).toBe('table_key')
    expect(nameMatch('customerId', 'Customer', 'id', o)).toBe('table_key')
    expect(nameMatch('billing_customer_id', 'customers', 'id', o)).toBe('table_key')
    expect(nameMatch('id_customer', 'customers', 'id', o)).toBe('id_table')
    expect(nameMatch('category_id', 'categories', 'id', o)).toBe('table_key')
    expect(nameMatch('product_sku', 'products', 'sku', { ...o, keyIsPrimary: false })).toBe('table_key')
    expect(nameMatch('customer_id', 'customers', 'customer_id', o)).toBe('same_key')
    expect(nameMatch('id', 'customers', 'id', o)).toBeNull()
    expect(nameMatch('owner', 'owners', 'id', o)).toBe('table')
    expect(nameMatch('post_id', 'wp_posts', 'id', { ...o, prefix: 'wp_' })).toBe('table_key')
    expect(nameMatch('customer_id', 'orders', 'id', o)).toBeNull()
    expect(nameMatch('stomer_id', 'tomers', 'id', o)).toBeNull()
    expect(nameMatch('parent_id', 'employees', 'id', { ...o, self: true })).toBe('parent')
    expect(nameMatch('manager_id', 'employees', 'id', { ...o, self: true })).toBeNull()
  })
})

describe('types', () => {
  it('compatibleTypes', () => {
    expect(compatibleTypes(c('a', 'int'), c('b', 'int'))).toEqual([])
    expect(compatibleTypes(c('a', 'int'), c('b', 'int unsigned'))).toEqual(['signedness'])
    expect(compatibleTypes(c('a', 'int'), c('b', 'bigint'))).toEqual(['width'])
    expect(compatibleTypes(c('a', 'varchar(20)'), c('b', 'char(10)'))).toEqual(['length'])
    expect(compatibleTypes(c('a', 'int'), c('b', 'varchar(20)'))).toBeNull()
    expect(compatibleTypes(c('a', 'text'), c('b', 'text'))).toBeNull()
    expect(compatibleTypes(c('a', 'float'), c('b', 'float'))).toBeNull()
    expect(compatibleTypes(c('a', 'uuid'), c('b', 'char(36)'))).toEqual([])
  })
})

const q = (text: string, count = 1) => ({ text, schema: 'shop', count })

describe('findCandidates', () => {
  it('joins and names, in the direction of the unique key, with what they rest on', () => {
    const got = findCandidates(shop, [
      q('SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id', 40),
      q('SELECT c.name FROM customers c JOIN orders o ON c.id = o.customer_id WHERE o.id = ?', 2),
      q('SELECT * FROM employees e JOIN employees m ON e.manager_id = m.id', 3),
      q(
        'SELECT * FROM shipments s JOIN order_items i ON s.order_id = i.order_id AND s.line_no = i.line_no',
        5,
      ),
      // not a key on either side: nothing
      q('SELECT * FROM orders o JOIN notes n ON o.customer_id = n.owner', 9),
    ])
    const by = new Map(
      got.map((x) => [`${x.table}.${x.columns.join('+')}>${x.refTable}.${x.refColumns.join('+')}`, x]),
    )
    expect([...by.keys()].sort()).toEqual([
      'employees.manager_id>employees.id',
      'employees.parent_id>employees.id',
      'order_items.order_id>orders.id',
      'order_items.product_id>products.id',
      'orders.customer_id>customers.id',
      'shipments.order_id+line_no>order_items.order_id+line_no',
      'shipments.order_id>orders.id',
    ])
    expect(by.get('orders.customer_id>customers.id')).toMatchObject({
      join: { shapes: 2, executions: 42 },
      name: 'table_key',
      exactTypes: true,
      refPrimary: true,
    })
    expect(by.get('employees.manager_id>employees.id')).toMatchObject({
      join: { shapes: 1, executions: 3 },
      name: null,
    })
    expect(by.get('employees.parent_id>employees.id')).toMatchObject({ join: null, name: 'parent' })
    expect(by.get('shipments.order_id+line_no>order_items.order_id+line_no')?.join?.shapes).toBe(1)
  })

  it('leaves out columns that already have a relation, and views', () => {
    const schema: GSchema = {
      ...shop,
      relations: [
        {
          kind: 'fk',
          name: 'fk1',
          table: 'orders',
          columns: ['customer_id'],
          refTable: 'customers',
          refColumns: ['id'],
        },
      ],
    }
    const got = findCandidates(schema, [q('SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id')])
    expect(got.some((x) => x.table === 'orders')).toBe(false)
  })

  it('the same statement text counts as one shape', () => {
    const s = q('SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id', 3)
    const got = findCandidates(shop, [s, s]).find((x) => x.table === 'orders')
    expect(got?.join).toEqual({ shapes: 1, executions: 6 })
  })
})

describe('confidence', () => {
  const full: DataCheck = { sampled: 100, matched: 100, limited: false }
  const some: DataCheck = { sampled: 100, matched: 95, limited: false }
  const poor: DataCheck = { sampled: 100, matched: 20, limited: false }
  const empty: DataCheck = { sampled: 0, matched: 0, limited: false }
  const j = { shapes: 1, executions: 1 }

  it('the table of the formula', () => {
    expect(confidenceOf({ join: j, name: null }, full)).toBe('high')
    expect(confidenceOf({ join: j, name: 'table_key' }, full)).toBe('high')
    expect(confidenceOf({ join: j, name: null }, some)).toBe('medium')
    expect(confidenceOf({ join: j, name: 'table_key' }, empty)).toBe('medium')
    expect(confidenceOf({ join: j, name: null }, empty)).toBe('low')
    expect(confidenceOf({ join: j, name: null }, null)).toBe('low')
    expect(confidenceOf({ join: j, name: 'table_key' }, poor)).toBe('low')
    expect(confidenceOf({ join: null, name: 'table_key' }, full)).toBe('medium')
    expect(confidenceOf({ join: null, name: 'table_key' }, some)).toBe('low')
    expect(confidenceOf({ join: null, name: 'table_key' }, empty)).toBe('low')
    expect(confidenceOf({ join: null, name: 'table_key' }, null)).toBe('low')
    expect(confidenceOf({ join: null, name: 'table_key' }, poor)).toBeNull()
    expect(confidenceOf({ join: null, name: null }, full)).toBeNull()
  })

  it('high and medium are selected, low is not; two equal parents are ambiguous', () => {
    const schema: GSchema = {
      db: 'shop',
      tables: [
        t('orders', [c('order_id'), c('x')], ['order_id']),
        t('archived_orders', [c('order_id')], ['order_id']),
        t('lines', [c('id'), c('order_id')], ['id']),
      ],
      relations: [],
    }
    const cands = findCandidates(schema, [])
    expect(cands.map((x) => `${x.table}>${x.refTable}`).sort()).toEqual([
      'lines>archived_orders',
      'lines>orders',
    ])
    const all = scoreSuggestions(cands, new Map(cands.map((x) => [x.id, full])))
    expect(all.map((s) => [s.confidence, s.ambiguous, s.selected])).toEqual([
      ['medium', true, false],
      ['medium', true, false],
    ])
    // the values decide: only one parent holds them
    const one = scoreSuggestions(
      cands,
      new Map(cands.map((x) => [x.id, x.refTable === 'orders' ? full : poor])),
    )
    expect(one.map((s) => [s.refTable, s.confidence, s.ambiguous, s.selected])).toEqual([
      ['orders', 'medium', false, true],
    ])
  })

  it('of the two directions of a one-to-one pair the one that references the primary key stays', () => {
    const schema: GSchema = {
      db: 'shop',
      tables: [t('users', [c('id')], ['id']), t('profiles', [c('id'), c('user_id')], ['id'], [['user_id']])],
      relations: [],
    }
    const cands = findCandidates(schema, [q('SELECT * FROM users u JOIN profiles p ON p.user_id = u.id')])
    expect(cands.map((x) => x.id).sort()).toEqual(
      [
        candidateId('profiles', ['user_id'], 'users', ['id']),
        candidateId('users', ['id'], 'profiles', ['user_id']),
      ].sort(),
    )
    const got = scoreSuggestions(
      cands,
      new Map(cands.map((x) => [x.id, { sampled: 5, matched: 5, limited: false }])),
    )
    expect(got.map((s) => [s.table, s.refTable, s.confidence, s.selected])).toEqual([
      ['profiles', 'users', 'high', true],
    ])
  })

  it('is deterministic', () => {
    const samples = [q('SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id', 4)]
    const run = () => {
      const cands = findCandidates(shop, samples)
      return JSON.stringify(scoreSuggestions(cands, new Map(cands.map((x) => [x.id, full]))))
    }
    expect(run()).toBe(run())
  })
})
