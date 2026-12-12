import { EDITOR_LANGUAGES, type QueryLanguage } from '@bettermyadmin/engine-api'

/** The editor language packs the web app has (`QueryLanguage.editor`). */
export type EditorLanguageId = QueryLanguage['editor']

/** What every editor had before engines: MySQL's SQL. */
export const MYSQL_LANGUAGE: QueryLanguage = { id: 'sql:mysql', label: 'SQL', editor: 'sql-mysql' }

/** The part of the server scope that names the query languages (`ServerScope.neutral.languages`). */
type LanguageScope =
  | { neutral?: { languages: readonly { id: string; label: string; editor: string }[] } | undefined }
  | null
  | undefined

/** The packs an engine can name: the engine boundary's list, not a second one kept here. */
const EDITORS: readonly string[] = EDITOR_LANGUAGES

/**
 * The query languages of a server, the default first
 * (docs/architecture/18-multi-engine.md#queries-and-results: an engine declares them in its
 * descriptor and the scope payload carries them in `neutral.languages`). A MySQL or MariaDB server
 * sends no such block: its language is MySQL's SQL, as it always was. A language whose editor pack
 * this build does not know edits as MySQL's SQL did before engines (plain SQL highlighting).
 */
export function queryLanguagesOf(scope: LanguageScope): readonly QueryLanguage[] {
  const sent = scope?.neutral?.languages
  if (sent === undefined || sent.length === 0) return [MYSQL_LANGUAGE]
  return sent.map((l) => ({
    id: l.id,
    label: l.label,
    editor: (EDITORS.includes(l.editor) ? l.editor : MYSQL_LANGUAGE.editor) as EditorLanguageId,
  }))
}

/** The editor language of a server's default query language. */
export const editorLanguageOf = (scope: LanguageScope): EditorLanguageId =>
  (queryLanguagesOf(scope)[0] ?? MYSQL_LANGUAGE).editor
