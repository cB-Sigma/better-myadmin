import type { GSchema } from '../model.ts'

const esc = (s: string) => s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')
/** Text inside a record label: its structure characters are escaped too. */
const rec = (s: string) => s.replace(/[\\"{}|<> ]/g, '\\$&').replace(/\n/g, '\\n')

/** The schema as a Graphviz digraph: a record per table (its columns), an edge per relation. */
export function schemaDot(schema: GSchema): string {
  const names = new Set(schema.tables.map((t) => t.name))
  let out = `digraph "${esc(schema.db)}" {\n  rankdir=LR;\n  node [shape=record, fontname="Helvetica", fontsize=10];\n  edge [fontname="Helvetica", fontsize=9];\n`
  for (const t of schema.tables) {
    const cols = t.columns
      .map((c) => `${t.primaryKey.includes(c.name) ? '* ' : ''}${c.name} : ${c.type}`)
      .map(rec)
      .join('\\l')
    out += `  "${esc(t.name)}" [label="{${rec(t.name)}|${cols}\\l}"${t.view ? ', style=dashed' : ''}];\n`
  }
  for (const r of schema.relations) {
    if (!names.has(r.table) || !names.has(r.refTable)) continue
    out += `  "${esc(r.table)}" -> "${esc(r.refTable)}" [label="${esc(r.columns.join(', '))}"${r.kind === 'internal' ? ', style=dashed' : r.kind === 'inferred' ? ', style=dotted' : ''}];\n`
  }
  return `${out}}\n`
}
