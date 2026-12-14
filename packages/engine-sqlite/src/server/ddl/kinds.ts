/**
 * The object kinds of SQLite as data the generic list, form and preview pages are driven by: a
 * table with its columns, a table constraint, an index, a view and a trigger.
 */
import type { PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import { sqlitePartsSpec } from './parts.ts'

type Extra = Partial<Omit<PropertySpec, 'name' | 'label' | 'type'>>
const p = (type: PropertySpec['type'], name: string, label: string, extra: Extra = {}): PropertySpec => ({
  name,
  label,
  type,
  ...extra,
})
const choices = (...values: [string, string][]) => values.map(([value, label]) => ({ value, label }))

const NAME = p('text', 'name', 'Name', { required: true })

export const COLUMN: readonly PropertySpec[] = [
  NAME,
  p('text', 'was', 'Current name', {
    on: ['alter'],
    hidden: true,
    help: 'Left as it is, a changed name renames the column and keeps its data.',
  }),
  p('type', 'type', 'Type', {
    help: 'Any type name; SQLite reads its affinity from it. A STRICT table takes INT, INTEGER, REAL, TEXT, BLOB and ANY.',
  }),
  p('boolean', 'notNull', 'Not null', { default: 'false' }),
  p('expression', 'default', 'Default', {
    help: 'A constant, or an expression in parentheses. For a generated column: the expression it is computed from.',
  }),
  p('boolean', 'primaryKey', 'Primary key', { default: 'false' }),
  p('boolean', 'autoincrement', 'AUTOINCREMENT', {
    default: 'false',
    help: 'For an INTEGER PRIMARY KEY: a number is never given a second time.',
  }),
  p('boolean', 'unique', 'Unique', { default: 'false' }),
  p('select', 'collation', 'Collation', {
    options: choices(['', 'Default'], ['BINARY', 'BINARY'], ['NOCASE', 'NOCASE'], ['RTRIM', 'RTRIM']),
    default: '',
  }),
  p('select', 'generated', 'Generated', {
    options: choices(['', 'No'], ['virtual', 'Virtual'], ['stored', 'Stored']),
    default: '',
    help: 'The default is then the expression the column is computed from.',
  }),
  p('expression', 'check', 'Check', { help: 'A condition every value of the column must meet.' }),
]

export const KINDS: readonly ObjectKindSpec[] = [
  {
    kind: 'table',
    label: 'Table',
    labelPlural: 'Tables',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      NAME,
      p('list', 'columns', 'Columns', {
        item: COLUMN,
        help: 'SQLite adds, renames and drops a column in place where it can; any other change writes the table again, with its records, indexes and triggers.',
      }),
      p('textarea', 'constraints', 'Table constraints', {
        on: ['create'],
        help: 'One per line: PRIMARY KEY (a, b), UNIQUE (a), CHECK (a > 0), FOREIGN KEY (a) REFERENCES other (id).',
      }),
      p('boolean', 'strict', 'STRICT', {
        default: 'false',
        help: 'Every value must be of the type of its column.',
      }),
      p('boolean', 'withoutRowid', 'WITHOUT ROWID', {
        default: 'false',
        help: 'The records are kept by the primary key, which the table then needs.',
      }),
    ],
  },
  {
    kind: 'constraint',
    label: 'Constraint',
    labelPlural: 'Constraints',
    parentKinds: ['table'],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      p('text', 'name', 'Name', { help: 'A constraint needs no name in SQLite.' }),
      p('textarea', 'definition', 'Definition', {
        required: true,
        parts: sqlitePartsSpec('constraint'),
        help: 'PRIMARY KEY (…), UNIQUE (…), CHECK (…) or FOREIGN KEY (…) REFERENCES …. SQLite cannot change the constraints of a table in place: the table is written again.',
      }),
    ],
  },
  {
    kind: 'index',
    label: 'Index',
    labelPlural: 'Indexes',
    parentKinds: ['table'],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      NAME,
      p('boolean', 'unique', 'Unique', { default: 'false' }),
      p('text', 'columns', 'Columns', {
        required: true,
        parts: sqlitePartsSpec('index-key'),
        help: 'Columns or expressions, separated by commas: name, lower(email), created DESC.',
      }),
      p('expression', 'where', 'Where', {
        help: 'A partial index holds only the records that meet the condition.',
      }),
    ],
  },
  {
    kind: 'view',
    label: 'View',
    labelPlural: 'Views',
    parentKinds: ['schema'],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      NAME,
      p('text', 'columns', 'Column names', {
        help: 'Names for the columns of the query, separated by commas; its own when empty.',
      }),
      p('textarea', 'definition', 'Query', { required: true }),
    ],
  },
  {
    kind: 'trigger',
    label: 'Trigger',
    labelPlural: 'Triggers',
    parentKinds: ['table', 'view'],
    actions: ['create', 'alter', 'rename', 'drop'],
    properties: [
      NAME,
      p('select', 'timing', 'Time', {
        options: choices(['BEFORE', 'BEFORE'], ['AFTER', 'AFTER'], ['INSTEAD OF', 'INSTEAD OF (a view)']),
        default: 'AFTER',
      }),
      p('select', 'event', 'Event', {
        options: choices(['INSERT', 'INSERT'], ['UPDATE', 'UPDATE'], ['DELETE', 'DELETE']),
        default: 'INSERT',
      }),
      p('text', 'of', 'Of columns', {
        help: 'For UPDATE: only when one of these columns is set, separated by commas.',
      }),
      p('expression', 'when', 'When', {
        help: 'The trigger runs only for the records that meet the condition.',
      }),
      p('textarea', 'definition', 'Statements', {
        required: true,
        help: 'The statements between BEGIN and END, each ended by a semicolon.',
      }),
    ],
  },
]

export const kindSpec = (kind: string): ObjectKindSpec | undefined => KINDS.find((k) => k.kind === kind)
