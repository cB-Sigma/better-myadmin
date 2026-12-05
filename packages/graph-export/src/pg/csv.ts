import type { PgEdgeType, PgEnd, PgModel, PgNodeType, PgProperty, PgSink, PgType, PgValue } from './model.ts'

const CSV_TYPE: Record<PgType, string> = {
  long: 'long',
  double: 'double',
  boolean: 'boolean',
  string: 'string',
  date: 'date',
  datetime: 'localdatetime',
  // TIME holds durations too ('-12:00:00', '838:59:59'): kept as text
  time: 'string',
}

/** A field: quoted when it holds a quote, a comma or a line break; '' stays distinct from NULL. */
function field(s: string): string {
  return s === '' || /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_')

/**
 * CSV files in the header convention of `neo4j-admin database import` (also read by Memgraph's
 * LOAD CSV and most graph tools): a nodes file per label (`:ID(group)`, typed property columns,
 * `:LABEL`) and a relationships file per type (`:START_ID`, `:END_ID`, `:TYPE`), plus a README
 * with the import command. The files are the entries of one ZIP archive.
 */
export class CsvSink implements PgSink {
  file: string | null = 'README.txt'
  #names = new Map<PgNodeType | PgEdgeType, { file: string; group: string }>()
  #current: PgNodeType | PgEdgeType | null = null

  begin(model: PgModel): string {
    const used = new Set<string>()
    const unique = (base: string) => {
      let name = base
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`
      used.add(name.toLowerCase())
      return name
    }
    for (const t of model.nodeTypes) {
      const group = unique(safe(t.label))
      this.#names.set(t, { file: `nodes_${group}.csv`, group })
    }
    for (const t of model.edgeTypes) {
      const group = unique(`${safe(t.from.label)}__${safe(t.type)}`)
      this.#names.set(t, { file: `relationships_${group}.csv`, group })
    }
    const nodes = model.nodeTypes.map((t) => `  --nodes=${this.#names.get(t)?.file}`)
    const rels = model.edgeTypes.map((t) => `  --relationships=${this.#names.get(t)?.file}`)
    this.file = 'README.txt'
    return [
      `Property graph of ${model.name}, exported by BetterMyAdmin.`,
      '',
      'One nodes_*.csv file per table (label) and one relationships_*.csv file per relation,',
      'with the headers neo4j-admin expects. To load them into an empty Neo4j 5 database:',
      '',
      'neo4j-admin database import full neo4j \\',
      '  --multiline-fields=true \\',
      [...nodes, ...rels].join(' \\\n'),
      '',
      'Dates are ISO 8601. An empty unquoted field is NULL; "" is an empty string.',
      '',
    ].join('\n')
  }

  #header(props: PgProperty[]): string[] {
    // a colon separates a header's name from its type
    return props.map((p) => field(`${p.name.replace(/:/g, '_')}:${CSV_TYPE[p.type]}`))
  }

  #row(props: PgProperty[], values: PgValue[]): string[] {
    return props.map((p, i) => {
      const v = values[i] ?? null
      if (v === null) return ''
      // a value that does not fit a typed column (a zero date) would stop the import: left out
      if (p.type !== 'string' && CSV_TYPE[p.type] !== 'string' && v.type !== p.type) return ''
      return field(v.text)
    })
  }

  #switch(type: PgNodeType | PgEdgeType, header: () => string): string {
    if (this.#current === type) return ''
    this.#current = type
    this.file = this.#names.get(type)?.file ?? 'graph.csv'
    return header()
  }

  node(type: PgNodeType, id: string, values: PgValue[]): string {
    const n = this.#names.get(type)
    const head = this.#switch(
      type,
      () => `${[`:ID(${n?.group})`, ...this.#header(type.properties), ':LABEL'].join(',')}\n`,
    )
    return `${head}${[field(id), ...this.#row(type.properties, values), field(type.label)].join(',')}\n`
  }

  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string {
    const a = this.#names.get(type.from)?.group
    const b = this.#names.get(type.to)?.group
    const head = this.#switch(
      type,
      () => `${[`:START_ID(${a})`, `:END_ID(${b})`, ':TYPE', ...this.#header(type.properties)].join(',')}\n`,
    )
    return `${head}${[field(from.id), field(to.id), field(type.type), ...this.#row(type.properties, values)].join(',')}\n`
  }

  end(): string {
    return ''
  }
}
