import { type Token, TokenFlag, TokenType, tokenize } from '@bettermyadmin/sql-lexer'

/**
 * Suggested relations (BetterMyAdmin-only, X66): the column equalities between two tables that a
 * statement joins on. Works on the token stream, so it reads statement digests
 * (performance_schema writes `` `o` . `customer_id` = `c` . `id` `` and may cut the text off with
 * `...`) as well as statements from the SQL history. Fixed rules only: nothing is guessed.
 */

/** The equalities of one statement between two table references (the same table twice in a self-join). */
export interface JoinGroup {
  left: string
  right: string
  /** [column of `left`, column of `right`] */
  pairs: Array<[string, string]>
}

export interface ExtractContext {
  /** the database whose tables are looked for */
  db: string
  /** the default database of the statement (a digest's SCHEMA_NAME), or null */
  defaultDb: string | null
  /** table → its columns */
  tables: ReadonlyMap<string, readonly string[]>
}

interface Inst {
  /** the table of `db`, or null (another database, a derived table, a table that is not known) */
  table: string | null
  alias: string
  qualifier: string | null
}
interface Ref {
  parts: string[]
}
interface Scope {
  parent: Scope | null
  insts: Inst[]
  eqs: Array<[Ref, Ref]>
  usings: Array<{ inst: Inst; cols: string[] }>
  expectTable: boolean
  inFrom: boolean
  /** open parentheses of this scope that are not part of its FROM clause */
  groups: number
  pendingDerived: boolean
}

const FROM_END = new Set([
  'WHERE',
  'GROUP BY',
  'ORDER BY',
  'HAVING',
  'LIMIT',
  'SET',
  'VALUES',
  'WINDOW',
  'PROCEDURE',
  'FOR UPDATE',
  'LOCK IN SHARE MODE',
])
const NOT_ALIAS = new Set(['USING', 'ON', 'USE', 'FORCE', 'IGNORE', 'PARTITION', 'TABLESAMPLE'])

const isOp = (t: Token | undefined, s: string) =>
  t !== undefined && t.type === TokenType.Operator && t.token === s
const kw = (t: Token | undefined): string | null =>
  t !== undefined && t.type === TokenType.Keyword ? (t.keyword ?? t.token).toUpperCase() : null

/** The name a token stands for when it is read as an identifier, or null. */
function ident(t: Token | undefined): string | null {
  if (t === undefined) return null
  if (t.type === TokenType.None) return t.token === '' ? null : t.token
  if (t.type === TokenType.Symbol) return (t.flags & TokenFlag.SYMBOL_BACKTICK) !== 0 ? String(t.value) : null
  if (t.type === TokenType.String && (t.flags & TokenFlag.STRING_DOUBLE_QUOTES) !== 0) return null
  if (t.type === TokenType.Keyword && (t.flags & TokenFlag.KEYWORD_RESERVED) === 0) return t.token
  return null
}

/** `a`, `a.b` or `a.b.c` at `i`: the parts and the index after them. */
function chain(toks: Token[], i: number): { parts: string[]; next: number } | null {
  const first = ident(toks[i])
  if (first === null) return null
  const parts = [first]
  let j = i + 1
  while (parts.length < 3 && isOp(toks[j], '.')) {
    const p = ident(toks[j + 1])
    // after a dot any word is a name (`t`.`order`)
    const word = p ?? (toks[j + 1]?.type === TokenType.Keyword ? (toks[j + 1]?.token ?? null) : null)
    if (word === null) return null
    parts.push(word)
    j += 2
  }
  if (isOp(toks[j], '.')) return null
  return { parts, next: j }
}

const same = (a: string, b: string) => a === b || a.toLowerCase() === b.toLowerCase()

function findTable(ctx: ExtractContext, name: string): string | null {
  if (ctx.tables.has(name)) return name
  let hit: string | null = null
  for (const t of ctx.tables.keys()) {
    if (t.toLowerCase() !== name.toLowerCase()) continue
    if (hit !== null) return null
    hit = t
  }
  return hit
}

