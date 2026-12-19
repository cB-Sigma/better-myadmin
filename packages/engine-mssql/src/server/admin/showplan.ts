/**
 * SQL Server's XML showplan read into the plan tree the explain page draws. The showplan is the
 * server's own, well-formed XML: a small reader of elements and attributes is all it needs (no
 * DTD, no namespaces beyond the default one, no mixed content).
 */
import type { PlanNode, PlanTree } from '@bettermyadmin/engine-api/server'

export interface XmlElement {
  name: string
  attrs: Record<string, string>
  children: XmlElement[]
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) =>
    e.startsWith('#x')
      ? String.fromCodePoint(Number.parseInt(e.slice(2), 16))
      : e.startsWith('#')
        ? String.fromCodePoint(Number(e.slice(1)))
        : (ENTITIES[e] ?? m),
  )

const NAME_START = /[A-Za-z_]/
const NAME = /[\w.:-]/
const SPACE = /\s/

/** The first index of `needle` at or after `from`, for a `from` that never decreases: the text is read once. */
function finder(text: string, needle: string): (from: number) => number {
  let found = -2
  return (from) => {
    if (found === -1 || found >= from) return found
    found = text.indexOf(needle, from)
    return found
  }
}

/**
 * The elements of an XML document; text between elements is not kept. Read character by character,
 * in one pass: a regex for a tag and its attributes took polynomial time on text that is not one
 * (many `<?` without `?>`, a long name without `=`), and a plan can carry the user's statement.
 */
export function parseXml(xml: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [] }
  const stack: XmlElement[] = [root]
  const lt = finder(xml, '<')
  const gt = finder(xml, '>')
  const commentEnd = finder(xml, '-->')
  const isName = (i: number) => i < xml.length && NAME.test(xml[i] as string)
  const isSpace = (i: number) => i < xml.length && SPACE.test(xml[i] as string)
  /** `name="value"` or `name='value'` at `i`: the end, the name and the value; null when it is not one. */
  const attribute = (i: number): [number, string, string] | null => {
    let at = i
    while (isName(at)) at++
    if (at === i) return null
    const name = xml.slice(i, at)
    while (isSpace(at)) at++
    if (xml[at] !== '=') return null
    at++
    while (isSpace(at)) at++
    const quote = xml[at]
    if (quote !== '"' && quote !== "'") return null
    // a value has no < in it (XML escapes it): so a tag is never read past the next <
    let close = at + 1
    while (close < xml.length && xml[close] !== quote && xml[close] !== '<') close++
    if (xml[close] !== quote) return null
    return [close + 1, name, xml.slice(at + 1, close)]
  }
  /** The element of a tag at `i` (after its `<`), and where the tag ends; null when it is not one. */
  const tag = (i: number): { end: number; close: boolean; self: boolean; el: XmlElement } | null => {
    let at = i
    const close = xml[at] === '/'
    if (close) at++
    if (at >= xml.length || !NAME_START.test(xml[at] as string)) return null
    const nameStart = at
    while (isName(at)) at++
    const name = xml.slice(nameStart, at)
    const el: XmlElement = {
      name: name.includes(':') ? name.slice(name.indexOf(':') + 1) : name,
      attrs: {},
      children: [],
    }
    for (;;) {
      let next = at
      while (isSpace(next)) next++
      const a = next > at ? attribute(next) : null
      if (a === null) {
        at = next
        break
      }
      if (!a[1].startsWith('xmlns')) el.attrs[a[1]] = decode(a[2])
      at = a[0]
    }
    const self = xml[at] === '/'
    if (self) at++
    if (xml[at] !== '>') return null
    return { end: at + 1, close, self, el }
  }
  for (let at = lt(0); at >= 0; at = lt(at)) {
    if (xml.startsWith('<!--', at)) {
      const end = commentEnd(at + 4)
      if (end >= 0) {
        at = end + 3
        continue
      }
    } else if (xml[at + 1] === '?') {
      // <?…?> with no > inside
      const end = gt(at + 2)
      if (end >= at + 3 && xml[end - 1] === '?') {
        at = end + 1
        continue
      }
    } else {
      const t = tag(at + 1)
      if (t !== null) {
        if (t.close) {
          if (stack.length > 1) stack.pop()
        } else {
          stack[stack.length - 1]?.children.push(t.el)
          if (!t.self) stack.push(t.el)
        }
        at = t.end
        continue
      }
    }
    at++
  }
  return root
}

