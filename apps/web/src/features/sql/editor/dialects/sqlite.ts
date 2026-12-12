import { quoteSqliteName, splitStatements } from '@bettermyadmin/sqlite-sql'
import { SQLite } from '@codemirror/lang-sql'
import type { EditorDialect } from '../language.ts'

/**
 * SQLite's SQL in the editor. Loaded on demand, as every language but MySQL. A script is cut into
 * statements as the server cuts it (`QueryLanguagePort.split`, the splitter of
 * packages/sqlite-sql): a trigger with its body is one statement.
 */
export const sqlite: EditorDialect = {
  id: 'sql-sqlite',
  dialect: SQLite,
  // always quoted: a name is legal inside double quotes whatever it holds
  quoteIdentifier: (name) => quoteSqliteName(name),
  statements: (text) => splitStatements(text).map((s) => ({ text: s.text, from: s.start, to: s.end })),
  docs: null,
}
