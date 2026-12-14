/**
 * The tables and views a batch changes, as far as its words tell: the statements that write to a
 * table (INSERT, UPDATE, DELETE, MERGE, TRUNCATE) and those that define one or what hangs on it
 * (CREATE, ALTER and DROP of a table, a view, an index or a trigger). Names are as written; whoever
 * asks resolves them. What a procedure does when the batch calls it is not seen, and neither is
 * what dynamic SQL does.
 */
import { classifyBatch } from './classify.ts'
import { type Token, isTrivia, lexTsql } from './lexer.ts'
import { moduleHeader, readName } from './module.ts'

export interface BatchChange {
  /** The name as written, part by part: `['dbo', 't']`, `['t']`, `['db', 'dbo', 't']`. */
  name: string[]
  effect: 'structure' | 'data'
  /** 'INSERT', 'ALTER TABLE', 'CREATE INDEX', … */
  operation: string
  /** The statement makes the object: it is named by where the session would make it. */
  creates: boolean
  /** The name is of a trigger; the change is of the table it is on. */
  viaTrigger?: true
}

/** Words after which INSERT, UPDATE and DELETE are no statement of their own. */
const NOT_A_START = new Set(['on', 'then', 'for', 'after', 'of', 'instead', 'not'])
const CLAUSE_END = new Set([
  'select',
  'insert',
  'update',
  'delete',
  'merge',
  'truncate',
  'create',
  'alter',
  'drop',
  'exec',
  'execute',
  'declare',
  'if',
  'while',
  'begin',
  'end',
  'print',
  'return',
  'go',
  'commit',
  'rollback',
  'use',
])

/** A name that is a table of the catalogue: no variable, no temporary table. */
const real = (parts: readonly string[]): boolean => {
  const last = parts[parts.length - 1] ?? ''
  return last !== '' && !last.startsWith('@') && !last.startsWith('#') && parts.length <= 3
}

