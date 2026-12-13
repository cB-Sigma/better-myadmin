/**
 * Which relations a statement changes, read from its words: for a record of the changes made to a
 * table (tracking). Names come back as written, unquoted and case-folded the way the server folds
 * them; resolving an unqualified name to its schema is the caller's, on a connection.
 *
 * It reads tokens, not a parse tree, and answers only for what it is sure of: a statement in a
 * form it does not know changes nothing as far as it can tell (a function that writes, a rule, a
 * trigger's own statements, `SELECT … INTO`, dynamic SQL in a `DO` block).
 */
import { type Word, analyseStatement } from './classify.ts'
import type { LexOptions } from './lexer.ts'

export interface RelationChange {
  /** 'structure': the relation's definition. 'data': its rows. */
  effect: 'structure' | 'data'
  /** The command in upper case: 'INSERT', 'ALTER TABLE', 'CREATE INDEX'. */
  operation: string
  /** The name's parts as the server reads them: `[relation]`, `[schema, relation]` or with a database. */
  name: string[]
  /** The statement makes the relation: it does not exist before it runs. */
  creates: boolean
  /** `name` is an index of the relation that changes, not the relation. */
  viaIndex: boolean
}

/** kinds of relation a record of changes is kept for, after CREATE / ALTER / DROP */
const RELATION_KINDS: Record<string, string> = {
  table: 'TABLE',
  view: 'VIEW',
}

const unquote = (w: Word): string | null => {
  if (w.token.kind === 'quotedIdentifier') {
    // U&"…" names are written in escapes this does not decode
    if (!w.token.text.startsWith('"') || w.token.unterminated === true) return null
    return w.token.text.slice(1, -1).replaceAll('""', '"')
  }
  if (w.token.kind === 'identifier' || w.token.kind === 'keyword') return w.token.text.toLowerCase()
  return null
}

/** A possibly qualified name at `i`: its parts and the index after it. */
function nameAt(words: readonly Word[], i: number): { parts: string[]; next: number } | null {
  const parts: string[] = []
  let at = i
  for (;;) {
    const w = words[at]
    if (w === undefined) return null
    const part = unquote(w)
    if (part === null) return null
    parts.push(part)
    at++
    if (words[at]?.text === '.' && words[at]?.token.kind === 'punctuation') {
      at++
      continue
    }
    break
  }
  return parts.length > 3 ? null : { parts, next: at }
}

/** The comma-separated names at `i` (each maybe after ONLY, maybe followed by `*`). */
function namesAt(words: readonly Word[], i: number): string[][] {
  const out: string[][] = []
  let at = i
  for (;;) {
    if (words[at]?.text === 'only') at++
    const n = nameAt(words, at)
    if (n === null) return []
    out.push(n.parts)
    at = n.next
    if (words[at]?.text === '*') at++
    if (words[at]?.text === ',' && words[at]?.token.kind === 'punctuation') {
      at++
      continue
    }
    return out
  }
}

/** Skips `IF EXISTS` / `IF NOT EXISTS` at `i`. */
function afterIf(words: readonly Word[], i: number): number {
  if (words[i]?.text !== 'if') return i
  let at = i + 1
  if (words[at]?.text === 'not') at++
  return words[at]?.text === 'exists' ? at + 1 : i
}

/** The relation kind after CREATE / ALTER / DROP at `i` (`TABLE`, `MATERIALIZED VIEW`, …) and the index after it. */
function relationKind(words: readonly Word[], i: number): { kind: string; next: number } | null {
  let at = i
  let prefix = ''
  if (words[at]?.text === 'materialized' || words[at]?.text === 'foreign') {
    prefix = `${words[at]?.text.toUpperCase()} `
    at++
  }
  const kind = RELATION_KINDS[words[at]?.text ?? '']
  if (kind === undefined) return null
  // CREATE FOREIGN TABLE and CREATE MATERIALIZED VIEW, not the other way round
  if (prefix === 'MATERIALIZED ' && kind !== 'VIEW') return null
  if (prefix === 'FOREIGN ' && kind !== 'TABLE') return null
  return { kind: `${prefix}${kind}`, next: at + 1 }
}

const CREATE_SKIPS = new Set([
  'or',
  'replace',
  'temp',
  'temporary',
  'unlogged',
  'global',
  'local',
  'recursive',
])