const child = (e: XmlElement, name: string) => e.children.find((c) => c.name === name)
/** Every element named `name` below `e`, not looking inside a nested RelOp. */
function below(e: XmlElement, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of e.children) {
    if (c.name === name) out.push(c)
    if (c.name !== 'RelOp') below(c, name, out)
  }
  return out
}
/** The RelOps directly below `e`: those with no RelOp between. */
function childOps(e: XmlElement, out: XmlElement[] = []): XmlElement[] {
  for (const c of e.children) {
    if (c.name === 'RelOp') out.push(c)
    else childOps(c, out)
  }
  return out
}
const n = (v: string | undefined): number | null => (v === undefined || v === '' ? null : Number(v))
const unbracket = (v: string | undefined): string | null =>
  v === undefined ? null : v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).replace(/]]/g, ']') : v

/** A column as `alias.column` (or `table.column`), without the brackets the server writes. */
const columnName = (c: XmlElement) =>
  [unbracket(c.attrs.Alias ?? c.attrs.Table), unbracket(c.attrs.Column)].filter((x) => x !== null).join('.')

/** "col = expr" of the seek keys of an index seek. */
function seekText(sp: XmlElement): string {
  const OPS: Record<string, string> = { EQ: '=', LT: '<', LE: '<=', GT: '>', GE: '>=', NE: '<>' }
  const parts: string[] = []
  for (const range of [...below(sp, 'Prefix'), ...below(sp, 'StartRange'), ...below(sp, 'EndRange')]) {
    const columns = child(range, 'RangeColumns')
    const expressions = child(range, 'RangeExpressions')
    const cols = columns !== undefined ? columns.children.filter((c) => c.name === 'ColumnReference') : []
    const exprs = expressions !== undefined ? expressions.children.map((e) => e.attrs.ScalarString ?? '') : []
    const op = OPS[range.attrs.ScanType ?? ''] ?? range.attrs.ScanType ?? ''
    cols.forEach((c, i) => parts.push(`${columnName(c)} ${op} ${exprs[i] ?? ''}`))
  }
  return parts.join(' AND ')
}

const OP_ELEMENTS = new Set([
  'OutputList',
  'Warnings',
  'MemoryFractions',
  'RunTimeInformation',
  'RunTimePartitionSummary',
  'InternalInfo',
  'DefinedValues',
])

