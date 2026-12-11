/**
 * Small readers of SQL text as the PostgreSQL catalogue prints it (pg_get_constraintdef,
 * pg_get_indexdef, pg_get_functiondef). They take a definition apart only as far as a form needs;
 * a form that cannot write the same text back from its parts does not offer them (see `lossless`).
 */

/** The index just after the bracket that closes the one at `open`, or -1. Quotes are skipped. */
export function closing(text: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === quote) {
        // a doubled quote is the quote itself
        if (text[i + 1] === quote) i++
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '$') {
      // a dollar-quoted string runs to its own tag
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i))?.[0]
      if (tag !== undefined) {
        const end = text.indexOf(tag, i + tag.length)
        if (end < 0) return -1
        i = end + tag.length - 1
      }
    } else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

/** The parts of a list between its top-level commas, trimmed; quotes and brackets are kept whole. */
export function splitTop(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== null) {
      cur += ch
      if (ch === quote) {
        if (text[i + 1] === quote) cur += text[++i]
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
    } else cur += ch
  }
  if (cur.trim() !== '') out.push(cur.trim())
  return out
}

/** A name as SQL writes it: bare when it can be, quoted otherwise. */
export function sqlName(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replaceAll('"', '""')}"`
}

/** The name a piece of SQL names: without its quotes. */
export function plainName(sql: string): string {
  const s = sql.trim()
  return s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? s.slice(1, -1).replaceAll('""', '"') : s
}

// the words the server quotes when they are names; a name not listed that it would quote is
// written quoted by the server and read back the same, so the list only has to cover the common
const RESERVED = new Set(
  'all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_date current_role current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing primary references returning select session_user some symmetric table then to trailing true union unique user using variadic when where window with'.split(
    ' ',
  ),
)

/** Text compared without regard to how its white space is laid out. */
export const canon = (text: string): string =>
  text
    .trim()
    .replace(/;$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')

/** True when `written` is the definition `read` was taken from, give or take white space. */
export const lossless = (read: string, written: string): boolean => canon(read) === canon(written)