/** The relations a statement (one, as `split` returns them) changes; empty when it changes none it can name. */
export function changedRelations(statement: string, options: LexOptions = {}): RelationChange[] {
  const { words, main, info } = analyseStatement(statement, options)
  const head = words[main]
  if (head === undefined || !head.isWord) return []
  const one = (
    effect: RelationChange['effect'],
    operation: string,
    name: string[] | undefined,
    more: Partial<RelationChange> = {},
  ): RelationChange[] =>
    name === undefined ? [] : [{ effect, operation, name, creates: false, viaIndex: false, ...more }]
  const many = (effect: RelationChange['effect'], operation: string, names: string[][]): RelationChange[] =>
    names.flatMap((name) => one(effect, operation, name))
  let i = main + 1
  switch (head.text) {
    case 'insert':
      if (words[i]?.text !== 'into') return []
      return one('data', 'INSERT', nameAt(words, i + 1)?.parts)
    case 'update':
      if (words[i]?.text === 'only') i++
      return one('data', 'UPDATE', nameAt(words, i)?.parts)
    case 'delete':
      if (words[i]?.text !== 'from') return []
      i++
      if (words[i]?.text === 'only') i++
      return one('data', 'DELETE', nameAt(words, i)?.parts)
    case 'merge':
      if (words[i]?.text !== 'into') return []
      i++
      if (words[i]?.text === 'only') i++
      return one('data', 'MERGE', nameAt(words, i)?.parts)
    case 'truncate':
      if (words[i]?.text === 'table') i++
      return many('data', 'TRUNCATE', namesAt(words, i))
    case 'copy': {
      // COPY name [(columns)] FROM …: the other direction, and a query in parentheses, write nothing
      const n = nameAt(words, i)
      if (n === null) return []
      const from = words.findIndex((w, at) => at >= n.next && w.depth === head.depth && w.isWord)
      return words[from]?.text === 'from' ? one('data', 'COPY', n.parts) : []
    }
    case 'create': {
      while (CREATE_SKIPS.has(words[i]?.text ?? '')) i++
      if (words[i]?.text === 'unique') i++
      if (words[i]?.text === 'index') {
        i++
        if (words[i]?.text === 'concurrently') i++
        i = afterIf(words, i)
        // the index's own name is optional
        if (words[i]?.text !== 'on') i = nameAt(words, i)?.next ?? words.length
        if (words[i]?.text !== 'on') return []
        i++
        if (words[i]?.text === 'only') i++
        return one('structure', 'CREATE INDEX', nameAt(words, i)?.parts)
      }
      if (words[i]?.text === 'constraint') i++
      if (words[i]?.text === 'trigger') return triggerOn(words, i + 1, 'CREATE TRIGGER')
      const kind = relationKind(words, i)
      if (kind === null) return []
      return one('structure', `CREATE ${kind.kind}`, nameAt(words, afterIf(words, kind.next))?.parts, {
        creates: true,
      })
    }
    case 'alter': {
      if (words[i]?.text === 'index') {
        const n = nameAt(words, afterIf(words, i + 1))
        return one('structure', 'ALTER INDEX', n?.parts, { viaIndex: true })
      }
      const kind = relationKind(words, i)
      if (kind === null) return []
      i = afterIf(words, kind.next)
      if (words[i]?.text === 'only') i++
      const n = nameAt(words, i)
      if (n === null) return []
      let at = n.next
      if (words[at]?.text === '*') at++
      const renames = words[at]?.text === 'rename' && words[at + 1]?.text === 'to'
      return one('structure', renames ? `RENAME ${kind.kind}` : `ALTER ${kind.kind}`, n.parts)
    }
    case 'drop': {
      if (words[i]?.text === 'index') {
        i++
        if (words[i]?.text === 'concurrently') i++
        return namesAt(words, afterIf(words, i)).flatMap((name) =>
          one('structure', 'DROP INDEX', name, { viaIndex: true }),
        )
      }
      if (words[i]?.text === 'trigger') {
        // DROP TRIGGER [IF EXISTS] name ON table
        const n = nameAt(words, afterIf(words, i + 1))
        if (n === null || words[n.next]?.text !== 'on') return []
        return one('structure', 'DROP TRIGGER', nameAt(words, n.next + 1)?.parts)
      }
      const kind = relationKind(words, i)
      if (kind === null) return []
      return many('structure', `DROP ${kind.kind}`, namesAt(words, afterIf(words, kind.next)))
    }
    case 'comment': {
      if (words[i]?.text !== 'on') return []
      i++
      if (words[i]?.text === 'column') {
        // relation.column, schema.relation.column
        const n = nameAt(words, i + 1)
        if (n === null || n.parts.length < 2) return []
        return one('structure', 'COMMENT', n.parts.slice(0, -1))
      }
      const kind = relationKind(words, i)
      return kind === null ? [] : one('structure', 'COMMENT', nameAt(words, kind.next)?.parts)
    }
    default:
      void info
      return []
  }
}

/** `… name … ON table` of a CREATE TRIGGER, whose words in between are the events. */
function triggerOn(words: readonly Word[], i: number, operation: string): RelationChange[] {
  const n = nameAt(words, i)
  if (n === null) return []
  const depth = words[i]?.depth
  for (let at = n.next; at < words.length; at++) {
    const w = words[at]
    if (w === undefined || w.depth !== depth) continue
    // the body starts at EXECUTE; `ON` before it names the table (UPDATE OF columns has no ON)
    if (w.text === 'execute') return []
    if (w.text === 'on') {
      const name = nameAt(words, at + 1)?.parts
      return name === undefined
        ? []
        : [{ effect: 'structure', operation, name, creates: false, viaIndex: false }]
    }
  }
  return []
}