function nodeOf(op: XmlElement, analyzed: boolean): PlanNode {
  const a = op.attrs
  // the element that says what the operator is (<IndexScan>, <NestedLoops>, <Hash>, …)
  const body = op.children.find((c) => !OP_ELEMENTS.has(c.name))
  const object = body !== undefined ? (child(body, 'Object') ?? below(body, 'Object')[0]) : undefined
  const conditions: Record<string, string> = {}
  if (body !== undefined) {
    const predicate = child(body, 'Predicate')
    const s = predicate !== undefined ? below(predicate, 'ScalarOperator')[0]?.attrs.ScalarString : undefined
    if (s !== undefined) conditions.Predicate = s
    const seek = child(body, 'SeekPredicates')
    if (seek !== undefined) {
      const text = seekText(seek)
      if (text !== '') conditions['Seek Predicates'] = text
    }
    const residual = child(body, 'ProbeResidual')
    const r = residual !== undefined ? below(residual, 'ScalarOperator')[0]?.attrs.ScalarString : undefined
    if (r !== undefined) conditions['Probe Residual'] = r
    for (const [el, label] of [
      ['HashKeysBuild', 'Hash Keys Build'],
      ['HashKeysProbe', 'Hash Keys Probe'],
      ['OuterReferences', 'Outer References'],
      ['OrderBy', 'Order By'],
    ] as const) {
      const k = child(body, el)
      if (k !== undefined) conditions[label] = below(k, 'ColumnReference').map(columnName).join(', ')
    }
  }
  const details: Record<string, unknown> = {}
  if (a.LogicalOp !== undefined && a.LogicalOp !== a.PhysicalOp) details['Logical Operation'] = a.LogicalOp
  for (const [k, label] of [
    ['EstimateIO', 'Estimated I/O Cost'],
    ['EstimateCPU', 'Estimated CPU Cost'],
    ['AvgRowSize', 'Estimated Row Size'],
    ['EstimateRebinds', 'Estimated Rebinds'],
    ['EstimateRewinds', 'Estimated Rewinds'],
    ['EstimatedExecutionMode', 'Estimated Execution Mode'],
    ['EstimatedRowsRead', 'Estimated Rows Read'],
    ['TableCardinality', 'Table Cardinality'],
  ] as const)
    if (a[k] !== undefined) details[label] = Number.isNaN(Number(a[k])) ? a[k] : Number(a[k])
  if (a.Parallel === '1' || a.Parallel === 'true') details.Parallel = true
  if (body?.attrs.Ordered !== undefined)
    details.Ordered = body.attrs.Ordered === '1' || body.attrs.Ordered === 'true'
  const output = child(op, 'OutputList')
  if (output !== undefined && output.children.length > 0)
    details['Output List'] = output.children.map(columnName)
  const warnings = child(op, 'Warnings')
  if (warnings !== undefined) details.Warnings = warningsOf(warnings)

  let actual: PlanNode['actual'] = null
  const runtime = child(op, 'RunTimeInformation')
  if (analyzed && runtime !== undefined) {
    let rows = 0
    let loops = 0
    let elapsed: number | null = null
    for (const t of runtime.children) {
      rows += Number(t.attrs.ActualRows ?? 0)
      loops += Number(t.attrs.ActualExecutions ?? 0)
      const ms = n(t.attrs.ActualElapsedms)
      if (ms !== null) elapsed = Math.max(elapsed ?? 0, ms)
      if (t.attrs.ActualLogicalReads !== undefined)
        details['Actual Logical Reads'] =
          Number(details['Actual Logical Reads'] ?? 0) + Number(t.attrs.ActualLogicalReads)
    }
    if (runtime.children[0]?.attrs.ActualExecutionMode !== undefined)
      details['Actual Execution Mode'] = runtime.children[0].attrs.ActualExecutionMode
    // the server counts rows over all executions; the tree reads them per loop, like PostgreSQL's
    actual = { startupMs: null, totalMs: elapsed, rows: loops > 0 ? rows / loops : 0, loops }
  }

  const children = childOps(body ?? op).map((c) => nodeOf(c, analyzed))
  let exclusiveMs: number | null = null
  if (actual?.totalMs != null) {
    // in row mode a node's time includes its children's
    const inChildren = children.reduce((sum, c) => sum + (c.actual?.totalMs ?? 0), 0)
    exclusiveMs = Math.max(0, actual.totalMs - inChildren)
  }
  return {
    type: a.PhysicalOp ?? body?.name ?? 'RelOp',
    relation:
      object !== undefined
        ? [unbracket(object.attrs.Schema), unbracket(object.attrs.Table)]
            .filter((x) => x !== null)
            .join('.') || null
        : null,
    alias: unbracket(object?.attrs.Alias),
    index: unbracket(object?.attrs.Index),
    cost:
      a.EstimatedTotalSubtreeCost !== undefined
        ? { startup: 0, total: Number(a.EstimatedTotalSubtreeCost) }
        : null,
    rows: n(a.EstimateRows),
    actual,
    exclusiveMs,
    conditions,
    details,
    children,
  }
}

function warningsOf(w: XmlElement): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(w.attrs)) if (v === '1' || v === 'true') out.push(k)
  for (const c of w.children) {
    if (c.name === 'ColumnsWithNoStatistics')
      out.push(`No statistics: ${below(c, 'ColumnReference').map(columnName).join(', ')}`)
    else if (c.name === 'PlanAffectingConvert')
      out.push(`${c.attrs.ConvertIssue ?? 'Convert'}: ${c.attrs.Expression ?? ''}`)
    else if (c.name === 'SpillToTempDb') out.push(`Spill to tempdb (level ${c.attrs.SpillLevel ?? '?'})`)
    else out.push(c.name)
  }
  return out
}

/** The indexes the optimizer says would help, as the statements that would create them. */
function missingIndexes(qp: XmlElement): string[] {
  const out: string[] = []
  for (const group of below(qp, 'MissingIndexGroup')) {
    for (const mi of below(group, 'MissingIndex')) {
      const cols = (usage: string) =>
        mi.children
          .filter((g) => g.name === 'ColumnGroup' && g.attrs.Usage === usage)
          .flatMap((g) => g.children.map((c) => c.attrs.Name ?? ''))
      const keys = [...cols('EQUALITY'), ...cols('INEQUALITY')]
      const include = cols('INCLUDE')
      out.push(
        `CREATE INDEX … ON ${mi.attrs.Database ?? ''}.${mi.attrs.Schema ?? ''}.${mi.attrs.Table ?? ''} (${keys.join(', ')})${
          include.length > 0 ? ` INCLUDE (${include.join(', ')})` : ''
        } -- impact ${group.attrs.Impact ?? '?'}%`,
      )
    }
  }
  return out
}

