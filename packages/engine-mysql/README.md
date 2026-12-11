# @bettermyadmin/engine-mysql

The MySQL-family engine: MySQL, MariaDB and Percona Server are flavours of it
(`docs/architecture/18-multi-engine.md`).

- `@bettermyadmin/engine-mysql/descriptor`: the browser-safe half. Identity, namespace levels, the
  query language, the capabilities that hold before a connection exists, identifier quoting.
- `@bettermyadmin/engine-mysql`: the server half. So far: `serverIdentity` and `since()` (version
  conditions over both flavours), `mysqlCapabilities`, `normaliseMysqlError`, `columnMeta` and
  `mysqlEngineCore`.

The connections themselves (pools, the driver, post-connect set-up) are still in
`apps/server/src/db/`, which implements the engine's `Connector` and `Session`; they move here in a
later step of phase 1, with the catalogue, the data port and the feature ports.
