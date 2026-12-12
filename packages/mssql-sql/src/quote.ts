/**
 * Names and constants as T-SQL text. A bracketed name holds any character (`]` doubled) and is read
 * the same under either QUOTED_IDENTIFIER setting, so it is the only form written here.
 */

/** The longest name the server stores (`sysname`), in UTF-16 code units. */
export const MAX_NAME_LENGTH = 128

/** `[name]`, with closing brackets doubled. */
export function quoteName(name: string): string {
  if (name === '') throw new RangeError('an identifier cannot be empty')
  if (name.includes('\0')) throw new RangeError('an identifier cannot contain a NUL character')
  if (name.length > MAX_NAME_LENGTH)
    throw new RangeError('an identifier cannot be longer than 128 characters')
  return `[${name.replace(/]/g, ']]')}]`
}

/** `[db].[schema].[name]`: every part bracketed. */
export function quoteQualifiedName(...parts: string[]): string {
  if (parts.length === 0) throw new RangeError('a qualified name needs at least one part')
  return parts.map(quoteName).join('.')
}

/**
 * A Unicode string constant for the value (`N'…'`, single quotes doubled): read the same in every
 * database collation, where a constant without the prefix goes through the database's code page.
 * Null is not handled here: write NULL.
 */
export function quoteConstant(value: string): string {
  if (value.includes('\0')) throw new RangeError('a string constant cannot contain a NUL character')
  return `N'${value.replace(/'/g, "''")}'`
}

export const quoteConstantOrNull = (value: string | null): string =>
  value === null ? 'NULL' : quoteConstant(value)

/** Bytes as a binary constant: `0x…`. */
export function quoteBinary(bytes: Uint8Array): string {
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  return `0x${hex}`
}

/** Text as the literal part of a LIKE pattern: `%`, `_` and `[` each in a bracket of their own. */
export const escapeLike = (text: string): string => text.replace(/[[%_]/g, (c) => `[${c}]`)

/** The name a bracketed, quoted or bare identifier token stands for. */
export function unquoteName(token: string): string {
  if (token.startsWith('[') && token.endsWith(']') && token.length >= 2)
    return token.slice(1, -1).replace(/]]/g, ']')
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2)
    return token.slice(1, -1).replace(/""/g, '"')
  return token
}
