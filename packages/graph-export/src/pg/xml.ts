import type { PgEdgeType, PgEnd, PgModel, PgNodeType, PgProperty, PgSink, PgType, PgValue } from './model.ts'

const REPLACEMENT = String.fromCharCode(0xfffd)
/** XML 1.0 cannot hold most C0 control characters, U+FFFE or U+FFFF: they are written as U+FFFD. */
export function xmlSafe(s: string): string {
  let out = ''
  let from = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if ((c < 0x20 && c !== 0x9 && c !== 0xa && c !== 0xd) || c === 0xfffe || c === 0xffff) {
      out += s.slice(from, i) + REPLACEMENT
      from = i + 1
    }
  }
  return from === 0 ? s : out + s.slice(from)
}

/** Text for an attribute or element. */
export const xml = (s: string) =>
  xmlSafe(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;')

/**
 * The attributes of all node (or edge) types by name: two tables' `id` columns are one attribute,
 * of the common type, or text when the types differ.
 */
export function mergedAttributes(
  types: Array<{ properties: PgProperty[] }>,
): Map<string, { index: number; type: PgType }> {
  const out = new Map<string, { index: number; type: PgType }>()
  for (const t of types) {
    for (const p of t.properties) {
      const have = out.get(p.name)
      if (have === undefined) out.set(p.name, { index: out.size, type: p.type })
      else if (have.type !== p.type) have.type = 'string'
    }
  }
  return out
}

const GRAPHML_TYPE: Record<PgType, string> = {
  long: 'long',
  double: 'double',
  boolean: 'boolean',
  string: 'string',
  date: 'string',
  datetime: 'string',
  time: 'string',
}

/** GraphML: typed keys for the properties, the table as `labels` (nodes) and `label` (edges). */
export class GraphMlSink implements PgSink {
  readonly file = null
  #nodeAttrs = new Map<string, { index: number; type: PgType }>()
  #edgeAttrs = new Map<string, { index: number; type: PgType }>()
  #edges = 0

  begin(model: PgModel): string {
    this.#nodeAttrs = mergedAttributes(model.nodeTypes)
    this.#edgeAttrs = mergedAttributes(model.edgeTypes)
    let out =
      '<?xml version="1.0" encoding="UTF-8"?>\n<graphml xmlns="http://graphml.graphdrawing.org/xmlns" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://graphml.graphdrawing.org/xmlns http://graphml.graphdrawing.org/xmlns/1.0/graphml.xsd">\n'
    out += '  <key id="labels" for="node" attr.name="labels" attr.type="string"/>\n'
    out += '  <key id="label" for="edge" attr.name="label" attr.type="string"/>\n'
    for (const [name, a] of this.#nodeAttrs)
      out += `  <key id="n${a.index}" for="node" attr.name="${xml(name)}" attr.type="${GRAPHML_TYPE[a.type]}"/>\n`
    for (const [name, a] of this.#edgeAttrs)
      out += `  <key id="e${a.index}" for="edge" attr.name="${xml(name)}" attr.type="${GRAPHML_TYPE[a.type]}"/>\n`
    return `${out}  <graph id="G" edgedefault="directed">\n`
  }

  #data(
    prefix: string,
    attrs: Map<string, { index: number; type: PgType }>,
    props: PgProperty[],
    values: PgValue[],
  ): string {
    let out = ''
    props.forEach((p, i) => {
      const v = values[i] ?? null
      const a = attrs.get(p.name)
      if (v === null || a === undefined) return
      // a value that does not fit a typed attribute (a zero date in a date column is text) is left out
      if (a.type !== 'string' && v.type !== a.type) return
      out += `<data key="${prefix}${a.index}">${xml(v.text)}</data>`
    })
    return out
  }

  node(type: PgNodeType, id: string, values: PgValue[]): string {
    return `    <node id="${xml(id)}"><data key="labels">:${xml(type.label)}</data>${this.#data('n', this.#nodeAttrs, type.properties, values)}</node>\n`
  }

  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string {
    return `    <edge id="e${this.#edges++}" source="${xml(from.id)}" target="${xml(to.id)}"><data key="label">${xml(type.type)}</data>${this.#data('e', this.#edgeAttrs, type.properties, values)}</edge>\n`
  }

  end(): string {
    return '  </graph>\n</graphml>\n'
  }
}

const GEXF_TYPE: Record<PgType, string> = {
  long: 'long',
  double: 'double',
  boolean: 'boolean',
  string: 'string',
  date: 'string',
  datetime: 'string',
  time: 'string',
}

/** GEXF 1.3: nodes first, then edges; the table is attribute 0 of a node and the `kind` of an edge. */
export class GexfSink implements PgSink {
  readonly file = null
  #nodeAttrs = new Map<string, { index: number; type: PgType }>()
  #edgeAttrs = new Map<string, { index: number; type: PgType }>()
  #edges = 0
  #inEdges = false

  begin(model: PgModel): string {
    this.#nodeAttrs = mergedAttributes(model.nodeTypes)
    this.#edgeAttrs = mergedAttributes(model.edgeTypes)
    let out =
      '<?xml version="1.0" encoding="UTF-8"?>\n<gexf xmlns="http://gexf.net/1.3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://gexf.net/1.3 http://gexf.net/1.3/gexf.xsd" version="1.3">\n'
    out += `  <meta><creator>BetterMyAdmin</creator><description>${xml(model.name)}</description></meta>\n`
    out += '  <graph defaultedgetype="directed" mode="static">\n'
    out += '    <attributes class="node">\n      <attribute id="0" title="label" type="string"/>\n'
    for (const [name, a] of this.#nodeAttrs)
      out += `      <attribute id="${a.index + 1}" title="${xml(name)}" type="${GEXF_TYPE[a.type]}"/>\n`
    out += '    </attributes>\n'
    if (this.#edgeAttrs.size > 0) {
      out += '    <attributes class="edge">\n'
      for (const [name, a] of this.#edgeAttrs)
        out += `      <attribute id="${a.index}" title="${xml(name)}" type="${GEXF_TYPE[a.type]}"/>\n`
      out += '    </attributes>\n'
    }
    return `${out}    <nodes>\n`
  }

  #values(
    offset: number,
    attrs: Map<string, { index: number; type: PgType }>,
    props: PgProperty[],
    values: PgValue[],
  ): string {
    let out = ''
    props.forEach((p, i) => {
      const v = values[i] ?? null
      const a = attrs.get(p.name)
      if (v === null || a === undefined) return
      if (a.type !== 'string' && v.type !== a.type) return
      out += `<attvalue for="${a.index + offset}" value="${xml(v.text)}"/>`
    })
    return out
  }

  node(type: PgNodeType, id: string, values: PgValue[]): string {
    return `      <node id="${xml(id)}" label="${xml(id)}"><attvalues><attvalue for="0" value="${xml(type.label)}"/>${this.#values(1, this.#nodeAttrs, type.properties, values)}</attvalues></node>\n`
  }

  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string {
    const open = this.#inEdges ? '' : '    </nodes>\n    <edges>\n'
    this.#inEdges = true
    const atts = this.#values(0, this.#edgeAttrs, type.properties, values)
    return `${open}      <edge id="${this.#edges++}" source="${xml(from.id)}" target="${xml(to.id)}" kind="${xml(type.type)}" label="${xml(type.type)}"${
      atts === '' ? '/>' : `><attvalues>${atts}</attvalues></edge>`
    }\n`
  }

  end(): string {
    const out = `${this.#inEdges ? '    </edges>\n' : '    </nodes>\n    <edges/>\n'}  </graph>\n</gexf>\n`
    this.#inEdges = false
    return out
  }
}
