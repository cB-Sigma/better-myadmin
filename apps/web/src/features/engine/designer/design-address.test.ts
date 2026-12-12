import type { ObjectRef } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { designHref, designRequest } from './design-address.ts'

const table: ObjectRef = {
  server: 1,
  path: [
    { kind: 'database', name: 'app' },
    { kind: 'schema', name: 'shop' },
    { kind: 'table', name: 'orders' },
  ],
}

describe('the address of a container’s designer', () => {
  it('is the Structure page with ?design', () => {
    expect(designHref(table)).toMatch(/\/structure\?design=1$/)
    expect(designHref(table, { column: 'a b&c' })).toMatch(/\/structure\?design=1&column=a\+b%26c$/)
    expect(designHref(table, { add: true })).toMatch(/\/structure\?design=1&add=1$/)
  })

  it('reads back what it wrote', () => {
    const search = (href: string) => href.slice(href.indexOf('?'))
    expect(designRequest(search(designHref(table)))).toEqual({ column: null, add: false })
    expect(designRequest(search(designHref(table, { column: 'a b&c' })))).toEqual({
      column: 'a b&c',
      add: false,
    })
    expect(designRequest(search(designHref(table, { add: true })))).toEqual({ column: null, add: true })
  })

  it('is not asked for by the plain Structure page', () => {
    expect(designRequest('')).toBeNull()
    expect(designRequest('?filter=x')).toBeNull()
  })
})
