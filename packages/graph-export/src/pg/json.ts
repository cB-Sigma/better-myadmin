import type { PgEdgeType, PgEnd, PgModel, PgNodeType, PgProperty, PgSink, PgValue } from './model.ts'

/** A JSON value: numbers and booleans as such, everything else (dates included) as text. */
function jsonValue(v: Exclude<PgValue, null>): string {
  if (v.type === 'long') return /^-?\d{1,15}$/.test(v.text) ? v.text : JSON.stringify(v.text)
  if (v.type === 'double') {
    // the text is a JSON number already, unless it has a form JSON lacks (`.5`, `5.`)
    if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/.test(v.text)) return v.text
    return Number.isFinite(Number(v.text)) ? String(Number(v.text)) : JSON.stringify(v.text)
  }
  if (v.type === 'boolean') return v.text
  return JSON.stringify(v.text)
}

function members(props: PgProperty[], values: PgValue[]): string[] {
  const out: string[] = []
  props.forEach((p, i) => {
    const v = values[i] ?? null
    if (v !== null) out.push(`${JSON.stringify(p.name)}: ${jsonValue(v)}`)
  })
  return out
}

/**
 * JSON Graph Format v2 (https://jsongraphformat.info): `graph.nodes` keyed by node id, the table
 * as the node's `label`, the columns in `metadata`; `graph.edges` with `relation`.
 */
export class JgfSink implements PgSink {
  readonly file = null
  #nodes = 0
  #inEdges = false

  begin(model: PgModel): string {
    return `{\n  "graph": {\n    "id": ${JSON.stringify(model.name)},\n    "type": "property graph",\n    "directed": true,\n    "metadata": { "generator": "BetterMyAdmin" },\n    "nodes": {\n`
  }
  node(type: PgNodeType, id: string, values: PgValue[]): string {
    return `${this.#nodes++ === 0 ? '' : ',\n'}      ${JSON.stringify(id)}: { "label": ${JSON.stringify(type.label)}, "metadata": { ${members(type.properties, values).join(', ')} } }`
  }
  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string {
    const open = this.#inEdges ? ',\n' : `${this.#nodes === 0 ? '' : '\n'}    },\n    "edges": [\n`
    this.#inEdges = true
    const meta = members(type.properties, values)
    return `${open}      { "source": ${JSON.stringify(from.id)}, "target": ${JSON.stringify(to.id)}, "relation": ${JSON.stringify(type.type)}${
      meta.length === 0 ? '' : `, "metadata": { ${meta.join(', ')} }`
    } }`
  }
  end(): string {
    const out = this.#inEdges
      ? '\n    ]\n  }\n}\n'
      : `${this.#nodes === 0 ? '' : '\n'}    },\n    "edges": []\n  }\n}\n`
    this.#nodes = 0
    this.#inEdges = false
    return out
  }
}

/** Cytoscape.js elements JSON: `elements.nodes[].data` and `elements.edges[].data`. */
export class CytoscapeSink implements PgSink {
  readonly file = null
  #nodes = 0
  #edges = 0
  #inEdges = false

  begin(): string {
    return '{\n  "elements": {\n    "nodes": [\n'
  }
  node(type: PgNodeType, id: string, values: PgValue[]): string {
    // the element's own fields first: a column named `id` or `label` is kept under `properties`
    const data = [`"id": ${JSON.stringify(id)}`, `"label": ${JSON.stringify(type.label)}`]
    return `${this.#nodes++ === 0 ? '' : ',\n'}      { "data": { ${data.join(', ')}, "properties": { ${members(type.properties, values).join(', ')} } } }`
  }
  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string {
    const open = this.#inEdges ? ',\n' : `${this.#nodes === 0 ? '' : '\n'}    ],\n    "edges": [\n`
    this.#inEdges = true
    const data = [
      `"id": ${JSON.stringify(`e${this.#edges++}`)}`,
      `"source": ${JSON.stringify(from.id)}`,
      `"target": ${JSON.stringify(to.id)}`,
      `"label": ${JSON.stringify(type.type)}`,
    ]
    return `${open}      { "data": { ${data.join(', ')}, "properties": { ${members(type.properties, values).join(', ')} } } }`
  }
  end(): string {
    const out = this.#inEdges
      ? '\n    ]\n  }\n}\n'
      : `${this.#nodes === 0 ? '' : '\n'}    ],\n    "edges": []\n  }\n}\n`
    this.#nodes = 0
    this.#edges = 0
    this.#inEdges = false
    return out
  }
}
