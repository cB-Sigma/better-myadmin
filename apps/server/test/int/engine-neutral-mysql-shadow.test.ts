import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Json, type NeutralApp, admin, neutralApp, unique } from './engine-neutral-mysql-support.ts'

/**
 * Routes of the MySQL page services that are spelled like a route of the engine-neutral API. With
 * `Servers[i].neutral_api` the neutral route is asked first; where the MySQL engine has no port
 * for it, or the path names no container, the page service answers as it did without the directive.
 */
let db: string
let off: NeutralApp
let on: NeutralApp

const errorOf = (r: { json: Json }) => r.json?.error as Json | undefined

beforeAll(async () => {
  db = unique('shadow')
  await admin(`CREATE DATABASE \`${db}\``, `CREATE TABLE \`${db}\`.t (id INT PRIMARY KEY)`)
  off = neutralApp({ neutral_api: false })
  on = neutralApp({ neutral_api: true })
  await off.login()
  await on.login()
})

afterAll(async () => {
  await on?.close()
  await off?.close()
  await admin(`DROP DATABASE IF EXISTS \`${db}\``)
})

describe('page-service routes behind a neutral route of the same spelling', () => {
  const shadowed: ReadonlyArray<readonly [method: 'GET' | 'POST', path: () => string, body?: Json]> = [
    ['GET', () => '/status'],
    ['GET', () => '/replication'],
    ['POST', () => '/privileges', {}],
    ['GET', () => `/databases/${db}/views/form`],
  ]

  for (const [method, path, body] of shadowed) {
    it(`${method} ${path().replace(/bma_nz_\w+/, ':db') || path()} answers as without the directive`, async () => {
      const url = `/api/servers/1${path()}`
      const plain = await off.req(method, url, body)
      const both = await on.req(method, url, body)
      expect(both.status).toBe(plain.status)
      expect(errorOf(both)?.code).toBe(errorOf(plain)?.code)
      // not the neutral API's refusal, and the body of the page service
      expect(errorOf(both)?.code).not.toBe('UNSUPPORTED')
      expect(Object.keys(both.json ?? {}).sort()).toEqual(Object.keys(plain.json ?? {}).sort())
      if (plain.status === 200 && method === 'GET' && path() !== '/status')
        expect(both.json).toEqual(plain.json)
    })
  }

  it('a neutral route no page service has keeps its own refusal', async () => {
    const r = await on.get('/api/servers/1/activity')
    if (r.status !== 200) expect([r.status, errorOf(r)?.code]).toEqual([404, 'UNSUPPORTED'])
    const missing = await on.get(`/api/servers/1/databases/${db}/tables/no_such_table`)
    expect(missing.status).toBe(404)
    expect(errorOf(missing)?.code).not.toBe('NOT_FOUND')
  })

  it('the server scope says which pages the server has, with the flavour and the privilege flags', async () => {
    const plain = (await off.get('/api/servers/1')).json
    const both = (await on.get('/api/servers/1')).json
    expect(plain.mysqlPages).toBe(true)
    expect(plain.neutral).toBeUndefined()
    expect(both.mysqlPages).toBe(true)
    expect(both.neutral).toBeDefined()
    expect(both.isMariaDb).toBe(plain.isMariaDb)
    expect(both.capabilities).toEqual(plain.capabilities)
    for (const app of [off, on])
      expect((await app.get('/api/auth/state')).json.servers[0].mysqlPages).toBe(true)
  })
})
