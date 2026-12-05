import { type GColumn, type GSchema, type GTable, isUnsigned } from '../model.ts'
import { type JoinGroup, extractJoins } from './extract.ts'
import { type NameRule, commonPrefix, nameMatch } from './names.ts'

/**
 * Suggested relations (BetterMyAdmin-only, X66): relations that are not declared as foreign keys,
 * found by fixed rules from three kinds of evidence: the joins of recorded statements, the names
 * and types of the columns, and a bounded check of the values. The same input always gives the
 * same suggestions; every suggestion carries the numbers it rests on.
 *
 * Pure: the server reads the statements and runs the value checks
 * (apps/server/src/database/relation-suggestions.ts).
 */

/** A recorded statement: a digest of performance_schema, or a statement of the SQL history or a bookmark. */
export interface QuerySample {
  text: string
  /** the default database it ran in, or null */
  schema: string | null
  /** how many times it ran */
  count: number
}

export interface JoinEvidence {
  /** distinct statements that join on exactly these columns */
  shapes: number
  /** how many times those statements ran */
  executions: number
}

/** `signedness`: INT against INT UNSIGNED; `length`: character columns of different lengths; `width`: integers of different widths */
export type TypeNote = 'signedness' | 'length' | 'width'

export interface Candidate {
  /** stable: the child and parent columns */
  id: string
  table: string
  columns: string[]
  refTable: string
  refColumns: string[]
  join: JoinEvidence | null
  name: NameRule | null
  typeNotes: TypeNote[]
  /** the column types are the same text on both sides (what a FOREIGN KEY needs) */
  exactTypes: boolean
  /** the referenced columns are the parent's PRIMARY KEY */
  refPrimary: boolean
}

/** The result of the value check of a candidate; null: not checked (time limit, error). */
export interface DataCheck {
  /** distinct non-NULL child values looked at */
  sampled: number
  /** how many of them exist in the parent */
  matched: number
  /** the sample limit was reached: the column holds more values */
  limited: boolean
}

export type Confidence = 'high' | 'medium' | 'low'

export interface Suggestion extends Candidate {
  data: DataCheck | null
  confidence: Confidence
  /** another parent is as plausible for these columns: none is selected */
  ambiguous: boolean
  /** ticked by default (high or medium, and not ambiguous) */
  selected: boolean
}

export const candidateId = (table: string, columns: string[], refTable: string, refColumns: string[]) =>
  JSON.stringify([table, columns, refTable, refColumns])

// ------------------------------------------------------------------ types

const INT_WIDTH: Record<string, number> = {
  tinyint: 1,
  smallint: 2,
  mediumint: 3,
  int: 4,
  integer: 4,
  bigint: 8,
}
const CHAR = new Set(['char', 'varchar'])
const BIN = new Set(['binary', 'varbinary'])

/**
 * Whether values of `child` can reference `parent`: integers with integers, character with
 * character, binary with binary of the same length, UUID with UUID or CHAR(36), DECIMAL with the
 * same DECIMAL, dates with the same type. Floats, text, blobs, JSON, ENUM, SET, BIT and geometry
 * are never keys here. Returns the differences worth telling, or null when they cannot.
 */
export function compatibleTypes(child: GColumn, parent: GColumn): TypeNote[] | null {
  const a = child.dataType.toLowerCase()
  const b = parent.dataType.toLowerCase()
  const notes: TypeNote[] = []
  if (a in INT_WIDTH && b in INT_WIDTH) {
    if (isUnsigned(child) !== isUnsigned(parent)) notes.push('signedness')
    if (INT_WIDTH[a] !== INT_WIDTH[b]) notes.push('width')
    return notes
  }
  if (CHAR.has(a) && CHAR.has(b)) {
    if (child.maxLength !== parent.maxLength) notes.push('length')
    return notes
  }
  if (BIN.has(a) && BIN.has(b)) return child.maxLength === parent.maxLength ? notes : null
  if (a === 'uuid' || b === 'uuid') {
    const other = a === 'uuid' ? parent : child
    const o = other.dataType.toLowerCase()
    return o === 'uuid' || (CHAR.has(o) && other.maxLength === 36) ? notes : null
  }
  if (a === 'decimal' && b === 'decimal')
    return child.type.toLowerCase() === parent.type.toLowerCase() ? notes : null
  if ((a === 'date' || a === 'datetime' || a === 'timestamp' || a === 'year') && a === b) return notes
  return null
}

// ------------------------------------------------------------------ candidates

const col = (t: GTable, name: string) => t.columns.find((c) => c.name === name)
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000')
/** the keys of a table that can be referenced: the primary key first, then the unique keys */
const keysOf = (t: GTable): Array<{ columns: string[]; primary: boolean }> => [
  ...(t.primaryKey.length > 0 ? [{ columns: t.primaryKey, primary: true }] : []),
  ...t.uniqueKeys.map((k) => ({ columns: k, primary: false })),
]

