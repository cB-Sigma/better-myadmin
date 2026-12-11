import { quoteIdent, split } from '@bettermyadmin/pg-sql'
import { PostgreSQL } from '@codemirror/lang-sql'
import type { EditorDialect } from '../language.ts'

/**
 * PostgreSQL in the editor: CodeMirror's PostgreSQL dialect (dollar quoting, `::`, its keywords and
 * types) and the engine's own lexer for what the app does with the text. Loaded on demand: an
 * installation without a PostgreSQL server never downloads it.
 */
export const postgresql: EditorDialect = {
  id: 'sql-postgresql',
  dialect: PostgreSQL,
  // quoted only when it has to be, as psql and pg_dump write names
  quoteIdentifier: quoteIdent,
  statements: (text) => split(text).map((s) => ({ text: s.text, from: s.start, to: s.end })),
  docs: null,
}
