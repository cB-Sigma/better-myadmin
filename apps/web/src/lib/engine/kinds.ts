import { type PmaIconName, pmaIcons } from '@bettermyadmin/ui'
import { t } from '../i18n'

/**
 * How the shell shows the object kinds an engine's catalog names
 * (docs/architecture/18-multi-engine.md#object-addressing): a picture and a heading per kind word.
 * A kind is a word of the engine ('table', 'matview', 'sequence'); one this build has no entry for
 * still shows, with a neutral picture and its own word as the heading.
 */

/** The catalog's icon words → the UI kit's icons. A name of the kit itself passes through. */
const ICON: Readonly<Record<string, PmaIconName>> = {
  database: 's_db',
  schema: 's_tree',
  table: 's_tbl',
  view: 'b_views',
  matview: 's_views',
  'foreign-table': 'b_tblexport',
  sequence: 's_sortable',
  function: 'b_routines',
  procedure: 'b_routines',
  type: 'b_plugin',
  column: 'b_props',
  index: 'b_index',
  trigger: 'b_triggers',
  synonym: 'b_relations',
  collection: 's_tbl',
}

export function kindIcon(icon: string): PmaIconName {
  if (Object.hasOwn(ICON, icon)) return ICON[icon] as PmaIconName
  return Object.hasOwn(pmaIcons, icon) ? (icon as PmaIconName) : 'b_more'
}

/** The heading of a group of objects of one kind. */
export function kindPlural(kind: string): string {
  switch (kind) {
    case 'database':
      return t('Databases')
    case 'schema':
      // i18n-new: heading of the schemas of a database (an engine with a schema level)
      return t('Schemas')
    case 'table':
      return t('Tables')
    case 'view':
      return t('Views')
    case 'matview':
      // i18n-new: heading of a schema's materialized views
      return t('Materialized views')
    case 'foreign-table':
      // i18n-new: heading of a schema's foreign tables
      return t('Foreign tables')
    case 'sequence':
      // i18n-new: heading of a schema's sequences
      return t('Sequences')
    case 'function':
      return t('Functions')
    case 'procedure':
      return t('Procedures')
    case 'type':
      // i18n-new: heading of a schema's data types (enum, composite, domain)
      return t('Types')
    case 'column':
      return t('Columns')
    case 'index':
      return t('Indexes')
    case 'trigger':
      return t('Triggers')
    case 'synonym':
      // i18n-new: heading of a schema's synonyms (SQL Server: names that stand for other objects)
      return t('Synonyms')
    case 'object-group':
      // i18n-new: heading over the kinds of object few databases have (collations, operators, casts, foreign servers)
      return t('More objects')
    default:
      return kind
  }
}

/** One object of a kind, as a table cell or a breadcrumb says it. */
export function kindSingular(kind: string): string {
  switch (kind) {
    case 'database':
      return t('Database')
    case 'schema':
      // i18n-new: the word for one schema (an engine with a schema level)
      return t('Schema')
    case 'table':
      return t('Table')
    case 'view':
      return t('View')
    case 'matview':
      // i18n-new: the word for one materialized view
      return t('Materialized view')
    case 'foreign-table':
      // i18n-new: the word for one foreign table
      return t('Foreign table')
    case 'sequence':
      // i18n-new: the word for one sequence
      return t('Sequence')
    case 'function':
      return t('Function')
    case 'procedure':
      return t('Procedure')
    case 'type':
      return t('Type')
    case 'column':
      return t('Column')
    case 'index':
      return t('Index')
    case 'trigger':
      return t('Trigger')
    case 'synonym':
      // i18n-new: the word for one synonym (a name that stands for another object)
      return t('Synonym')
    default:
      return kind
  }
}
