/**
 * Which statement of a script the query page asks about before it runs: phpMyAdmin's "Do you really
 * want to execute …?" (resources/js/modules/functions.ts::confirmQuery) made to hold for every SQL
 * engine and for each statement of a script, not only its first.
 *
 * Asked about: a DROP of any object, an ALTER TABLE … DROP, a TRUNCATE, and a DELETE or an UPDATE
 * with no WHERE of its own (one in a subquery does not count). What is in a string, a quoted name
 * or a comment is never read as a keyword. A statement that defines a body (CREATE PROCEDURE,
 * TRIGGER, FUNCTION) is not asked about for what its body does when it runs later.
 *
 * Whether the page asks at all follows `$cfg['Confirm']`, as the confirmation dialog does.
 */

/** The text with what is in strings, quoted names and comments blanked, offsets kept. */
export function blankQuoted(text: string): string {
  const out = text.split('')
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const next = text[i + 1]
    if (c === '-' && next === '-') {
      const end = text.indexOf('\n', i)
      const to = end === -1 ? text.length : end
      blank(i, to)
      i = to
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      const to = end === -1 ? text.length : end + 2
      blank(i, to)
      i = to
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === c) {
          // a doubled quote is the quote itself
          if (text[j + 1] === c) j += 2
          else break
        } else j++
      }
      blank(i, j + 1)
      i = j + 1
    } else if (c === '[') {
      const end = text.indexOf(']', i + 1)
      const to = end === -1 ? text.length : end + 1
      blank(i, to)
      i = to
    } else if (c === '$') {
      // a dollar-quoted string ($$ … $$, $tag$ … $tag$); a parameter ($1) is left as it is
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i))?.[0]
      if (tag === undefined) {
        i++
        continue
      }
      const end = text.indexOf(tag, i + tag.length)
      const to = end === -1 ? text.length : end + tag.length
      blank(i, to)
      i = to
    } else i++
  }
  return out.join('')
}

/** The statements of a script as [from, to) offsets: split at `;` and at a line holding only GO. */
function pieces(blanked: string): [number, number][] {
  const out: [number, number][] = []
  const separator = /;|^[ \t]*GO[ \t]*$/gim
  let from = 0
  for (const m of blanked.matchAll(separator)) {
    out.push([from, m.index])
    from = m.index + m[0].length
  }
  out.push([from, blanked.length])
  return out.filter(([a, b]) => blanked.slice(a, b).trim() !== '')
}

/** What is outside parentheses: subqueries, column lists and CTE bodies taken out. */
function topLevel(s: string): string {
  let t = s
  for (;;) {
    const u = t.replace(/\([^()]*\)/g, ' ')
    if (u === t) return t
    t = u
  }
}

const DROP = /^\s*DROP\s/i
const ALTER_DROP = /^\s*ALTER\s+TABLE\s.*\sDROP\s/is
const TRUNCATE = /^\s*TRUNCATE\s/i
// a DROP or TRUNCATE after other statements of a T-SQL batch, which need no separator
const DROP_INSIDE = /\b(DROP\s+(TABLE|VIEW|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE)\s/i
const BODY =
  /^\s*(CREATE|ALTER)\s+((OR\s+(REPLACE|ALTER)\s+)?)(DEFINER\s*=\s*\S+\s+)?(PROCEDURE|PROC|FUNCTION|TRIGGER|EVENT|PACKAGE|RULE)\b/i
// the statement's verb after a WITH clause: an UPDATE of FOR UPDATE, ON UPDATE, DO UPDATE and
// ON DUPLICATE KEY UPDATE is not one
const VERB = /\b(SELECT|INSERT|REPLACE|MERGE|VALUES|UPDATE|DELETE)\b/gi
const NOT_A_VERB = /\b(FOR|ON|DO|KEY)\s+$/i

function asksAbout(statement: string): boolean {
  if (DROP.test(statement) || TRUNCATE.test(statement) || ALTER_DROP.test(statement)) return true
  if (BODY.test(statement)) return false
  const top = topLevel(statement)
  if (DROP_INSIDE.test(top)) return true
  const first = /^\s*([A-Za-z]+)/.exec(top)?.[1]?.toUpperCase()
  if (first !== 'UPDATE' && first !== 'DELETE' && first !== 'WITH') return false
  let verb: string | undefined
  for (const m of top.matchAll(VERB)) {
    if (NOT_A_VERB.test(top.slice(0, m.index))) continue
    verb = m[1]?.toUpperCase()
    break
  }
  if (verb !== 'UPDATE' && verb !== 'DELETE') return false
  return !/\bWHERE\b/i.test(top)
}

/** The first statement of a script the page asks about before running it, as typed; null for none. */
export function destructiveStatement(script: string): string | null {
  const blanked = blankQuoted(script)
  for (const [from, to] of pieces(blanked)) {
    if (asksAbout(blanked.slice(from, to))) return script.slice(from, to).trim()
  }
  return null
}