/** One statement of a showplan as a node, its plan below it. */
function statementNode(
  stmt: XmlElement,
  analyzed: boolean,
): { node: PlanNode; compileMs: number | null; elapsedMs: number | null; details: Record<string, unknown> } {
  const a = stmt.attrs
  const qp = child(stmt, 'QueryPlan')
  const top = qp !== undefined ? childOps(qp)[0] : undefined
  const details: Record<string, unknown> = {}
  if (qp !== undefined) {
    for (const [k, label] of [
      ['DegreeOfParallelism', 'Degree of Parallelism'],
      ['CachedPlanSize', 'Cached Plan Size (KB)'],
      ['CompileCPU', 'Compile CPU (ms)'],
      ['CompileMemory', 'Compile Memory (KB)'],
    ] as const)
      if (qp.attrs[k] !== undefined) details[label] = Number(qp.attrs[k])
    const grant = child(qp, 'MemoryGrantInfo')
    if (grant?.attrs.GrantedMemory !== undefined)
      details['Memory Grant (KB)'] = Number(grant.attrs.GrantedMemory)
    const missing = missingIndexes(qp)
    if (missing.length > 0) details['Missing Indexes'] = missing
    const warnings = child(qp, 'Warnings')
    if (warnings !== undefined) details.Warnings = warningsOf(warnings)
  }
  for (const [k, label] of [
    ['StatementOptmLevel', 'Optimization Level'],
    ['StatementOptmEarlyAbortReason', 'Reason For Early Termination'],
    ['CardinalityEstimationModelVersion', 'Cardinality Estimation Model'],
    ['QueryHash', 'Query Hash'],
    ['QueryPlanHash', 'Query Plan Hash'],
  ] as const)
    if (a[k] !== undefined) details[label] = a[k]
  const times = qp !== undefined ? child(qp, 'QueryTimeStats') : undefined
  const children = top !== undefined ? [nodeOf(top, analyzed)] : []
  const elapsed = analyzed ? n(times?.attrs.ElapsedTime) : null
  return {
    node: {
      type: a.StatementType ?? 'Statement',
      relation: null,
      alias: null,
      index: null,
      cost:
        a.StatementSubTreeCost !== undefined ? { startup: 0, total: Number(a.StatementSubTreeCost) } : null,
      rows: n(a.StatementEstRows),
      actual:
        analyzed && children[0]?.actual != null
          ? { ...children[0].actual, totalMs: elapsed ?? children[0].actual.totalMs }
          : null,
      exclusiveMs: null,
      conditions: a.StatementText !== undefined ? { Statement: a.StatementText.trim() } : {},
      details,
      children,
    },
    compileMs: qp !== undefined ? n(qp.attrs.CompileTime) : null,
    elapsedMs: elapsed,
    details,
  }
}

/**
 * The plans of a batch (one showplan document per statement, or one with every statement) as one
 * tree: the statement itself when there is one, else a batch node with a child per statement.
 */
export function planTree(xmls: readonly string[], statement: string, analyzed: boolean): PlanTree {
  const statements: XmlElement[] = []
  for (const xml of xmls) {
    const doc = parseXml(xml)
    for (const s of ['StmtSimple', 'StmtCond', 'StmtCursor', 'StmtReceive', 'StmtUseDb'].flatMap((name) =>
      findAll(doc, name),
    ))
      statements.push(s)
  }
  const nodes = statements.map((s) => statementNode(s, analyzed))
  const sum = (xs: (number | null)[]) =>
    xs.every((x) => x === null) ? null : xs.reduce<number>((t, x) => t + (x ?? 0), 0)
  const root: PlanNode =
    nodes.length === 1 && nodes[0] !== undefined
      ? nodes[0].node
      : {
          type: 'Batch',
          relation: null,
          alias: null,
          index: null,
          cost: { startup: 0, total: nodes.reduce((t, x) => t + (x.node.cost?.total ?? 0), 0) },
          rows: null,
          actual: null,
          exclusiveMs: null,
          conditions: {},
          details: {},
          children: nodes.map((x) => x.node),
        }
  return {
    root,
    planningMs: sum(nodes.map((x) => x.compileMs)),
    executionMs: analyzed ? sum(nodes.map((x) => x.elapsedMs)) : null,
    statement,
    details: nodes.length === 1 ? (nodes[0]?.details ?? {}) : {},
    raw: xmls.length === 1 ? xmls[0] : xmls,
  }
}

function findAll(e: XmlElement, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of e.children) {
    if (c.name === name) out.push(c)
    // a statement's plan holds no other statements, but a condition's branches do
    else findAll(c, name, out)
  }
  return out
}