export function changedObjects(batch: string): BatchChange[] {
  const info = classifyBatch(batch)
  if (info.module) {
    // the batch is the definition of one object; its body runs later, if ever
    const h = moduleHeader(batch)
    if (h === null) return []
    const operation = `${h.verb === 'ALTER' ? 'ALTER' : 'CREATE'} ${h.kind.toUpperCase()}`
    if (h.kind === 'view')
      return [{ name: h.name, effect: 'structure', operation, creates: h.verb !== 'ALTER' }]
    if (h.kind === 'trigger' && h.on !== null && h.on[0] !== 'DATABASE' && h.on[0] !== 'ALL')
      return real(h.on) ? [{ name: h.on, effect: 'structure', operation, creates: false }] : []
    return []
  }
  const tokens = lexTsql(batch).filter((t) => !isTrivia(t))
  const depth: number[] = []
  let d = 0
  for (const t of tokens) {
    if (t.kind === 'punctuation' && t.text === ')') d = Math.max(0, d - 1)
    depth.push(d)
    if (t.kind === 'punctuation' && t.text === '(') d++
  }
  const word = (i: number) => (tokens[i]?.kind === 'word' ? (tokens[i] as Token).text.toLowerCase() : '')
  const out: BatchChange[] = []
  const add = (
    at: number,
    effect: BatchChange['effect'],
    operation: string,
    creates = false,
    extra: Partial<BatchChange> = {},
  ): number => {
    const name = readName(tokens, at)
    if (name === null) return at
    if (real(name.parts)) out.push({ name: name.parts, effect, operation, creates, ...extra })
    return name.next
  }
  /** Skips `TOP (n) [PERCENT]`. */
  const afterTop = (i: number): number => {
    if (word(i) !== 'top') return i
    let at = i + 1
    if (tokens[at]?.text === '(') {
      const open = depth[at] as number
      at++
      while (at < tokens.length && !(tokens[at]?.text === ')' && depth[at] === open)) at++
      at++
    } else at++
    return word(at) === 'percent' ? at + 1 : at
  }
  /** The table an alias of a FROM clause stands for, looking on from `i` to the end of the statement. */
  const aliased = (alias: string, i: number, level: number): string[] | null => {
    for (let at = i; at < tokens.length; at++) {
      if ((depth[at] as number) < level) break
      if (depth[at] !== level) continue
      const w = word(at)
      if (at > i && CLAUSE_END.has(w) && w !== 'select') break
      if (w !== 'from' && w !== 'join') continue
      const name = readName(tokens, at + 1)
      if (name === null) continue
      const next = word(name.next) === 'as' ? name.next + 1 : name.next
      const a = tokens[next]
      if (a !== undefined && (a.kind === 'word' || a.kind === 'bracketed' || a.kind === 'quoted')) {
        const written = a.kind === 'word' ? a.text : a.text.slice(1, -1)
        if (written.toLowerCase() === alias.toLowerCase()) return name.parts
      }
    }
    return null
  }
  const dml = (i: number, level: number, operation: string): void => {
    const name = readName(tokens, i)
    if (name === null || !real(name.parts)) return
    const parts =
      name.parts.length === 1
        ? (aliased(name.parts[0] as string, name.next, level) ?? name.parts)
        : name.parts
    if (real(parts)) out.push({ name: parts, effect: 'data', operation, creates: false })
  }

  for (let i = 0; i < tokens.length; i++) {
    const w = word(i)
    if (w === '') continue
    const level = depth[i] as number
    const prev = word(i - 1)
    switch (w) {
      case 'insert': {
        if (NOT_A_START.has(prev)) break
        let at = afterTop(i + 1)
        if (word(at) === 'into') at++
        dml(at, level, 'INSERT')
        break
      }
      case 'update': {
        if (NOT_A_START.has(prev) || word(i + 1) === 'statistics' || tokens[i + 1]?.text === '(') break
        dml(afterTop(i + 1), level, 'UPDATE')
        break
      }
      case 'delete': {
        if (NOT_A_START.has(prev)) break
        let at = afterTop(i + 1)
        if (word(at) === 'from') at++
        dml(at, level, 'DELETE')
        break
      }
      case 'merge': {
        if (prev === 'join' || prev === 'hash' || prev === 'loop' || tokens[i + 1]?.text === ',') break
        let at = afterTop(i + 1)
        if (word(at) === 'into') at++
        dml(at, level, 'MERGE')
        break
      }
      case 'truncate':
        if (word(i + 1) === 'table') add(i + 2, 'data', 'TRUNCATE')
        break
      case 'create':
      case 'alter':
      case 'drop': {
        if (level !== 0 && w !== 'drop') break
        const verb = w.toUpperCase()
        let at = i + 1
        if (w === 'create')
          while (['unique', 'clustered', 'nonclustered', 'columnstore'].includes(word(at))) at++
        const object = word(at)
        if (object === 'table' || object === 'view') {
          at++
          if (w === 'drop' && word(at) === 'if' && word(at + 1) === 'exists') at += 2
          const operation = `${verb} ${object.toUpperCase()}`
          at = add(at, 'structure', operation, w === 'create')
          // DROP TABLE a, b
          while (w === 'drop' && tokens[at]?.text === ',') at = add(at + 1, 'structure', operation)
        } else if (object === 'index') {
          at++
          if (w === 'drop' && word(at) === 'if' && word(at + 1) === 'exists') at += 2
          // the index, or ALL; then the table it is on
          const index = readName(tokens, at)
          if (index !== null && word(index.next) === 'on') add(index.next + 1, 'structure', `${verb} INDEX`)
        } else if (object === 'trigger' && w === 'drop') {
          at++
          if (word(at) === 'if' && word(at + 1) === 'exists') at += 2
          add(at, 'structure', 'DROP TRIGGER', false, { viaTrigger: true })
        }
        break
      }
      default:
    }
  }
  return out
}
