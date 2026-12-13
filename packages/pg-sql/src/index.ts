/**
 * PostgreSQL's SQL as text: a lexer, a script splitter, statement classification, row limits and
 * quoting. Browser-safe and without dependencies; the PostgreSQL engine's SQL language port and the
 * SQL editor both build on it.
 */
export {
  type KeywordCategory,
  keywordCategory,
  keywordNeedsAs,
  keywords,
} from './keyword.ts'
export { KEYWORD_SOURCE } from './keywords.ts'
export {
  type LexOptions,
  PgLexer,
  type Token,
  type TokenKind,
  lex,
  psqlCommandArguments,
  psqlCommandName,
  sendsBuffer,
} from './lexer.ts'
export {
  type CopyData,
  type PsqlCommand,
  type ScriptItem,
  type SqlStatement,
  split,
  splitScript,
} from './split.ts'
export { type StatementInfo, type StatementKind, classify, withLimit } from './classify.ts'
export { type RelationChange, changedRelations } from './changes.ts'
export { REDACTED_LITERAL, redactSecrets } from './redact.ts'
export {
  type LiteralOptions,
  dollarQuote,
  quoteIdent,
  quoteIdentAlways,
  quoteLiteral,
  quoteNullable,
  quoteQualified,
  quoteQualifiedAlways,
} from './quote.ts'
