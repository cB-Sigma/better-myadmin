/**
 * Transact-SQL as text: a lexer, the batch splitter (`GO`), batch classification, row limits and
 * quoting. Browser-safe and without dependencies; the SQL Server engine's SQL language port builds
 * on it.
 */
export { RESERVED_WORDS, isReserved } from './keywords.ts'
export { TsqlLexer, type Token, type TokenKind, isTrivia, lexTsql } from './lexer.ts'
export { type Batch, splitBatches } from './split.ts'
export { type BatchInfo, type Effect, type StatementKind, classifyBatch } from './classify.ts'
export { countQuery, withRowLimit, withOrder } from './rewrite.ts'
export { REDACTED_LITERAL, redactBatchSecrets } from './redact.ts'
export {
  MAX_NAME_LENGTH,
  escapeLike,
  quoteBinary,
  quoteConstant,
  quoteName,
  quoteConstantOrNull,
  quoteQualifiedName,
  unquoteName,
} from './quote.ts'
export {
  type ModuleHeader,
  type ModuleKind,
  moduleHeader,
  parametersWithDefault,
  readName,
  rewriteModule,
} from './module.ts'
export { type BatchChange, changedObjects } from './changes.ts'
