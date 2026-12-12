import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Definition, DefinitionsPort, Session } from '@bettermyadmin/engine-api/server'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { schemasOf, sqliteRefParts } from './catalog.ts'
import { SqliteEngineError } from './errors.ts'
import { sq } from './session.ts'

/**
 * Definitions are what SQLite keeps: the text of each CREATE statement as it was written, in
 * `sqlite_schema`. Nothing is reconstructed, so a definition is exactly what recreates the object,
 * with its comments and its spelling. A table comes with its indexes and triggers; a schema with
 * everything in it, in the order it was made (which is an order that can be replayed: SQLite
 * resolves the names in a view or trigger when it is used, not when it is created).
 */
export function createSqliteDefinitionsPort(): DefinitionsPort {
  return {
    options: () => [],

    async definition(session: Session, r: ObjectRef): Promise<Definition> {
      const p = sqliteRefParts(r)
      const s = sq(session)
      if (s.database !== p.db) throw new SqliteEngineError('not-found', `The session is not in "${p.db}"`)
      const schemas = (await schemasOf(s)).filter(
        (n) => p.schema === null || n.toLowerCase() === p.schema.toLowerCase(),
      )
      if (schemas.length === 0) throw new SqliteEngineError('not-found', `There is no schema "${p.schema}"`)
      const statements: string[] = []
      const warnings: string[] = []
      for (const schema of schemas) {
        // of a table or view: itself, then what belongs to it; of one index or trigger: that alone
        const rows = await s.rows(
          `SELECT type, name, sql FROM ${quoteSqliteName(schema)}.sqlite_schema
            WHERE (?1 IS NULL OR lower(tbl_name) = lower(?1))
              AND (?2 IS NULL OR (type = ?2 AND lower(name) = lower(?3)))
              AND (?4 = 1 OR name NOT LIKE 'sqlite~_%' ESCAPE '~')
              AND (?1 IS NOT NULL OR tbl_name NOT IN
                    (SELECT name FROM pragma_table_list WHERE schema = ?5 AND type = 'shadow'))
            ORDER BY CASE WHEN ?1 IS NOT NULL AND lower(name) = lower(?1) THEN 0 ELSE 1 END, rowid`,
          [p.name, p.part?.kind ?? null, p.part?.name ?? null, s.showSystemObjects ? 1n : 0n, schema],
          'definition',
        )
        if (p.name !== null && !rows.some((x) => (p.part ?? p).kind === x[0])) continue
        for (const x of rows) {
          // an index SQLite made for a constraint has no statement: the constraint is in the table's.
          // The tables behind a virtual table are not in a script: its own statement makes them.
          if (typeof x[2] !== 'string') continue
          statements.push(`${x[2]};`)
        }
      }
      if (p.name !== null && statements.length === 0)
        throw new SqliteEngineError('not-found', `There is no ${(p.part ?? p).kind} "${(p.part ?? p).name}"`)
      if (schemas.some((n) => n !== 'main') && p.name === null && p.schema === null)
        warnings.push(
          'The statements of every schema of the connection are listed, without the schema names.',
        )
      return { query: { language: SQLITE_SQL, text: statements.join('\n') }, warnings }
    },
  }
}
