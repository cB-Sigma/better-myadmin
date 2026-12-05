import type { Cell, GColumn, GRelation, GSchema, GTable, RowSource } from '../src/index.ts'

/**
 * The schema the format tests share: composite keys and references, a self reference, a junction
 * table, a table without a primary key, a reference to a unique key that is not the primary key,
 * every type class, names with spaces, backticks, non-ASCII letters and reserved words, comments.
 * {@link fixtureSql} creates the same thing on a server: the integration tests compare the two.
 */
const col = (name: string, type: string, extra: Partial<GColumn> = {}): GColumn => {
  const dataType = (/^[a-z]+/i.exec(type)?.[0] ?? '').toLowerCase()
  const len = /^(?:var)?(?:char|binary)\((\d+)\)/i.exec(type)
  const dec = /^decimal\((\d+)/i.exec(type)
  return {
    name,
    type,
    dataType,
    nullable: true,
    comment: '',
    maxLength: len !== null ? Number(len[1]) : null,
    precision: dec !== null ? Number(dec[1]) : null,
    ...extra,
  }
}
const nn = { nullable: false }

const customer: GTable = {
  name: 'customer',
  view: false,
  comment: 'People who buy',
  primaryKey: ['id'],
  uniqueKeys: [['email']],
  columns: [
    col('id', 'int unsigned', nn),
    col('email', 'varchar(255)', { ...nn, comment: 'Login name' }),
    col('full name', 'varchar(100)'),
    col('active', 'tinyint(1)'),
    col('balance', 'decimal(10,2)'),
    col('big', 'decimal(30,10)'),
    col('joined', 'date'),
    col('last_login', 'datetime'),
    col('wake', 'time'),
    col('born', 'year'),
    col('avatar', 'blob'),
    col('prefs', 'json'),
    col('tier', "enum('free','pro','it''s')"),
    col('tags', "set('a','b')"),
    col('loc', 'point'),
    col('flags', 'bit(8)'),
    col('score', 'double'),
    col('visits', 'bigint unsigned'),
  ],
}
const order: GTable = {
  name: 'order',
  view: false,
  comment: '',
  primaryKey: ['id'],
  uniqueKeys: [],
  columns: [
    col('id', 'bigint', nn),
    col('customer_id', 'int unsigned'),
    col('parent_id', 'bigint'),
    col('placed_at', 'timestamp', nn),
  ],
}
const product: GTable = {
  name: 'product',
  view: false,
  comment: '',
  primaryKey: ['sku', 'rev'],
  uniqueKeys: [],
  columns: [
    col('sku', 'varchar(20)', nn),
    col('rev', 'int', nn),
    col('名前', 'varchar(64)'),
    col('back`tick', 'int'),
  ],
}
const orderLine: GTable = {
  name: 'order_line',
  view: false,
  comment: '',
  primaryKey: ['order_id', 'sku', 'rev'],
  uniqueKeys: [],
  columns: [
    col('order_id', 'bigint', nn),
    col('sku', 'varchar(20)', nn),
    col('rev', 'int', nn),
    col('qty', 'smallint', nn),
  ],
}
const tag: GTable = {
  name: 'tag',
  view: false,
  comment: '',
  primaryKey: ['id'],
  uniqueKeys: [],
  columns: [col('id', 'int', nn), col('label', 'varchar(32)', nn)],
}
const productTag: GTable = {
  name: 'product_tag',
  view: false,
  comment: '',
  primaryKey: ['sku', 'rev', 'tag_id'],
  uniqueKeys: [],
  columns: [col('sku', 'varchar(20)', nn), col('rev', 'int', nn), col('tag_id', 'int', nn)],
}
const auditLog: GTable = {
  name: 'audit log',
  view: false,
  comment: '',
  primaryKey: [],
  uniqueKeys: [],
  columns: [col('customer_id', 'int unsigned'), col('note', 'text'), col('at', 'datetime')],
}
const coupon: GTable = {
  name: 'coupon',
  view: false,
  comment: '',
  primaryKey: ['code'],
  uniqueKeys: [],
  columns: [col('code', 'char(8)', nn), col('customer_email', 'varchar(255)')],
}

const fk = (
  name: string,
  table: string,
  columns: string[],
  refTable: string,
  refColumns: string[],
): GRelation => ({
  kind: 'fk',
  name,
  table,
  columns,
  refTable,
  refColumns,
})

export const SCHEMA: GSchema = {
  db: 'shop',
  tables: [auditLog, coupon, customer, order, orderLine, product, productTag, tag],
  relations: [
    fk('fk_audit_customer', 'audit log', ['customer_id'], 'customer', ['id']),
    fk('fk_coupon_email', 'coupon', ['customer_email'], 'customer', ['email']),
    fk('fk_order_customer', 'order', ['customer_id'], 'customer', ['id']),
    fk('fk_order_parent', 'order', ['parent_id'], 'order', ['id']),
    fk('fk_line_order', 'order_line', ['order_id'], 'order', ['id']),
    fk('fk_line_product', 'order_line', ['sku', 'rev'], 'product', ['sku', 'rev']),
    fk('fk_pt_product', 'product_tag', ['sku', 'rev'], 'product', ['sku', 'rev']),
    fk('fk_pt_tag', 'product_tag', ['tag_id'], 'tag', ['id']),
  ],
}

type V = string | Buffer | null
const b = (v: V): Cell => (v === null ? null : Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'))

/** The rows, as the server sends them (text; binary and BIT as bytes; geometry as WKT). */
export const ROWS: Record<string, V[][]> = {
  customer: [
    [
      '1',
      'ann@example.org',
      "Ann O'Hara",
      '1',
      '10.50',
      '12345678901234567890.1234567890',
      '2024-02-29',
      '2024-03-01 08:15:00',
      '07:30:00',
      '1990',
      Buffer.from([0, 255, 16]),
      '{"b": [1, 2], "a": "x"}',
      'pro',
      'a,b',
      'POINT(1 2)',
      Buffer.from([5]),
      '1.5e20',
      '18446744073709551615',
    ],
    [
      '2',
      'bob@example.org',
      'Bob "the builder"\nJr. <b&b>',
      '0',
      '-3.00',
      null,
      '0000-00-00',
      null,
      '838:59:59',
      null,
      null,
      null,
      "it's",
      '',
      null,
      null,
      null,
      null,
    ],
    [
      '3',
      'ünï@example.org',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ],
  ],
  order: [
    ['100', '1', null, '2024-03-01 09:00:00'],
    ['101', '1', '100', '2024-03-02 10:30:00'],
    ['102', null, null, '2024-03-03 00:00:00'],
  ],
  product: [
    ['A-1', '1', '椅子', '7'],
    ['A-1', '2', null, null],
    ['B 2/x', '1', 'Tisch & Stuhl', null],
  ],
  order_line: [
    ['100', 'A-1', '1', '2'],
    ['100', 'B 2/x', '1', '1'],
    ['101', 'A-1', '2', '5'],
  ],
  tag: [
    ['1', 'new'],
    ['2', 'sale'],
  ],
  product_tag: [
    ['A-1', '1', '1'],
    ['A-1', '1', '2'],
    ['B 2/x', '1', '2'],
  ],
  'audit log': [
    // in the order the server numbers them: by every column, NULL first
    [null, 'orphan', null],
    ['1', 'created', '2024-03-01 08:00:00'],
    ['1', 'created', '2024-03-01 08:00:00'],
  ],
  coupon: [
    ['NOBODY00', null],
    ['WELCOME1', 'ann@example.org'],
  ],
}

/** What the server computes with SQL, done here in memory. */
export function memorySource(schema: GSchema = SCHEMA, rows: Record<string, V[][]> = ROWS): RowSource {
  const table = (name: string) => schema.tables.find((t) => t.name === name) as GTable
  const cells = (name: string) => (rows[name] ?? []).map((r) => r.map(b))
  const idx = (t: GTable, cols: string[]) => cols.map((c) => t.columns.findIndex((x) => x.name === c))
  const same = (x: Cell[], y: Cell[]) =>
    x.every((v, i) => v !== null && y[i] !== null && v.equals(y[i] as Buffer))
  const parentKey = (rel: GRelation, values: Cell[]): Cell[] | null => {
    const child = table(rel.table)
    const parent = table(rel.refTable)
    const fkValues = idx(child, rel.columns).map((i) => values[i] ?? null)
    const ref = idx(parent, rel.refColumns)
    const hit = cells(parent.name).find((p) =>
      same(
        fkValues,
        ref.map((i) => p[i] ?? null),
      ),
    )
    return hit === undefined ? null : idx(parent, parent.primaryKey).map((i) => hit[i] ?? null)
  }
  return {
    async *rows(t) {
      let n = 0
      for (const values of cells(t.name)) yield { ordinal: ++n, values }
    },
    async *refs(rel) {
      const child = table(rel.table)
      const pk = idx(child, child.primaryKey)
      let n = 0
      for (const values of cells(child.name)) {
        n++
        const parent = parentKey(rel, values)
        if (parent !== null) yield { child: pk.length === 0 ? n : pk.map((i) => values[i] ?? null), parent }
      }
    },
    async *junction(t, a, b2) {
      for (const values of cells(t.name)) {
        const pa = parentKey(a, values)
        const pb = parentKey(b2, values)
        if (pa !== null && pb !== null) yield { a: pa, b: pb }
      }
    },
  }
}

export const OPTIONS = {
  format: 'owl',
  content: 'data',
  serialization: 'turtle',
  baseIri: 'http://example.org/shop/',
  tinyintAsBoolean: true,
  binaryAs: 'hex',
  junctionAsEdges: true,
  cypherDialect: 'neo4j',
  ossieVersion: '0.1.1',
  ossieSyntax: 'yaml',
} as const

/** The statements that create {@link SCHEMA} with {@link ROWS} in the database `db` (which must exist). */
export function fixtureSql(db: string): string {
  const d = `\`${db}\``
  return `SET SESSION sql_mode = '';
CREATE TABLE ${d}.customer (
  id INT UNSIGNED NOT NULL PRIMARY KEY,
  email VARCHAR(255) NOT NULL COMMENT 'Login name',
  \`full name\` VARCHAR(100),
  active TINYINT(1),
  balance DECIMAL(10,2),
  big DECIMAL(30,10),
  joined DATE,
  last_login DATETIME,
  wake TIME,
  born YEAR,
  avatar BLOB,
  prefs JSON,
  tier ENUM('free','pro','it''s'),
  tags SET('a','b'),
  loc POINT,
  flags BIT(8),
  score DOUBLE,
  visits BIGINT UNSIGNED,
  UNIQUE KEY email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='People who buy';
CREATE TABLE ${d}.\`order\` (
  id BIGINT NOT NULL PRIMARY KEY,
  customer_id INT UNSIGNED,
  parent_id BIGINT,
  placed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_order_customer FOREIGN KEY (customer_id) REFERENCES ${d}.customer (id),
  CONSTRAINT fk_order_parent FOREIGN KEY (parent_id) REFERENCES ${d}.\`order\` (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.product (
  sku VARCHAR(20) NOT NULL,
  rev INT NOT NULL,
  \`名前\` VARCHAR(64),
  \`back\`\`tick\` INT,
  PRIMARY KEY (sku, rev)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.order_line (
  order_id BIGINT NOT NULL,
  sku VARCHAR(20) NOT NULL,
  rev INT NOT NULL,
  qty SMALLINT NOT NULL,
  PRIMARY KEY (order_id, sku, rev),
  CONSTRAINT fk_line_order FOREIGN KEY (order_id) REFERENCES ${d}.\`order\` (id),
  CONSTRAINT fk_line_product FOREIGN KEY (sku, rev) REFERENCES ${d}.product (sku, rev)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.tag (id INT NOT NULL PRIMARY KEY, label VARCHAR(32) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.product_tag (
  sku VARCHAR(20) NOT NULL,
  rev INT NOT NULL,
  tag_id INT NOT NULL,
  PRIMARY KEY (sku, rev, tag_id),
  CONSTRAINT fk_pt_product FOREIGN KEY (sku, rev) REFERENCES ${d}.product (sku, rev),
  CONSTRAINT fk_pt_tag FOREIGN KEY (tag_id) REFERENCES ${d}.tag (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.\`audit log\` (
  customer_id INT UNSIGNED,
  note TEXT,
  at DATETIME,
  CONSTRAINT fk_audit_customer FOREIGN KEY (customer_id) REFERENCES ${d}.customer (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE ${d}.coupon (
  code CHAR(8) NOT NULL PRIMARY KEY,
  customer_email VARCHAR(255),
  CONSTRAINT fk_coupon_email FOREIGN KEY (customer_email) REFERENCES ${d}.customer (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO ${d}.customer VALUES
  (1, 'ann@example.org', 'Ann O''Hara', 1, 10.50, 12345678901234567890.1234567890, '2024-02-29', '2024-03-01 08:15:00', '07:30:00', 1990, 0x00FF10, '{"b": [1, 2], "a": "x"}', 'pro', 'a,b', ST_GeomFromText('POINT(1 2)'), b'00000101', 1.5e20, 18446744073709551615),
  (2, 'bob@example.org', 'Bob "the builder"\\nJr. <b&b>', 0, -3.00, NULL, '0000-00-00', NULL, '838:59:59', NULL, NULL, NULL, 'it''s', '', NULL, NULL, NULL, NULL),
  (3, 'ünï@example.org', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO ${d}.\`order\` VALUES (100, 1, NULL, '2024-03-01 09:00:00'), (101, 1, 100, '2024-03-02 10:30:00'), (102, NULL, NULL, '2024-03-03 00:00:00');
INSERT INTO ${d}.product VALUES ('A-1', 1, '椅子', 7), ('A-1', 2, NULL, NULL), ('B 2/x', 1, 'Tisch & Stuhl', NULL);
INSERT INTO ${d}.order_line VALUES (100, 'A-1', 1, 2), (100, 'B 2/x', 1, 1), (101, 'A-1', 2, 5);
INSERT INTO ${d}.tag VALUES (1, 'new'), (2, 'sale');
INSERT INTO ${d}.product_tag VALUES ('A-1', 1, 1), ('A-1', 1, 2), ('B 2/x', 1, 2);
INSERT INTO ${d}.\`audit log\` VALUES (1, 'created', '2024-03-01 08:00:00'), (1, 'created', '2024-03-01 08:00:00'), (NULL, 'orphan', NULL);
INSERT INTO ${d}.coupon VALUES ('WELCOME1', 'ann@example.org'), ('NOBODY00', NULL);`
}
