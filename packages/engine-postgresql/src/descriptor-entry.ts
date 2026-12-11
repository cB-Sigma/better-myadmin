/**
 * The browser-safe half of the PostgreSQL engine (`@bettermyadmin/engine-postgresql/descriptor`):
 * identity, connection settings, query language, static capabilities and identifier quoting.
 * No driver and no Node API is reachable from here.
 */
export { PG_CONTAINER_KINDS, PG_SQL, PG_STATIC_CAPABILITIES, postgresqlDescriptor } from './descriptor.ts'
export { likeEscape, quoteIdent, quoteLiteral, quoteQualified } from './quote.ts'
