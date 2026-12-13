// The database files of the SQLite e2e suite, written fresh under the directory given as the
// first argument. Run by bma-sqlite.config.ts in a process of its own (node:sqlite stays out of
// the server's process); plain JavaScript so that it needs no loader.
//
//   <root>/data/shop.db              the main fixture (directory rule, writable, recursive)
//   <root>/data/wal.db               a database in WAL mode
//   <root>/data/nested/notes.sqlite  a database below the directory
//   <root>/data/link.db              a symbolic link to the secret: refused
//   <root>/data/readme.txt           not a database: not listed
//   <root>/fixed/archive.db          a file rule named "archive", read-only by default
//   <root>/outside/secret.db         configured nowhere: never reachable
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = process.argv[2]
if (root === undefined || root === '') throw new Error('usage: make-fixture.mjs <directory>')
rmSync(root, { recursive: true, force: true })
for (const dir of ['data/nested', 'fixed', 'outside']) mkdirSync(join(root, dir), { recursive: true })

const make = (path, sql) => {
  const db = new DatabaseSync(path)
  db.exec(sql)
  db.close()
}

make(
  join(root, 'data', 'shop.db'),
  `
  -- the shop: tables of every kind of identity, a view, a virtual table
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL CHECK (name <> ''),
    email TEXT UNIQUE,
    joined DATE DEFAULT '2026-01-01',
    score NUMERIC
  );
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    total REAL NOT NULL,
    doubled REAL GENERATED ALWAYS AS (total * 2) STORED,
    note TEXT
  );
  CREATE INDEX orders_customer ON orders (customer_id);
  CREATE INDEX orders_big ON orders (total) WHERE total > 100;
  CREATE INDEX customers_lower_email ON customers (lower(email));
  CREATE TABLE events (at TEXT, what TEXT, n);
  CREATE TABLE tags (name TEXT PRIMARY KEY, weight INTEGER) WITHOUT ROWID;
  CREATE TABLE measures (id INTEGER PRIMARY KEY, v REAL NOT NULL, label TEXT) STRICT;
  CREATE VIEW big_orders AS SELECT id, customer_id, total FROM orders WHERE total > 100;
  CREATE TRIGGER orders_touch AFTER INSERT ON orders
  BEGIN
    UPDATE customers SET score = coalesce(score, 0) + 1 WHERE id = NEW.customer_id;
  END;
  CREATE VIRTUAL TABLE docs USING fts5(title, body);
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
    INSERT INTO customers (name, email) SELECT 'Customer ' || i, 'c' || i || '@example.org' FROM n;
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
    INSERT INTO orders (customer_id, total, note) SELECT 1 + i % 60, i * 7.35, 'note ' || i FROM n;
  INSERT INTO events VALUES ('2026-01-01', 'text in a column without a type', 'abc'),
    ('2026-01-02', 'an integer', 12), ('2026-01-03', 'a real', 1.5), ('2026-01-04', 'a null', NULL);
  INSERT INTO tags VALUES ('red', 3), ('green', 2), ('blue', 1);
  INSERT INTO measures VALUES (1, 1.5, 'one and a half'), (2, 2.0, 'two');
  INSERT INTO docs VALUES ('SQLite', 'a database in a file'), ('Tree', 'files, schemas, objects');
  PRAGMA user_version = 7;
`,
)
make(
  join(root, 'data', 'wal.db'),
  "PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES ('wal');",
)
make(
  join(root, 'data', 'nested', 'notes.sqlite'),
  "CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('nested');",
)
make(
  join(root, 'fixed', 'archive.db'),
  "CREATE TABLE archived (id INTEGER PRIMARY KEY, what TEXT); INSERT INTO archived VALUES (1, 'kept');",
)
make(
  join(root, 'outside', 'secret.db'),
  "CREATE TABLE secret (marker TEXT); INSERT INTO secret VALUES ('TOPSECRET');",
)
symlinkSync(join(root, 'outside', 'secret.db'), join(root, 'data', 'link.db'))
writeFileSync(join(root, 'data', 'readme.txt'), 'not a database\n')
