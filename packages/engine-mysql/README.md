# @bettermyadmin/engine-mysql

The MySQL-family engine: MySQL, MariaDB and Percona Server are flavours of it
(`docs/architecture/18-multi-engine.md`).

- `@bettermyadmin/engine-mysql/descriptor`: the browser-safe half. Identity, namespace levels, the
  query language, the capabilities that hold before a connection exists, identifier quoting.
- `@bettermyadmin/engine-mysql/language`: the SQL language of the family, also browser-safe: the
  dialect (split, analyse, format, lint), the type catalogue (`parseMysqlType`, `mysqlTypeInfo`,
  `mysqlTypeGroups`, `mysqlLiteral`) and the filter compiler (`compileMysqlFilter`).
- `@bettermyadmin/engine-mysql`: the server half: the connection layer (`PoolManager`,
  `MysqlConnector`, `MysqlSession`), `serverIdentity` and `since()`, `mysqlCapabilities`,
  `normaliseMysqlError`, the login provisioner, and the engine itself.

## The engine

`createMysqlEngine(connector)` is the whole `Engine`: the connector, the catalogue, the data port
and the type catalogue, with the `sqlLanguage` and `provisioning` feature ports. A capability is on
only when its port exists; `pageServices: true` keeps the capabilities the application's MySQL pages
still serve themselves. `mysqlEngineCore` (connector, descriptor, capabilities) is what the
application resolves a server to until its pages read through the ports.

| Port | What it does |
|---|---|
| `TypeCatalog` | The types of the connection's flavour and version (phpMyAdmin's list): representation, editor, filter operators, insert-form functions. Every type is told from its name, so `describe` reads nothing from the server. MariaDB stores JSON as `longtext` with a `JSON_VALID` check: the column reads as text with `native.json`. |
| `Catalog` | Over `information_schema`: databases; tables, views, sequences (MariaDB), functions, procedures, events; columns, indexes, triggers, partitions. `describe` gives fields, keys, references in both directions, check constraints and a `native` bag (storage engine, collation, AUTO_INCREMENT, updatable, system-versioned, partitioning). Names are compared exactly, whatever the server's collation of names. |
| `DataPort` | Browse with filter, sort, projection and truncation; count (exact, or the optimiser's estimate, with its quality); change sets with a preview. |

**Values are literals.** A statement is complete text (the connection layer takes no parameters), so
every value is written by `mysqlLiteral` for the type of its column, with the session's
`NO_BACKSLASH_ESCAPES` rule: numbers bare only when they read as numbers, bytes as `0x…`, BIT as a
number, geometry text through `ST_GeomFromText`. Nothing else from a filter or a change set reaches a
statement, except the text of a raw filter, which is checked to be one whole expression.

**Record identity.** The primary key; else the unique index with the fewest columns that are all
NOT NULL; else (a table without such a key, or an updatable view) the whole row as it was read:
short values as they are, long ones as their MD5, FLOAT as its text. A row identity changes one row
at most (`LIMIT 1`) and matches nothing once the row has changed, which is reported as a `conflict`.
A view that cannot be written through has no identities.

**Atomicity.** A change set runs in one transaction when the table's storage engine has them
(`atomicity: 'all'`); on MyISAM and through views it runs change by change and stops at the first
failure (`'each'`).

## Tests

`pnpm test` runs the unit tests (`test/*.test.ts`), which need no server. The tests against a real
server are `test/db/*.dbtest.ts`, among them the engine boundary's conformance suite:

```
pnpm --filter @bettermyadmin/engine-mysql test:db                      # MySQL on 3306
BMA_TEST_PORT=3307 pnpm --filter @bettermyadmin/engine-mysql test:db   # MariaDB
```

They read `BMA_TEST_HOST`, `BMA_TEST_PORT`, `BMA_TEST_USER`, `BMA_TEST_PASSWORD` and
`BMA_DB_PREFIX` (default `bma_eng`), work only in databases named after the prefix, drop them, and
set nothing global.
