import { MySQL, type SQLDialect } from '@codemirror/lang-sql'
import type { Extension } from '@codemirror/state'
import type { EditorLanguageId } from '../../../lib/engine/language.ts'

/**
 * What the editor needs to know about a query language: the CodeMirror dialect that highlights and
 * completes it, how the language writes a name, and where a script's statements begin and end.
 * One per `QueryLanguage.editor` (docs/architecture/18-multi-engine.md#contracts-paths-and-pages).
 */
export interface EditorDialect {
  id: EditorLanguageId
  dialect: SQLDialect
  /** A name as the language writes it in a statement (a clicked column, an inserted table). */
  quoteIdentifier(name: string): string
  /** The statements of a script with their offsets in it; null when the editor does not split. */
  statements: ((text: string) => { text: string; from: number; to: number }[]) | null
  /** The manual the highlighted keywords link to. */
  docs: 'mysql' | null
  /** What the editor shows of the language beyond its words (T-SQL: the batch separators). */
  extensions?: Extension
  /**
   * Objects are customarily written with their namespace (`dbo.orders`): the editor completes the
   * namespaces it is given and the objects after them, besides the bare names.
   */
  qualifiedNames?: boolean
}

/**
 * MySQL, as the editor has always been set up (CodeMirror's `text/x-mysql`). It is part of the
 * editor chunk; its statements are split and linted by the MySQL parser in the lint worker and on
 * the server, not here.
 */
export const mysql: EditorDialect = {
  id: 'sql-mysql',
  dialect: MySQL,
  // Util::backquote
  quoteIdentifier: (name) => `\`${name.replaceAll('`', '``')}\``,
  statements: null,
  docs: 'mysql',
}

const loaded = new Map<EditorLanguageId, EditorDialect>([['sql-mysql', mysql]])

/** The dialect of a language if it is already here (MySQL always is). */
export const editorDialectNow = (id: EditorLanguageId): EditorDialect | undefined => loaded.get(id)

/**
 * Loads the dialect of a language. Languages other than MySQL are separate chunks; one without a
 * language pack in this build (json, javascript) resolves to null and is edited as plain text.
 */
export async function loadEditorDialect(id: EditorLanguageId): Promise<EditorDialect | null> {
  const known = loaded.get(id)
  if (known !== undefined) return known
  let dialect: EditorDialect | null = null
  if (id === 'sql-postgresql') dialect = (await import('./dialects/postgresql.ts')).postgresql
  if (id === 'sql-mssql') dialect = (await import('./dialects/mssql.ts')).mssql
  if (id === 'sql-sqlite') dialect = (await import('./dialects/sqlite.ts')).sqlite
  if (dialect !== null) loaded.set(id, dialect)
  return dialect
}
