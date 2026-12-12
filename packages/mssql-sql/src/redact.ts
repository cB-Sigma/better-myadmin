import { isTrivia, lexTsql } from './lexer.ts'

/** What stands in the place of a secret. */
export const REDACTED_LITERAL = "'********'"

/** Words whose operand, after an equals sign, is a secret. */
const SECRET_WORDS = new Set(['password', 'old_password', 'secret'])

/**
 * A batch as it may be written to a log: the constant after `PASSWORD =`, `OLD_PASSWORD =` and
 * `SECRET =` (CREATE and ALTER LOGIN, USER, CREDENTIAL, keys and certificates) replaced by
 * `'********'`. The same text is returned when it holds nothing of the kind.
 */
export function redactBatchSecrets(text: string): string {
  if (!/password|secret/i.test(text)) return text
  const cuts: { start: number; end: number }[] = []
  let state: 'none' | 'word' | 'equals' = 'none'
  for (const t of lexTsql(text)) {
    if (isTrivia(t)) continue
    if (t.kind === 'word' && SECRET_WORDS.has(t.text.toLowerCase())) state = 'word'
    else if (state === 'word' && t.kind === 'punctuation' && t.text === '=') state = 'equals'
    else {
      // a string, or a hashed password given as a binary constant
      if (state === 'equals' && (t.kind === 'string' || t.kind === 'quoted' || t.kind === 'number'))
        cuts.push({ start: t.start, end: t.end })
      state = 'none'
    }
  }
  if (cuts.length === 0) return text
  let out = ''
  let at = 0
  for (const cut of cuts) {
    out += text.slice(at, cut.start) + REDACTED_LITERAL
    at = cut.end
  }
  return out + text.slice(at)
}