/** The join evidence of the statements, by candidate id. */
export function joinCandidates(
  schema: GSchema,
  samples: readonly QuerySample[],
): Map<
  string,
  { table: string; columns: string[]; refTable: string; refColumns: string[]; join: JoinEvidence }
> {
  const tables = new Map(schema.tables.map((t) => [t.name, t.columns.map((c) => c.name)]))
  const byName = new Map(schema.tables.map((t) => [t.name, t]))
  const out = new Map<
    string,
    { table: string; columns: string[]; refTable: string; refColumns: string[]; join: JoinEvidence }
  >()
  const seen = new Set<string>()
  for (const s of samples) {
    // the same text recorded twice (two schemas, digest and history) is one shape
    const first = !seen.has(s.text)
    seen.add(s.text)
    let groups: JoinGroup[]
    try {
      groups = extractJoins(s.text, { db: schema.db, defaultDb: s.schema, tables })
    } catch {
      continue
    }
    const inThis = new Set<string>()
    for (const g of groups) {
      for (const [childName, parentName, pairs] of [
        [g.left, g.right, g.pairs],
        [g.right, g.left, g.pairs.map(([l, r]) => [r, l] as [string, string])],
      ] as Array<[string, string, Array<[string, string]>]>) {
        const parent = byName.get(parentName)
        if (parent === undefined) continue
        for (const key of keysOf(parent)) {
          // every column of the key is joined on, each to one child column
          const childCols: string[] = []
          for (const k of key.columns) {
            const hits = pairs.filter(([, p]) => p === k)
            if (hits.length !== 1) break
            childCols.push((hits[0] as [string, string])[0])
          }
          if (childCols.length !== key.columns.length) continue
          if (new Set(childCols).size !== childCols.length) continue
          if (childName === parentName && sameSet(childCols, key.columns)) continue
          const id = candidateId(childName, childCols, parentName, key.columns)
          if (inThis.has(id)) continue
          inThis.add(id)
          let c = out.get(id)
          if (c === undefined) {
            c = {
              table: childName,
              columns: childCols,
              refTable: parentName,
              refColumns: key.columns,
              join: { shapes: 0, executions: 0 },
            }
            out.set(id, c)
          }
          if (first) c.join.shapes++
          c.join.executions += Math.max(1, s.count)
        }
      }
    }
  }
  return out
}

/**
 * The candidates of a database: what the statements join on and what the names say, without the
 * columns that already have a relation, the pairs whose types cannot reference each other, and
 * the references of a key to itself.
 */
