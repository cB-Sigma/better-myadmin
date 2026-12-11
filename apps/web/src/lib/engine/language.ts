import type { QueryLanguage } from '@bettermyadmin/engine-api'

/** The editor language packs the web app has (`QueryLanguage.editor`). */
export type EditorLanguageId = QueryLanguage['editor']

/** What every editor had before engines: MySQL's SQL. */
export const MYSQL_LANGUAGE: QueryLanguage = { id: 'sql:mysql', label: 'SQL', editor: 'sql-mysql' }

/**
 * The query languages of a server, the default first
 * (docs/architecture/18-multi-engine.md#queries-and-results: an engine declares them in its
 * descriptor and the scope payload carries them).
 *
 * AWAITING THE SERVER CONTRACT: `ServerScope.languages` is not sent yet. Until it is, the language
 * is derived here from `ServerScope.engine`; this table is the only place that does so and goes
 * away with the field.
 */
export function queryLanguagesOf(
  scope: { engine?: string | undefined; languages?: readonly QueryLanguage[] | undefined } | null | undefined,
): readonly QueryLanguage[] {
  if (scope?.languages !== undefined && scope.languages.length > 0) return scope.languages
  return [INTERIM[scope?.engine ?? 'mysql'] ?? MYSQL_LANGUAGE]
}

const INTERIM: Readonly<Record<string, QueryLanguage>> = {
  mysql: MYSQL_LANGUAGE,
  postgresql: { id: 'sql:postgresql', label: 'SQL', editor: 'sql-postgresql' },
}

/** The editor language of a server's default query language. */
export const editorLanguageOf = (scope: Parameters<typeof queryLanguagesOf>[0]): EditorLanguageId =>
  (queryLanguagesOf(scope)[0] ?? MYSQL_LANGUAGE).editor
