/**
 * The schema of a snapshot in the three parts a dump with data needs, as pg_dump's sections:
 *
 *   pre-data   what must exist before rows can be loaded: schemas, types, functions, sequences,
 *              tables (with defaults, CHECK and NOT NULL), views
 *   post-data  what is cheaper or only correct once the rows are there: keys, indexes, foreign keys
 *              and the other constraints added with ALTER TABLE, statistics objects, rules, triggers,
 *              policies, publications, default privileges
 *   final      event triggers, after everything a trigger on DDL could see
 *
 * pg-ddl writes one script for a snapshot and has no notion of sections, so the snapshot is divided
 * here and each part is scripted on its own. An object of a pre-data kind that needs a post-data
 * object (a view that groups by a primary key) moves to post-data, and so does what needs it.
 */
import { type DbObject, type ScriptOptions, type Snapshot, scriptWithReport } from '@bettermyadmin/pg-ddl'

const POST_KINDS = new Set<DbObject['kind']>([
  'constraint',
  'index',
  'statistics',
  'rule',
  'trigger',
  'policy',
  'publication',
  'defaultPrivileges',
  'systemPrivileges',
])

export interface Sections {
  pre: Snapshot
  post: Snapshot
  final: Snapshot
  /** tables that could only be created in post-data: their rows are loaded after it */
  lateTables: Set<string>
}

const needs = (o: DbObject): string[] =>
  o.kind === 'table' ? [...o.deps, ...o.defaultDeps, ...o.checkDeps, ...o.parents.map((p) => p.key)] : o.deps

export function divide(model: Snapshot): Sections {
  const post = new Set<string>()
  const final = new Set<string>()
  for (const o of model.objects) {
    if (o.kind === 'eventTrigger') final.add(o.key)
    else if (POST_KINDS.has(o.kind)) post.add(o.key)
  }
  // what needs a post-data object comes after it
  const lateTables = new Set<string>()
  for (let changed = true; changed; ) {
    changed = false
    for (const o of model.objects) {
      if (post.has(o.key) || final.has(o.key)) continue
      if (!needs(o).some((k) => k !== o.key && post.has(k))) continue
      post.add(o.key)
      if (o.kind === 'table') lateTables.add(o.key)
      changed = true
    }
  }
  const part = (keep: (o: DbObject) => boolean, last: boolean): Snapshot => ({
    ...model,
    objects: model.objects.filter(keep),
    // said once, at the end
    skipped: last ? model.skipped : [],
  })
  const hasFinal = final.size > 0
  return {
    pre: part((o) => !post.has(o.key) && !final.has(o.key), false),
    post: part((o) => post.has(o.key), !hasFinal),
    final: part((o) => final.has(o.key), hasFinal),
    lateTables,
  }
}

const SESSION = 'SET check_function_bodies = false;\nSET client_min_messages = warning;'

/** A part's script without the two session settings pg-ddl starts with: the dump's header has them. */
function body(part: Snapshot, options: ScriptOptions): { sql: string; warnings: string[] } {
  if (part.objects.length === 0 && part.skipped.length === 0) return { sql: '', warnings: [] }
  const r = scriptWithReport(part, { ...options, drop: false })
  let sql = r.sql
  if (sql.startsWith(SESSION)) sql = sql.slice(SESSION.length).replace(/^\n+/, '')
  return { sql, warnings: r.warnings }
}

export interface SectionScripts {
  /** DROP … IF EXISTS for everything, last created first; empty unless asked for */
  drops: string
  pre: string
  post: string
  final: string
  warnings: string[]
}

export function sectionScripts(model: Snapshot, sections: Sections, options: ScriptOptions): SectionScripts {
  const pre = body(sections.pre, options)
  const post = body(sections.post, options)
  const final = body(sections.final, options)
  let drops = ''
  if (options.drop) {
    // The statements must undo the whole schema in one order (a foreign key before the table it
    // points to), which only the script of the undivided snapshot has: the drops are what it gains
    // when asked for them.
    const plain = scriptWithReport(model, { ...options, drop: false }).sql
    const dropping = scriptWithReport(model, { ...options, drop: true }).sql
    const at = plain.startsWith(SESSION) ? SESSION.length + 2 : 0
    const extra = dropping.length - plain.length
    if (extra > 2 && dropping.slice(at + extra) === plain.slice(at))
      drops = `${dropping.slice(at, at + extra - 2)}\n`
    else if (extra > 0)
      throw new Error('the DROP statements could not be told apart from the rest of the script')
  }
  return {
    drops,
    pre: pre.sql,
    post: post.sql,
    final: final.sql,
    warnings: [...pre.warnings, ...post.warnings, ...final.warnings],
  }
}
