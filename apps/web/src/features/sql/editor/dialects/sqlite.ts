import { KEYWORDS, quoteSqliteName, splitStatements } from '@bettermyadmin/sqlite-sql'
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { SQLDialect } from '@codemirror/lang-sql'
import type { EditorDialect } from '../language.ts'

/**
 * The type names people declare. SQLite reads any name and derives an affinity from it; these are
 * the five a STRICT table knows and the conventional names of what is stored as numbers or text.
 */
const TYPES =
  'any bigint blob bool boolean char character clob date datetime decimal double float int int2 int8 ' +
  'integer json jsonb mediumint nchar numeric nvarchar real smallint text time timestamp tinyint ' +
  'unsigned varchar varying'

/**
 * The functions compiled into the SQLite of Node: scalar, aggregate and window functions, date and
 * time, mathematics, JSON, and the table-valued forms of the PRAGMAs that only read.
 */
const BUILTIN =
  'abs avg ceil ceiling changes char coalesce concat concat_ws count cume_dist date datetime ' +
  'dense_rank exp first_value floor format glob group_concat hex ifnull iif instr json json_array ' +
  'json_array_length json_each json_error_position json_extract json_group_array json_group_object ' +
  'json_insert json_object json_patch json_pretty json_quote json_remove json_replace json_set json_tree ' +
  'json_type json_valid jsonb jsonb_array jsonb_extract jsonb_group_array jsonb_group_object ' +
  'jsonb_insert jsonb_object jsonb_patch jsonb_remove jsonb_replace jsonb_set julianday lag ' +
  'last_insert_rowid last_value lead length like likelihood likely ln log log10 log2 lower ltrim max ' +
  'min mod nth_value ntile nullif octet_length percent_rank pi pow power pragma_collation_list ' +
  'pragma_compile_options pragma_database_list pragma_foreign_key_check pragma_foreign_key_list ' +
  'pragma_function_list pragma_index_info pragma_index_list pragma_index_xinfo pragma_integrity_check ' +
  'pragma_module_list pragma_pragma_list pragma_quick_check pragma_table_info pragma_table_list ' +
  'pragma_table_xinfo printf quote random randomblob rank round row_number rtrim sign soundex ' +
  'sqlite_source_id sqlite_version sqrt strftime string_agg substr substring subtype sum time timediff ' +
  'total total_changes trim trunc typeof unhex unicode unistr unixepoch upper zeroblob'

/**
 * The PRAGMAs of SQLite (https://www.sqlite.org/pragma.html), without the deprecated ones and the
 * ones that exist only in debug builds. Completed after the word PRAGMA, where a name is expected.
 */
export const SQLITE_PRAGMAS: readonly string[] = (
  'analysis_limit application_id auto_vacuum automatic_index busy_timeout cache_size cache_spill ' +
  'case_sensitive_like cell_size_check checkpoint_fullfsync collation_list compile_options data_version ' +
  'database_list defer_foreign_keys encoding foreign_key_check foreign_key_list foreign_keys ' +
  'freelist_count fullfsync function_list hard_heap_limit ignore_check_constraints incremental_vacuum ' +
  'index_info index_list index_xinfo integrity_check journal_mode journal_size_limit ' +
  'legacy_alter_table locking_mode max_page_count mmap_size module_list optimize page_count page_size ' +
  'pragma_list query_only quick_check read_uncommitted recursive_triggers reverse_unordered_selects ' +
  'schema_version secure_delete shrink_memory soft_heap_limit synchronous table_info table_list ' +
  'table_xinfo temp_store threads trusted_schema user_version wal_autocheckpoint wal_checkpoint'
).split(' ')

const types = new Set(TYPES.split(' '))
const builtin = new Set(BUILTIN.split(' '))

/**
 * SQLite's lexical rules for CodeMirror (names in double quotes, backticks or brackets; `?`, `:`,
 * `@` and `$` parameters; no backslash escapes) with SQLite's own keyword list
 * (packages/sqlite-sql) and the types and functions above. The dialect the language pack ships
 * lists the commands of the `sqlite3` shell as built in, which no server reads.
 */
const dialect = SQLDialect.define({
  keywords: KEYWORDS.map((w) => w.toLowerCase())
    .filter((w) => !types.has(w) && !builtin.has(w))
    .join(' '),
  types: TYPES,
  builtin: BUILTIN,
  operatorChars: '*+-%<>!=&|/~',
  identifierQuotes: '`"',
  specialVar: '@:?$',
  caseInsensitiveIdentifiers: true,
})

const pragmaOptions: readonly Completion[] = SQLITE_PRAGMAS.map((label) => ({
  label,
  type: 'keyword',
  detail: 'PRAGMA',
}))

/**
 * The names of PRAGMAs where one is expected: after `PRAGMA`, bare or behind a schema
 * (`PRAGMA main.`). Null anywhere else, so the other sources answer.
 */
export function sqlitePragmaCompletion(context: CompletionContext): CompletionResult | null {
  const before = context.matchBefore(/\bpragma\s+(?:[\w"`]+\s*\.\s*)?\w*$/i)
  if (before === null) return null
  const word = /\w*$/.exec(before.text)?.[0] ?? ''
  // the word PRAGMA alone, with no space after it, is still the keyword being typed
  if (word === '' && !context.explicit && !/[\s.]$/.test(before.text)) return null
  return { from: before.to - word.length, options: [...pragmaOptions], validFor: /^\w*$/ }
}

/**
 * SQLite's SQL in the editor. Loaded on demand, as every language but MySQL. A script is cut into
 * statements as the server cuts it (`QueryLanguagePort.split`, the splitter of
 * packages/sqlite-sql): a trigger with its body is one statement. Objects are completed bare and
 * behind their schema (`main.`, `temp.`, the name a database was attached under).
 */
export const sqlite: EditorDialect = {
  id: 'sql-sqlite',
  dialect,
  // always quoted: a name is legal inside double quotes whatever it holds
  quoteIdentifier: (name) => quoteSqliteName(name),
  statements: (text) => splitStatements(text).map((s) => ({ text: s.text, from: s.start, to: s.end })),
  docs: null,
  extensions: dialect.language.data.of({ autocomplete: sqlitePragmaCompletion }),
  qualifiedNames: true,
}
