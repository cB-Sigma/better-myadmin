/**
 * The first words of a view, a procedure, a function or a trigger as the server stores it: the text
 * of its `CREATE` statement. Finding the verb and the name lets the same text be sent as `ALTER`,
 * or under another name, without touching the body.
 */
import { type Token, isTrivia, lexTsql } from './lexer.ts'
import { quoteName, unquoteName } from './quote.ts'

export type ModuleKind = 'view' | 'procedure' | 'function' | 'trigger'

export interface ModuleHeader {
  kind: ModuleKind
  /** 'CREATE', 'ALTER' or 'CREATE OR ALTER'. */
  verb: string
  /** Offsets of the verb in the text. */
  verbStart: number
  verbEnd: number
  /** The name as written, part by part, unquoted: `['dbo', 'v']` or `['v']`. */
  name: string[]
  nameStart: number
  nameEnd: number
  /** Of a trigger: what it is on, unquoted parts; `['DATABASE']` or `['ALL', 'SERVER']` for a DDL trigger. */
  on: string[] | null
  onStart: number
  onEnd: number
}

const KINDS: Readonly<Record<string, ModuleKind>> = {
  view: 'view',
  proc: 'procedure',
  procedure: 'procedure',
  function: 'function',
  trigger: 'trigger',
}

const isName = (t: Token | undefined): t is Token =>
  t !== undefined && (t.kind === 'word' || t.kind === 'bracketed' || t.kind === 'quoted')
const dot = (t: Token | undefined): boolean => t !== undefined && t.kind === 'punctuation' && t.text === '.'

/** A dotted name starting at `i`: its parts, and the index after it; null when there is none. */
export function readName(tokens: readonly Token[], i: number): { parts: string[]; next: number } | null {
  const first = tokens[i]
  if (!isName(first)) return null
  const parts = [unquoteName(first.text)]
  let at = i + 1
  while (dot(tokens[at])) {
    // `db..name`: the schema left out
    if (dot(tokens[at + 1])) {
      parts.push('')
      at++
      continue
    }
    const part = tokens[at + 1]
    if (!isName(part)) break
    parts.push(unquoteName(part.text))
    at += 2
  }
  return { parts, next: at }
}

/** The header of a module's text; null when the text does not start as one. */
export function moduleHeader(text: string): ModuleHeader | null {
  const tokens = lexTsql(text).filter((t) => !isTrivia(t))
  const word = (i: number) => (tokens[i]?.kind === 'word' ? (tokens[i] as Token).text.toLowerCase() : '')
  const first = tokens[0]
  if (first === undefined) return null
  let i = 1
  let verb: string
  if (word(0) === 'create') {
    verb = 'CREATE'
    if (word(1) === 'or' && word(2) === 'alter') {
      verb = 'CREATE OR ALTER'
      i = 3
    }
  } else if (word(0) === 'alter') verb = 'ALTER'
  else return null
  const kind = KINDS[word(i)]
  if (kind === undefined) return null
  const name = readName(tokens, i + 1)
  if (name === null) return null
  let on: string[] | null = null
  let onStart = 0
  let onEnd = 0
  if (kind === 'trigger' && word(name.next) === 'on') {
    if (word(name.next + 1) === 'database') on = ['DATABASE']
    else if (word(name.next + 1) === 'all' && word(name.next + 2) === 'server') on = ['ALL', 'SERVER']
    else {
      const target = readName(tokens, name.next + 1)
      if (target !== null) {
        on = target.parts
        onStart = (tokens[name.next + 1] as Token).start
        onEnd = (tokens[target.next - 1] as Token).end
      }
    }
  }
  return {
    kind,
    verb,
    verbStart: first.start,
    verbEnd: (tokens[i - 1] as Token).end,
    name: name.parts,
    nameStart: (tokens[i + 1] as Token).start,
    nameEnd: (tokens[name.next - 1] as Token).end,
    on,
    onStart,
    onEnd,
  }
}

/**
 * The text with another verb, and under another name when one is given (each part quoted). Null
 * when the text is no module.
 */
export function rewriteModule(
  text: string,
  change: {
    verb?: 'CREATE' | 'ALTER' | 'CREATE OR ALTER'
    name?: readonly string[]
    /** Of a trigger on a table or a view: what it is on. */
    on?: readonly string[]
  },
): string | null {
  const h = moduleHeader(text)
  if (h === null) return null
  const name =
    change.name === undefined ? text.slice(h.nameStart, h.nameEnd) : change.name.map(quoteName).join('.')
  const head =
    text.slice(0, h.verbStart) +
    (change.verb ?? text.slice(h.verbStart, h.verbEnd)) +
    text.slice(h.verbEnd, h.nameStart) +
    name
  if (change.on === undefined || h.onEnd === 0) return head + text.slice(h.nameEnd)
  return head + text.slice(h.nameEnd, h.onStart) + change.on.map(quoteName).join('.') + text.slice(h.onEnd)
}

/**
 * The parameters of a module's text that declare a default (`@p int = 0`), by name in lower case:
 * the catalogue does not say which do. `names` are the parameters the catalogue lists.
 */
export function parametersWithDefault(text: string, names: readonly string[]): Set<string> {
  const wanted = new Set(names.map((n) => n.toLowerCase()))
  const tokens = lexTsql(text).filter((t) => !isTrivia(t))
  const out = new Set<string>()
  const seen = new Set<string>()
  for (let i = 0; i < tokens.length && seen.size < wanted.size; i++) {
    const t = tokens[i] as Token
    const name = t.kind === 'word' ? t.text.toLowerCase() : ''
    if (!wanted.has(name) || seen.has(name)) continue
    // the first time a parameter is named is where it is declared
    seen.add(name)
    let depth = 0
    for (let at = i + 1; at < tokens.length; at++) {
      const n = tokens[at] as Token
      if (n.kind === 'punctuation') {
        if (n.text === '(') depth++
        else if (n.text === ')') {
          if (depth === 0) break
          depth--
        } else if (depth === 0 && n.text === ',') break
        else if (depth === 0 && n.text === '=') {
          out.add(name)
          break
        }
      } else if (depth === 0 && n.kind === 'word') {
        const w = n.text.toLowerCase()
        if (w.startsWith('@') || w === 'returns' || w === 'with' || w === 'begin') break
        // `AS` ends a procedure's parameters; after a parameter's own name it is the optional AS of a function
        if (w === 'as' && at !== i + 1) break
      }
    }
  }
  return out
}
