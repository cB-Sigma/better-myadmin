import { type Token, lex } from './lexer.ts'

/** What stands in the place of a secret. */
export const REDACTED_LITERAL = "'********'"

/** Words whose operand is a secret: `PASSWORD '…'`, and the options of a server, a mapping or a connection. */
const SECRET_WORDS = new Set(['password', 'passfile', 'sslpassword', 'sslkey'])
/**
 * `password=…` inside a literal: a connection string (dblink, a subscription's CONNECTION). A value
 * in quotes has them doubled there, being inside a literal.
 */
const IN_CONNINFO = /\b(password|passfile|sslpassword|sslkey)(\s*=\s*)(''[^']*''|[^\s']+)/gi

const skipped = (t: Token) => t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment'
const literal = (t: Token) => t.kind === 'string' || t.kind === 'dollarString'

/**
 * A statement or script as it may be written to a log: the literal after `PASSWORD`, the value of
 * an option named `password`, `passfile`, `sslpassword` or `sslkey`, and the same settings inside
 * a connection string are replaced by `'********'`. Everything else is the text as it was; the
 * same string is returned when it holds nothing of the kind.
 */
export function redactSecrets(text: string, options: { standardConformingStrings?: boolean } = {}): string {
  if (!/pass|sslkey/i.test(text)) return text
  const tokens = lex(text, options)
  const cuts: Array<{ start: number; end: number; with: string }> = []
  let word: string | null = null
  for (const t of tokens) {
    if (skipped(t)) continue
    if (literal(t)) {
      if (word !== null) cuts.push({ start: t.start, end: t.end, with: REDACTED_LITERAL })
      else if (t.kind === 'string' && IN_CONNINFO.test(t.text)) {
        cuts.push({ start: t.start, end: t.end, with: t.text.replace(IN_CONNINFO, '$1$2********') })
      }
      IN_CONNINFO.lastIndex = 0
      word = null
      continue
    }
    const name =
      t.kind === 'identifier' || t.kind === 'keyword'
        ? t.text.toLowerCase()
        : t.kind === 'quotedIdentifier'
          ? t.text.slice(1, -1).toLowerCase()
          : null
    if (name !== null && SECRET_WORDS.has(name)) word = name
    // `password = '…'`, `PASSWORD '…'`, `ENCRYPTED PASSWORD '…'`: only an equals sign may come between
    else if (!(word !== null && t.kind === 'operator' && t.text === '=')) word = null
  }
  if (cuts.length === 0) return text
  let out = ''
  let at = 0
  for (const cut of cuts) {
    out += text.slice(at, cut.start) + cut.with
    at = cut.end
  }
  return out + text.slice(at)
}
