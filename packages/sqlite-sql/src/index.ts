/**
 * SQLite's SQL as text: a lexer, the statement splitter, statement classification, row limits,
 * quoting, and what a stored CREATE statement says that no PRAGMA reports. Browser-safe and
 * without dependencies; the SQLite engine's SQL language port builds on it.
 */
export { KEYWORDS, isKeyword } from './keywords.ts'
export {
  type Significant,
  type Token,
  type TokenKind,
  isSqliteTrivia,
  lexSqlite,
  significant,
} from './lexer.ts'
export { type Statement, isComplete, splitStatements } from './split.ts'
export {
  type Effect,
  type StatementFacts,
  type StatementKind,
  classifyStatement,
  statementTokens,
} from './classify.ts'
export { sqliteCountQuery, withSqliteOrder, withSqliteRowLimit } from './rewrite.ts'
export {
  LIKE_ESCAPE,
  escapeSqliteLike,
  quoteBlob,
  quoteSqliteName,
  quoteSqliteQualifiedName,
  quoteSqliteString,
  quoteSqliteStringOrNull,
  unquoteSqliteName,
} from './quote.ts'
export {
  type ParsedCheck,
  type ParsedColumn,
  type ParsedForeignKey,
  type ParsedTable,
  type ParsedTrigger,
  indexCondition,
  indexTerms,
  parseCreateTable,
  parseTriggerHead,
} from './table.ts'
export {
  type ColumnClause,
  type ConstraintEntry,
  REFERENCE_ACTIONS,
  type ReferenceAction,
  type ReferenceClause,
  type TableColumn,
  type TableConstraint,
  type TableDefinition,
  constraintEntries,
  readTableDefinition,
  withCreatedName,
  withCreatedSchema,
  withOnTable,
  writeCreateTable,
  writeReference,
} from './tabledef.ts'
