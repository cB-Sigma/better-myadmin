/**
 * Names and constants as SQLite text. A name in double quotes holds any character (`"` doubled);
 * it is the standard form and the only one written here.
 */

/** `"name"`, with double quotes doubled. An empty name or one with a NUL character is none. */
export function quoteSqliteName(name: string): string {
  if (name === '') throw new RangeError('an identifier cannot be empty')
  if (name.includes('\0')) throw new RangeError('an identifier cannot contain a NUL character')
  return `"${name.replace(/"/g, '""')}"`
}

/** `"schema"."name"`: every part quoted. */
export function quoteSqliteQualifiedName(...parts: string[]): string {
  if (parts.length === 0) throw new RangeError('a qualified name needs at least one part')
  return parts.map(quoteSqliteName).join('.')
}

/**
 * A string constant for the value (`'…'`, single quotes doubled). SQL text cannot hold a NUL
 * character, so a value with one is written as pieces joined with `char(0)`.
 */
export function quoteSqliteString(value: string): string {
  const piece = (s: string) => `'${s.replace(/'/g, "''")}'`
  if (!value.includes('\0')) return piece(value)
  return `(${value.split('\0').map(piece).join(' || char(0) || ')})`
}

export const quoteSqliteStringOrNull = (value: string | null): string =>
  value === null ? 'NULL' : quoteSqliteString(value)

/** Bytes as a blob constant: `x'…'`. */
export function quoteBlob(bytes: Uint8Array): string {
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  return `x'${hex}'`
}

/** The escape character the patterns written here use: `LIKE … ESCAPE '\'`. */
export const LIKE_ESCAPE = '\\'

/** Text as the literal part of a LIKE pattern that is used with `ESCAPE '\'`. */
export const escapeSqliteLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`)

/** The name a quoted, bracketed, backticked or bare identifier token stands for. */
export function unquoteSqliteName(token: string): string {
  const first = token[0]
  const last = token[token.length - 1]
  if (token.length >= 2) {
    if (first === '"' && last === '"') return token.slice(1, -1).replace(/""/g, '"')
    if (first === '`' && last === '`') return token.slice(1, -1).replace(/``/g, '`')
    if (first === '[' && last === ']') return token.slice(1, -1)
    if (first === "'" && last === "'") return token.slice(1, -1).replace(/''/g, "'")
  }
  return token
}
