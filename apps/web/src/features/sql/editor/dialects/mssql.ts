import { RESERVED_WORDS, splitBatches } from '@bettermyadmin/mssql-sql'
import { SQLDialect } from '@codemirror/lang-sql'
import { syntaxTree } from '@codemirror/language'
import { type Extension, RangeSetBuilder } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import type { EditorDialect } from '../language.ts'

/** The data types of Transact-SQL, coloured as types. */
const TYPES =
  'bigint binary bit char cursor date datetime datetime2 datetimeoffset decimal float geography geometry ' +
  'hierarchyid image int json money nchar ntext numeric nvarchar real rowversion smalldatetime smallint ' +
  'smallmoney sql_variant sysname text time timestamp tinyint uniqueidentifier varbinary varchar vector xml'

/**
 * Words that mean something in T-SQL without being reserved (a name may be spelled like them):
 * statements and clauses that came after the reserved list was closed, table hints and the SET
 * options a script usually begins with. `go` is the batch separator of the client tools.
 */
const WORDS =
  'go after ansi_nulls ansi_padding ansi_warnings apply arithabort at batch before bigint cache called ' +
  'catch commit committed concat_null_yields_null count cube cycle datefirst dateformat deadlock_priority ' +
  'delay deleted disable enable encryption exec fast first forceseek format grouping hash ' +
  'ignore_dup_key implicit_transactions include increment inserted instead isolation language last level ' +
  'lock_timeout login loop materialized matched max maxdop maxvalue minvalue move name next no nocount ' +
  'nolock noexpand none nowait numeric_abort object offset only output owner paglock parameterization ' +
  'partition partitioned password path persisted prior quoted_identifier range raw readonly readpast ' +
  'rebuild recompile remote reorganize repeatable returns role rollup rowlock rows schemabinding ' +
  'sequence serializable server showplan_all showplan_text showplan_xml snapshot sparse start ' +
  'statistics_xml synonym tablock tablockx target throw ties time try type uncommitted unbounded ' +
  'updlock value without work xact_abort xlock xml zone'

/** Functions of the server that are written without owner, coloured as built in. */
const BUILTIN =
  'abs app_name ascii avg cast ceiling char charindex checksum choose coalesce col_length col_name ' +
  'columnproperty concat concat_ws convert count_big current_timezone database_principal_id ' +
  'databasepropertyex dateadd datediff datediff_big datefromparts datename datepart datetrunc day db_id ' +
  'db_name dense_rank eomonth error_line error_message error_number error_procedure error_severity ' +
  'error_state exp first_value floor format formatmessage getdate getutcdate greatest has_perms_by_name ' +
  'host_name ident_current iif is_member is_srvrolemember isdate isjson isnull isnumeric json_modify ' +
  'json_query json_value lag last_value lead least left len log lower ltrim month nchar newid ' +
  'newsequentialid ntile nullif object_definition object_id object_name object_schema_name objectproperty ' +
  'openjson original_login parse parsename patindex power quotename rand rank replace replicate reverse ' +
  'right round row_number rowcount_big rtrim schema_id schema_name scope_identity serverproperty ' +
  'session_context sign space sqrt square stdev str string_agg string_escape string_split stuff ' +
  'substring sum suser_name suser_sname switchoffset sysdatetime sysdatetimeoffset sysutcdatetime ' +
  'todatetimeoffset translate trim try_cast try_parse type_id type_name unicode upper user_id user_name ' +
  'var xact_state year'

const types = new Set(TYPES.split(' '))
const builtin = new Set(BUILTIN.split(' '))

/**
 * T-SQL's lexical rules for CodeMirror (`@variables`, no backslash escapes, `"` and `[` around a
 * name), with the reserved words of the server's own list (packages/mssql-sql) and the words above
 * in place of the short list the language pack ships.
 */
const dialect = SQLDialect.define({
  keywords: [...new Set([...RESERVED_WORDS, ...WORDS.split(' ')])]
    .filter((w) => !types.has(w) && !builtin.has(w))
    .join(' '),
  types: TYPES,
  builtin: BUILTIN,
  operatorChars: '*+-%<>!=^&|/~',
  specialVar: '@',
  identifierQuotes: '"',
  caseInsensitiveIdentifiers: true,
})

/** `GO`, alone on its line with an optional count and comment: where the client ends a batch. */
const GO_LINE = /^[ \t]*go(?:[ \t]+\d+)?[ \t]*(?:--.*)?$/i

const separator = Decoration.line({ class: 'cm-batch-separator' })

/** The `GO` lines in view. A line inside a string or a block comment is text of its batch. */
function separators(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const tree = syntaxTree(view.state)
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos)
      if (GO_LINE.test(line.text)) {
        const at = line.from + (line.text.length - line.text.trimStart().length)
        const inside = tree.resolveInner(at, 1).name
        if (inside !== 'String' && inside !== 'BlockComment' && inside !== 'QuotedIdentifier')
          builder.add(line.from, line.from, separator)
      }
      pos = line.to + 1
    }
  }
  return builder.finish()
}

/** Marks every batch separator of the script with a rule across the editor. */
const batchSeparators: Extension = [
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = separators(view)
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state))
          this.decorations = separators(u.view)
      }
    },
    { decorations: (v) => v.decorations },
  ),
  EditorView.baseTheme({
    '.cm-batch-separator': {
      borderBottom: '1px dashed var(--border-strong, var(--border))',
      backgroundColor: 'var(--bg-subtle)',
      fontWeight: '600',
    },
  }),
]

/**
 * T-SQL in the editor. Loaded on demand, as every language but MySQL. A script is a list of
 * batches ended by `GO` lines; the server cuts it the same way (`QueryLanguagePort.split`, the
 * splitter of packages/mssql-sql), so a batch here is a unit of the answer there.
 */
export const mssql: EditorDialect = {
  id: 'sql-mssql',
  dialect,
  // always bracketed: a T-SQL name is legal inside brackets whatever it holds
  quoteIdentifier: (name) => `[${name.replaceAll(']', ']]')}]`,
  statements: (text) => splitBatches(text).map((b) => ({ text: b.text, from: b.start, to: b.end })),
  docs: null,
  extensions: batchSeparators,
  qualifiedNames: true,
}
