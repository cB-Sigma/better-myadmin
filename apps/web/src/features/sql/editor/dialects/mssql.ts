import { MSSQL } from '@codemirror/lang-sql'
import type { EditorDialect } from '../language.ts'

/**
 * T-SQL in the editor: CodeMirror's own SQL Server dialect (bracketed names, `@variables`). Loaded
 * on demand, as every language but MySQL. A script is split into batches by the server
 * (`QueryLanguagePort.split`), so the editor does not split.
 */
export const mssql: EditorDialect = {
  id: 'sql-mssql',
  dialect: MSSQL,
  // always bracketed: a T-SQL name is legal inside brackets whatever it holds
  quoteIdentifier: (name) => `[${name.replaceAll(']', ']]')}]`,
  statements: null,
  docs: null,
}
