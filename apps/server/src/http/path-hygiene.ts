import type { MiddlewareHandler } from 'hono'
import { ValidationError } from './errors.ts'

/**
 * Whether a request target has a dot segment that is written with a percent escape (`%2E`,
 * `.%2e`, `%2e%2e`). A URL parser resolves such a segment like a literal `..`, so the path the
 * routes see is another one than the path a proxy in front of the application matched its rules
 * against.
 */
export function hasEncodedDotSegment(target: string): boolean {
  const end = target.search(/[?#]/)
  const path = end < 0 ? target : target.slice(0, end)
  for (const segment of path.split(/[/\\]/)) {
    if (!/%2e/i.test(segment)) continue
    const plain = segment.replace(/%2e/gi, '.')
    if (plain === '.' || plain === '..') return true
  }
  return false
}

/** Whether a path names something with U+0000 in it: no name on any server has one. */
export function hasNul(path: string): boolean {
  if (path.includes('\u0000')) return true
  if (!/%00/.test(path)) return false
  try {
    return decodeURIComponent(path).includes('\u0000')
  } catch {
    // an escape that is no UTF-8: the NUL is there all the same
    return true
  }
}

/**
 * Refuses, as a malformed request, a path that cannot be the address of anything: one with a NUL
 * in a name (it would otherwise reach the database server as a broken name), and one whose raw
 * form has a percent-encoded dot segment (already resolved by the time the routes are matched;
 * a schema or a table that is really named `..` is addressed with the `ref` form of the API).
 */
export const pathHygiene: MiddlewareHandler = async (c, next) => {
  const refuse = () => {
    const tr = c.get('tr') as { gettext(s: string): string } | undefined
    if (tr === undefined) return new ValidationError('The address of the request is not valid.', [])
    // i18n-new: API error (phpMyAdmin has no JSON API)
    const text = tr.gettext('The address of the request is not valid.')
    return new ValidationError(text, [])
  }
  if (hasNul(c.req.path)) throw refuse()
  // the request line as it was sent, where the runtime keeps it (the Node adapter does)
  const incoming = (c.env as { incoming?: { url?: unknown } } | undefined)?.incoming
  const raw = typeof incoming?.url === 'string' ? incoming.url : undefined
  if (raw !== undefined && (hasEncodedDotSegment(raw) || hasNul(raw))) throw refuse()
  await next()
}