export function findCandidates(schema: GSchema, samples: readonly QuerySample[]): Candidate[] {
  const byName = new Map(schema.tables.map((t) => [t.name, t]))
  const taken = new Set(
    schema.relations.map((r) => `${r.table}\u0000${[...r.columns].sort().join('\u0000')}`),
  )
  const free = (table: string, columns: string[]) =>
    !taken.has(`${table}\u0000${[...columns].sort().join('\u0000')}`)
  const out = new Map<string, Candidate>()

  const put = (
    table: string,
    columns: string[],
    refTable: string,
    refColumns: string[],
    join: JoinEvidence | null,
    name: NameRule | null,
  ) => {
    const child = byName.get(table)
    const parent = byName.get(refTable)
    if (child === undefined || parent === undefined || child.view || parent.view) return
    if (!free(table, columns)) return
    const notes = new Set<TypeNote>()
    let exact = true
    for (let i = 0; i < columns.length; i++) {
      const a = col(child, columns[i] as string)
      const b = col(parent, refColumns[i] as string)
      if (a === undefined || b === undefined) return
      const n = compatibleTypes(a, b)
      if (n === null) return
      for (const x of n) notes.add(x)
      if (a.type.toLowerCase() !== b.type.toLowerCase()) exact = false
    }
    const id = candidateId(table, columns, refTable, refColumns)
    const have = out.get(id)
    if (have !== undefined) {
      have.join ??= join
      have.name ??= name
      return
    }
    out.set(id, {
      id,
      table,
      columns,
      refTable,
      refColumns,
      join,
      name,
      typeNotes: [...notes].sort(),
      exactTypes: exact,
      refPrimary: sameSet(refColumns, parent.primaryKey),
    })
  }

  for (const c of joinCandidates(schema, samples).values())
    put(c.table, c.columns, c.refTable, c.refColumns, c.join, null)

  const prefix = commonPrefix(schema.tables.filter((t) => !t.view).map((t) => t.name))
  for (const child of schema.tables) {
    if (child.view) continue
    for (const c of child.columns) {
      // the table's own single-column key names its rows, it does not point anywhere
      if (child.primaryKey.length === 1 && child.primaryKey[0] === c.name) continue
      for (const parent of schema.tables) {
        if (parent.view) continue
        for (const key of keysOf(parent)) {
          if (key.columns.length !== 1) continue
          const k = key.columns[0] as string
          const self = parent.name === child.name
          if (self && k === c.name) continue
          const rule = nameMatch(c.name, parent.name, k, { prefix, self, keyIsPrimary: key.primary })
          if (rule !== null) put(child.name, [c.name], parent.name, [k], null, rule)
        }
      }
    }
  }
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

// ------------------------------------------------------------------ confidence

/** at least this share of the checked values exists in the parent: the values match */
export const MATCH_FULL = 0.99
/** at least this share: a few orphans */
export const MATCH_SOME = 0.9

type DataLevel = 'full' | 'some' | 'poor' | 'empty' | 'unknown'
export function dataLevel(d: DataCheck | null): DataLevel {
  if (d === null) return 'unknown'
  if (d.sampled === 0) return 'empty'
  const share = d.matched / d.sampled
  return share >= MATCH_FULL ? 'full' : share >= MATCH_SOME ? 'some' : 'poor'
}

/**
 * The confidence of a candidate, or null when it is dropped:
 *
 * | joined in statements | name matches | values            | result |
 * |----------------------|--------------|-------------------|--------|
 * | yes                  | any          | match (>= 99 %)   | high   |
 * | yes                  | any          | a few orphans     | medium |
 * | yes                  | yes          | none / unchecked  | medium |
 * | yes                  | no           | none / unchecked  | low    |
 * | yes                  | any          | most do not match | low    |
 * | no                   | yes          | match (>= 99 %)   | medium |
 * | no                   | yes          | a few orphans, none, unchecked | low |
 * | no                   | yes          | most do not match | dropped |
 */
export function confidenceOf(c: Pick<Candidate, 'join' | 'name'>, d: DataCheck | null): Confidence | null {
  const level = dataLevel(d)
  if (c.join !== null) {
    if (level === 'full') return 'high'
    if (level === 'some') return 'medium'
    if (level === 'poor') return 'low'
    return c.name !== null ? 'medium' : 'low'
  }
  if (c.name === null) return null
  if (level === 'full') return 'medium'
  if (level === 'poor') return null
  return 'low'
}

const RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 }

/**
 * The suggestions from the candidates and their value checks. Two candidates for the same child
 * columns: the more confident one is kept selectable and the others are not selected; equally
 * confident ones are all marked ambiguous. The same holds for the two directions of a pair of
 * unique columns, where the direction that references a PRIMARY KEY wins a tie.
 */
export function scoreSuggestions(
  candidates: readonly Candidate[],
  checks: ReadonlyMap<string, DataCheck | null>,
): Suggestion[] {
  const all: Suggestion[] = []
  for (const c of candidates) {
    const data = checks.get(c.id) ?? null
    const confidence = confidenceOf(c, data)
    if (confidence === null) continue
    all.push({ ...c, data, confidence, ambiguous: false, selected: confidence !== 'low' })
  }
  // the two directions of the same column pair
  const dropped = new Set<string>()
  for (const s of all) {
    const back = all.find(
      (o) => o.id === candidateId(s.refTable, s.refColumns, s.table, s.columns) && !dropped.has(o.id),
    )
    if (back === undefined || dropped.has(s.id) || s.id > back.id) continue
    const score = (x: Suggestion) => RANK[x.confidence] * 2 + (x.refPrimary ? 1 : 0)
    if (score(s) > score(back)) dropped.add(back.id)
    else if (score(back) > score(s)) dropped.add(s.id)
    else {
      s.ambiguous = true
      back.ambiguous = true
    }
  }
  const kept = all.filter((s) => !dropped.has(s.id))
  const groups = new Map<string, Suggestion[]>()
  for (const s of kept) {
    const k = `${s.table}\u0000${[...s.columns].sort().join('\u0000')}`
    groups.set(k, [...(groups.get(k) ?? []), s])
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue
    const best = Math.max(...g.map((s) => RANK[s.confidence]))
    const top = g.filter((s) => RANK[s.confidence] === best)
    for (const s of g) {
      if (top.length > 1 && top.includes(s)) s.ambiguous = true
      else if (!top.includes(s)) s.selected = false
    }
  }
  for (const s of kept) if (s.ambiguous) s.selected = false
  return kept.sort(
    (a, b) =>
      RANK[b.confidence] - RANK[a.confidence] ||
      (a.table < b.table ? -1 : a.table > b.table ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}