function findColumn(ctx: ExtractContext, table: string, name: string): string | null {
  for (const c of ctx.tables.get(table) ?? []) if (c.toLowerCase() === name.toLowerCase()) return c
  return null
}

export function extractJoins(sql: string, ctx: ExtractContext): JoinGroup[] {
  let toks: Token[]
  try {
    toks = tokenize(sql).filter(
      (t) =>
        t.type !== TokenType.Whitespace && t.type !== TokenType.Comment && t.type !== TokenType.Delimiter,
    )
  } catch {
    return []
  }
  const newScope = (parent: Scope | null): Scope => ({
    parent,
    insts: [],
    eqs: [],
    usings: [],
    expectTable: false,
    inFrom: false,
    groups: 0,
    pendingDerived: false,
  })
  const scopes: Scope[] = []
  let scope = newScope(null)
  scopes.push(scope)
  /** what each open parenthesis is */
  const parens: Array<'scope' | 'from' | 'group'> = []

  const readAlias = (
    i: number,
    s: Scope,
    table: string | null,
    written: string,
    qualifier: string | null,
  ) => {
    let j = i
    if (kw(toks[j]) === 'AS') j++
    let alias = written
    const a = ident(toks[j])
    if (a !== null && !(toks[j]?.type === TokenType.Keyword && NOT_ALIAS.has(a.toUpperCase()))) {
      alias = a
      j++
    } else if (kw(toks[i]) === 'AS') {
      j = i
    }
    s.insts.push({ table, alias, qualifier })
    return j
  }

  let i = 0
  while (i < toks.length) {
    const t = toks[i] as Token
    if (isOp(t, '(')) {
      const k = kw(toks[i + 1])
      if (k === 'SELECT' || k === 'WITH') {
        if (scope.expectTable && scope.groups === 0) scope.pendingDerived = true
        scope.expectTable = false
        parens.push('scope')
        scope = newScope(scope)
        scopes.push(scope)
      } else if (scope.expectTable && scope.groups === 0) {
        parens.push('from')
      } else {
        parens.push('group')
        scope.groups++
      }
      i++
      continue
    }
    if (isOp(t, ')')) {
      const kind = parens.pop()
      i++
      if (kind === 'scope' && scope.parent !== null) {
        scope = scope.parent
        if (scope.pendingDerived) {
          scope.pendingDerived = false
          i = readAlias(i, scope, null, '', null)
        }
      } else if (kind === 'group') {
        scope.groups = Math.max(0, scope.groups - 1)
      }
      continue
    }
    const k = kw(t)
    if (k !== null && scope.groups === 0) {
      if (k === 'FROM' || k === 'UPDATE' || k.endsWith('JOIN')) {
        scope.expectTable = true
        scope.inFrom = true
        i++
        continue
      }
      if (k === 'ON') {
        scope.expectTable = false
        i++
        continue
      }
      if (k === 'USING' && scope.inFrom && isOp(toks[i + 1], '(')) {
        const cols: string[] = []
        let j = i + 2
        while (j < toks.length && !isOp(toks[j], ')')) {
          const c = ident(toks[j])
          if (c !== null) cols.push(c)
          j++
        }
        const inst = scope.insts.at(-1)
        if (inst !== undefined && cols.length > 0) scope.usings.push({ inst, cols })
        i = j + 1
        continue
      }
      if (FROM_END.has(k)) {
        scope.expectTable = false
        scope.inFrom = false
      } else if (k.startsWith('UNION') || k === 'EXCEPT' || k === 'INTERSECT') {
        // the next SELECT has its own tables
        const sibling = newScope(scope.parent)
        scopes.push(sibling)
        scope = sibling
        i++
        continue
      }
    }
    if (scope.expectTable && scope.groups === 0) {
      const name = chain(toks, i)
      if (name !== null && name.parts.length <= 2 && !isOp(toks[name.next], '(')) {
        const written = name.parts.at(-1) as string
        const qualifier = name.parts.length === 2 ? (name.parts[0] as string) : null
        const inDb =
          qualifier === null ? ctx.defaultDb !== null && same(ctx.defaultDb, ctx.db) : same(qualifier, ctx.db)
        const table = inDb ? findTable(ctx, written) : null
        scope.expectTable = false
        i = readAlias(name.next, scope, table, written, qualifier)
        continue
      }
      scope.expectTable = false
    }
    if (isOp(t, ',') && scope.inFrom && scope.groups === 0) {
      scope.expectTable = true
      i++
      continue
    }
    // `a.x = b.y` after ON, WHERE, AND or an opening parenthesis
    const prev = toks[i - 1]
    const pk = kw(prev)
    if (i > 0 && (pk === 'ON' || pk === 'WHERE' || pk === 'AND' || isOp(prev, '('))) {
      const l = chain(toks, i)
      if (l !== null && isOp(toks[l.next], '=')) {
        const r = chain(toks, l.next + 1)
        const after = r === null ? undefined : toks[r.next]
        if (
          r !== null &&
          (after === undefined || isOp(after, ')') || isOp(after, ',') || after.type === TokenType.Keyword)
        ) {
          scope.eqs.push([{ parts: l.parts }, { parts: r.parts }])
          i = r.next
          continue
        }
      }
    }
    i++
  }

  const resolve = (s: Scope, ref: Ref): { inst: Inst; column: string } | null => {
    const column = ref.parts.at(-1) as string
    if (ref.parts.length === 1) {
      const hits = s.insts.filter((x) => x.table !== null && findColumn(ctx, x.table, column) !== null)
      return hits.length === 1 ? { inst: hits[0] as Inst, column } : null
    }
    const name = ref.parts.at(-2) as string
    const qualifier = ref.parts.length === 3 ? (ref.parts[0] as string) : null
    for (let at: Scope | null = s; at !== null; at = at.parent) {
      const hit = at.insts.find(
        (x) =>
          same(x.alias, name) &&
          (qualifier === null ||
            (x.qualifier !== null ? same(x.qualifier, qualifier) : same(qualifier, ctx.db))),
      )
      if (hit !== undefined) return { inst: hit, column }
    }
    return null
  }

  const groups = new Map<string, JoinGroup>()
  const ids = new Map<Inst, number>()
  const idOf = (x: Inst) => {
    let n = ids.get(x)
    if (n === undefined) {
      n = ids.size
      ids.set(x, n)
    }
    return n
  }
  const add = (a: Inst, ac: string, b: Inst, bc: string) => {
    if (a === b || a.table === null || b.table === null) return
    const x = findColumn(ctx, a.table, ac)
    const y = findColumn(ctx, b.table, bc)
    if (x === null || y === null) return
    const [l, lc, r, rc] = idOf(a) <= idOf(b) ? [a, x, b, y] : [b, y, a, x]
    const key = `${idOf(l)}\u0000${idOf(r)}`
    let g = groups.get(key)
    if (g === undefined) {
      g = { left: l.table as string, right: r.table as string, pairs: [] }
      groups.set(key, g)
    }
    if (!g.pairs.some(([p, q]) => p === lc && q === rc)) g.pairs.push([lc, rc])
  }
  for (const s of scopes) {
    for (const x of s.insts) idOf(x)
    for (const [l, r] of s.eqs) {
      const a = resolve(s, l)
      const b = resolve(s, r)
      if (a !== null && b !== null) add(a.inst, a.column, b.inst, b.column)
    }
    for (const u of s.usings) {
      if (u.inst.table === null) continue
      const at = s.insts.indexOf(u.inst)
      const partners = s.insts
        .slice(0, at)
        .filter(
          (x) => x.table !== null && u.cols.every((c) => findColumn(ctx, x.table as string, c) !== null),
        )
      if (partners.length !== 1) continue
      for (const c of u.cols) add(partners[0] as Inst, c, u.inst, c)
    }
  }
  return [...groups.values()]
}
