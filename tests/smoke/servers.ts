/**
 * The servers of the smoke configuration after MySQL (server 1), shared by playwright.config.ts and
 * the specs. No side effects: a spec imports it.
 */
export const SQLITE = {
  enabled: process.env.BMA_SMOKE_SQLITE !== '0',
  /** its index: after MySQL */
  index: 2,
}
/** the SQL Server's index: after MySQL and SQLite */
export const MSSQL_INDEX = SQLITE.enabled ? 3 : 2
