import { quoteIdent, quoteLiteral } from '@bettermyadmin/pg-sql'

export const qi = (name: string): string => quoteIdent(name)
export const qn = (schema: string | null, name: string): string =>
  schema === null ? qi(name) : `${qi(schema)}.${qi(name)}`
export const pgLit = (s: string): string => quoteLiteral(s)

/** `key=value` entries of a reloptions array, compared: what to SET and what to RESET. */
export function diffOptions(
  before: string[],
  after: string[],
  prefix = '',
): { set: string[]; reset: string[] } {
  const split = (o: string): [string, string] => {
    const at = o.indexOf('=')
    return at < 0 ? [o, 'true'] : [o.slice(0, at), o.slice(at + 1)]
  }
  const name = (k: string) => prefix + k.split('.').map(qi).join('.')
  const old = new Map(before.map(split))
  const now = new Map(after.map(split))
  const set: string[] = []
  const reset: string[] = []
  for (const [k, v] of now) if (old.get(k) !== v) set.push(`${name(k)}=${pgLit(v)}`)
  for (const k of old.keys()) if (!now.has(k)) reset.push(name(k))
  return { set, reset }
}
