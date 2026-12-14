/**
 * A query with a row limit, another order, or as a count. T-SQL has no clause that can be put
 * around any query: a derived table refuses an ORDER BY, unnamed and duplicate columns, and a
 * common table expression. So the clauses are added to the query itself, and only where that
 * cannot change what it means; everything else answers null and runs as written.
 */
import { classifyBatch } from './classify.ts'
import { type Token, isTrivia, lexTsql } from './lexer.ts'
import { quoteName } from './quote.ts'

interface Shape {
  tokens: Token[]
  /** Indexes into `tokens` of the tokens that are not trivia, with their depth. */
  sig: { i: number; depth: number; w: string }[]
  /** Offset after the last token of the query, a closing semicolon left out. */
  end: number
  /** Offsets of the top-level ORDER BY and of what follows it (OPTION, or `end`). */
  orderStart: number | null
  tailStart: number
}

function shape(text: string): Shape | null {
  const info = classifyBatch(text)
  if (!info.single || info.kind !== 'select' || info.hasInto || info.hasFor) return null
  const tokens = lexTsql(text)
  if (tokens.some((t) => t.unterminated)) return null
  const sig: Shape['sig'] = []
  let depth = 0
  tokens.forEach((t, i) => {
    if (isTrivia(t)) return
    if (t.kind === 'punctuation' && t.text === ')') depth = Math.max(0, depth - 1)
    sig.push({ i, depth, w: t.kind === 'word' ? t.text.toLowerCase() : '' })
    if (t.kind === 'punctuation' && t.text === '(') depth++
  })
  while (sig.length > 0 && (tokens[(sig[sig.length - 1] as Shape['sig'][number]).i] as Token).text === ';')
    sig.pop()
  const lastSig = sig[sig.length - 1]
  if (lastSig === undefined) return null
  // NEXT VALUE FOR takes no ORDER BY, OFFSET or derived table around it, and each run of the query
  // draws numbers from the sequence: such a query runs only as written
  if (sig.some((x, k) => x.w === 'next' && sig[k + 1]?.w === 'value' && sig[k + 2]?.w === 'for')) return null
  const end = (tokens[lastSig.i] as Token).end
  let orderStart: number | null = null
  let tailStart = end
  for (let k = 0; k < sig.length; k++) {
    const x = sig[k] as Shape['sig'][number]
    if (x.depth > 0) continue
    const next = sig[k + 1]
    if (x.w === 'order' && next?.w === 'by') orderStart = (tokens[x.i] as Token).start
    else if (x.w === 'option' && next !== undefined && (tokens[next.i] as Token).text === '(')
      tailStart = (tokens[x.i] as Token).start
  }
  return { tokens, sig, end, orderStart, tailStart }
}

/**
 * The query returning at most `limit` rows after skipping `offset`; null when it is not a single
 * query, when it already limits its rows (TOP, OFFSET) or makes something else of them (INTO, FOR
 * XML), when it draws from a sequence (NEXT VALUE FOR), or when it has no ORDER BY and cannot take
 * the empty one (DISTINCT, UNION).
 */
export function withRowLimit(text: string, limit: number, offset = 0): string | null {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) return null
  const info = classifyBatch(text)
  const s = shape(text)
  if (s === null || info.hasTop || info.hasOffset) return null
  const page = `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
  if (!info.hasOrderBy && (info.distinct || info.setOperator)) return null
  // the empty order: OFFSET needs an ORDER BY, and this one sorts nothing
  const clause = info.hasOrderBy ? page : `ORDER BY (SELECT NULL) ${page}`
  return splice(text, s.tailStart, s.tailStart, clause)
}

/** The query in another order: its ORDER BY replaced, or added. null as `withRowLimit`. */
export function withOrder(
  text: string,
  order: readonly { column: string; dir: 'asc' | 'desc' }[],
): string | null {
  if (order.length === 0) return text
  const info = classifyBatch(text)
  const s = shape(text)
  if (s === null || info.hasTop || info.hasOffset) return null
  const clause = `ORDER BY ${order.map((o) => `${quoteName(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
  return splice(text, s.orderStart ?? s.tailStart, s.tailStart, clause)
}

/**
 * A query that answers one row with the number of rows `text` returns; null as `withRowLimit`, and
 * for a query that starts with WITH. The server refuses it when the query has columns without a
 * name or two of the same name.
 */
export function countQuery(text: string): string | null {
  const info = classifyBatch(text)
  const s = shape(text)
  if (s === null || info.with || info.hasTop || info.hasOffset || info.hasOption) return null
  // an order does not change a count, and a derived table may not have one
  const body = text.slice(0, s.orderStart ?? s.end).trimEnd()
  return `SELECT COUNT_BIG(*) FROM (\n${body}\n) AS bma_count`
}

/** `text` with the piece from `from` to `to` replaced by `clause` on a line of its own. */
function splice(text: string, from: number, to: number, clause: string): string {
  const before = text.slice(0, from).trimEnd()
  const after = text.slice(to)
  // a line comment before the place must end before the clause starts
  return `${before}\n${clause}${after === '' || /^[\s;]/.test(after) ? after : ` ${after}`}`
}
