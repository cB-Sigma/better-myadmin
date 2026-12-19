/**
 * Import of the files phpMyAdmin reads row by row (OpenDocument Spreadsheet, phpMyAdmin XML,
 * MediaWiki tables) into a record container of an engine-neutral server: the import plugins of
 * packages/import parse the file; what they would write as MySQL statements is taken as rows and
 * inserted through the engine's data port (`edit.rows`), in change sets of IMPORT_BATCH records,
 * so any engine that edits records takes them.
 *
 * pma: src/Plugins/Import/ImportOds.php, ImportXml.php, ImportMediawiki.php
 */
import type { Cell, ChangeSet, ObjectRef } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { Import, ImportFile, type ImportTable, createImportPlugin } from '@bettermyadmin/import'
import type { EngineCtx } from './http.ts'

export const ROW_IMPORTS: readonly string[] = ['ods', 'xml', 'mediawiki']
export const isRowImport = (id: string): boolean => ROW_IMPORTS.includes(id)

/** Records per change set. */
export const IMPORT_BATCH = 500

type Translator = ConstructorParameters<typeof Import>[0]['tr']

/** An Import whose statements are the tables it would have written. */
class Capture extends Import {
  readonly tables: ImportTable[] = []
  override async buildSql(_db: string, tables: ImportTable[]): Promise<void> {
    this.tables.push(...tables)
  }
}

/** The tables of a file, as the plugin of `format` reads it. `columns`: the first row names the columns. */
export async function readRowTables(
  format: string,
  bytes: Buffer,
  opts: { columns: boolean; tr: Translator; fileName?: string },
): Promise<ImportTable[]> {
  const plugin = createImportPlugin(format, {
    importType: 'table',
    tr: opts.tr,
    compatibilities: [],
    localInfile: false,
  })
  if (plugin === null) throw new Error(`No import plugin ${format}`)
  const request = new Map<string, string>([['ods_empty_rows', '1']])
  if (opts.columns) request.set('ods_col_names', '1')
  const imp = new Capture({
    dbi: {
      tryQuery: async () => false,
      quoteString: (s) => `'${s.replaceAll("'", "''")}'`,
      getTables: async () => [],
      getColumnNames: async () => [],
      fetchSingleColumn: async () => [],
      isView: async () => false,
    },
    runner: {
      runQuery: async () => {},
      forceExecute: false,
      hasError: false,
      clearError() {},
      skipQueries: 0,
    },
    tr: opts.tr,
    db: 'import',
    table: 'import',
    // the MediaWiki plugin reads tables only on a database's import (as phpMyAdmin does)
    importType: 'database',
    importFileName: opts.fileName ?? `import.${format}`,
    // not 'none', which reads a pasted text
    importFile: 'upload',
    localImportFile: '',
    file: new ImportFile(bytes, { gzip: false, bzip2: false, zip: true }, (s) => opts.tr.gettext(s)),
    readLimit: Number.MAX_SAFE_INTEGER,
    request: { get: (n) => request.get(n), has: (n) => request.has(n) },
  })
  await plugin.doImport(imp)
  if (imp.hasError) {
    // text, not the HTML with its tags cut out: the message of the API's error, shown as text
    const why = imp.message !== null ? (imp.message.text ?? '') : imp.echoed.join(' ')
    throw new RowImportError(why === '' ? 'The file could not be read.' : why)
  }
  return imp.tables
}

/** A file that cannot be imported, said in plain text (the API answers it as a validation error). */
export class RowImportError extends Error {}

/**
 * Inserts the rows of a table into a container: column i of the file goes to `fields[i]` (null:
 * left out). Without `fields`, the file's column names when each is a field of the container,
 * else the container's fields in their order. A value equal to `nullText` is NULL.
 */
export async function insertRows(
  ctx: EngineCtx,
  session: Session,
  container: ObjectRef,
  table: ImportTable,
  opts: { fields?: readonly (string | null)[]; nullText?: string; signal?: AbortSignal },
): Promise<number> {
  const own = (await ctx.engine.catalog.describe(session, container)).fields.map((f) => f.path.join('.'))
  const byName = table.columns.length > 0 && table.columns.every((c) => own.includes(c))
  const fields = opts.fields ?? (byName ? table.columns : own.slice(0, table.columns.length))
  const width = Math.max(table.columns.length, ...table.rows.map((r) => r.length))
  if (opts.fields === undefined && !byName && width > own.length) {
    throw new RowImportError(`The file has ${width} columns, the table ${own.length}.`)
  }
  let done = 0
  for (let at = 0; at < table.rows.length; at += IMPORT_BATCH) {
    if (opts.signal?.aborted === true) throw opts.signal.reason
    const change: ChangeSet = {
      container,
      changes: table.rows.slice(at, at + IMPORT_BATCH).map((row) => ({
        op: 'insert' as const,
        values: fields.flatMap((field, i) => {
          if (field === null || field === undefined) return []
          const v = row[i] ?? null
          const value: Cell = v === null || (opts.nullText !== undefined && v === opts.nullText) ? null : v
          return [{ field: [field], value }]
        }),
      })),
    }
    const r = await ctx.engine.data.apply(session, change)
    const failed = r.results.find((x) => x.error !== undefined)
    if (failed?.error !== undefined) throw new RowImportError(failed.error.message)
    done += r.results.reduce((n, x) => n + x.affected, 0)
  }
  return done
}
