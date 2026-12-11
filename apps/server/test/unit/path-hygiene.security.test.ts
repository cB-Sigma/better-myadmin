import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { BmaError } from '../../src/http/errors.ts'
import { hasEncodedDotSegment, hasNul, pathHygiene } from '../../src/http/path-hygiene.ts'

describe('the address of a request', () => {
  it('an encoded dot segment is found in the path and nowhere else', () => {
    for (const target of [
      '/api/servers/1/databases/d/schemas/%2E%2E/tables/%2E%2E/definition',
      '/api/servers/1/databases/d/schemas/%2e%2e/x',
      '/api/servers/1/.%2E/x',
      '/api/servers/1/%2e./x',
      '/api/servers/1/%2E/x',
      '/api/servers/1/x/%2e%2e',
      '/api/servers/1/x/%2e%2e?a=1',
      '/api/servers/1\\%2e%2e\\x',
    ]) {
      expect(hasEncodedDotSegment(target), target).toBe(true)
    }
    for (const target of [
      '/api/servers/1/databases/d/schemas/a%2Eb/tables/t',
      '/api/servers/1/databases/d/schemas/%2E%2E%2E/tables/t',
      '/api/servers/1/databases/d/schemas/..a/tables/%2Ehidden',
      '/api/servers/1/tree?parent=%2E%2E',
      '/api/servers/1/tree?x=/%2e%2e/',
      '/api/servers/1/x#/%2e%2e/',
      '/api/servers/1/databases/d',
    ]) {
      expect(hasEncodedDotSegment(target), target).toBe(false)
    }
  })

  it('a NUL is found written out, escaped, and in an escape that is no UTF-8', () => {
    expect(hasNul('/api/servers/1/databases/x%00/completion')).toBe(true)
    expect(hasNul('/api/servers/1/databases/x\u0000')).toBe(true)
    expect(hasNul('/api/servers/1/databases/%FF%00')).toBe(true)
    expect(hasNul('/api/servers/1/databases/x%2500')).toBe(false)
    expect(hasNul('/api/servers/1/databases/x00')).toBe(false)
  })

  it('such a request is refused as a malformed one before a route sees it', async () => {
    const seen: string[] = []
    const app = new Hono()
    app.onError((e) => new Response(e.message, { status: e instanceof BmaError ? e.status : 500 }))
    app.use('*', pathHygiene)
    app.all('*', (c) => {
      seen.push(c.req.path)
      return c.text('ok')
    })
    const ask = (path: string, raw?: string) =>
      app.request(path, {}, raw === undefined ? {} : { incoming: { url: raw } })
    expect((await ask('/servers/1/databases/d')).status).toBe(200)
    expect((await ask('/servers/1/databases/d', '/servers/1/databases/d?x=%2e%2e')).status).toBe(200)
    expect((await ask('/servers/1/databases/x%00/completion')).status).toBe(400)
    // what the routes are given is already resolved: the request line says what was asked
    expect(
      (
        await ask(
          '/servers/1/databases/d/definition',
          '/servers/1/databases/d/schemas/%2E%2E/tables/%2E%2E/definition',
        )
      ).status,
    ).toBe(400)
    expect((await ask('/servers/1/databases/d', '/servers/1/databases/d%00')).status).toBe(400)
    expect(seen).toEqual(['/servers/1/databases/d', '/servers/1/databases/d'])
  })
})
