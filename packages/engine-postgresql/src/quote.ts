/**
 * Identifier and literal quoting for the statements this package generates.
 *
 * Private and deliberately conservative: every identifier is quoted, so no keyword list is needed.
 * To be replaced by the quoting helpers of packages/pg-sql (quote-only-when-needed for previews).
 */

/** `"name"`, with embedded double quotes doubled. Always quoted. */
export function quoteIdent(name: string): string {
  if (name.includes('\0')) throw new TypeError('An identifier cannot contain a NUL character')
  return `"${name.replace(/"/g, '""')}"`
}

/** `"schema"."name"` */
export function quoteQualified(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`
}

/**
 * A string constant. With `standard_conforming_strings` on (the default since 9.1, forced on in 19)
 * a backslash is an ordinary character; the E'' form is used when there is one, so the constant
 * means the same with the setting off.
 */
export function quoteLiteral(text: string): string {
  if (text.includes('\0')) throw new TypeError('A string constant cannot contain a NUL character')
  const body = text.replace(/'/g, "''")
  return text.includes('\\') ? `E'${body.replace(/\\/g, '\\\\')}'` : `'${body}'`
}

/** A LIKE pattern that matches `text` literally (escape character backslash). */
export function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}
