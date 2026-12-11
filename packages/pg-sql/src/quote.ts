/**
 * Identifier and literal quoting with PostgreSQL's own rules (quote_ident, quote_literal in
 * src/backend/utils/adt/ruleutils.c and quote.c), for building statements on the client or server.
 */
import { keywordCategory } from './keyword.ts'

function checkNoNul(value: string, what: string): void {
  if (value.includes('\0')) throw new RangeError(`${what} cannot contain a NUL character`)
}

/** `"name"`, with embedded double quotes doubled. */
export function quoteIdentAlways(name: string): string {
  checkNoNul(name, 'an identifier')
  if (name === '') throw new RangeError('an identifier cannot be empty')
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * The name as it can be written in SQL: bare when it is lower case letters, digits and underscores,
 * does not start with a digit and is not a keyword that would be misread; quoted otherwise.
 */
export function quoteIdent(name: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(name)) {
    const category = keywordCategory(name)
    if (category === undefined || category === 'unreserved') return name
  }
  return quoteIdentAlways(name)
}

/** `schema.table` or `schema.table.column`: each part quoted when it needs to be. */
export function quoteQualified(...parts: string[]): string {
  if (parts.length === 0) throw new RangeError('a qualified name needs at least one part')
  return parts.map(quoteIdent).join('.')
}

/** The same with every part quoted. */
export function quoteQualifiedAlways(...parts: string[]): string {
  if (parts.length === 0) throw new RangeError('a qualified name needs at least one part')
  return parts.map(quoteIdentAlways).join('.')
}

export interface LiteralOptions {
  /**
   * The session's `standard_conforming_strings`. On (the default), the value is written as '…' with
   * single quotes doubled. Off, a value that contains a backslash is written as E'…' with the
   * backslashes doubled, which every setting reads the same way.
   */
  standardConformingStrings?: boolean
}

/** A string constant for the value. Null is not handled here: write NULL. */
export function quoteLiteral(value: string, options: LiteralOptions = {}): string {
  checkNoNul(value, 'a string constant')
  const doubled = value.replace(/'/g, "''")
  if (options.standardConformingStrings === false && value.includes('\\')) {
    return `E'${doubled.replace(/\\/g, '\\\\')}'`
  }
  return `'${doubled}'`
}

/** `NULL` for null, otherwise {@link quoteLiteral}. */
export function quoteNullable(value: string | null, options: LiteralOptions = {}): string {
  return value === null ? 'NULL' : quoteLiteral(value, options)
}

/**
 * The body between dollar quotes, with a tag the body cannot close early: `$$…$$` when possible,
 * otherwise `$tag$…$tag$`, `$tag1$…` and so on. For function bodies and DO blocks.
 */
export function dollarQuote(body: string, tag = ''): string {
  checkNoNul(body, 'a dollar-quoted string')
  if (tag !== '' && !/^[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*$/.test(tag)) {
    throw new RangeError(`"${tag}" cannot be a dollar-quote tag`)
  }
  const fits = (delimiter: string) => (body + delimiter).indexOf(delimiter) === body.length
  let delimiter = `$${tag}$`
  // the fallback tag when the body has $$ in it
  const base = tag === '' ? 'body' : tag
  for (let n = 0; !fits(delimiter); n++) delimiter = `$${base}${n === 0 && tag === '' ? '' : n}$`
  return `${delimiter}${body}${delimiter}`
}
