import { describe, expect, it } from 'vitest'
import { goToSignon, signonAddress } from './signon.ts'

describe('signonAddress', () => {
  it('adds the return address to a page that takes one', () => {
    expect(signonAddress({ url: '/signon/?server=2', returnParam: 'return' }, '/s/2/db/shop?x=1&y=2')).toBe(
      '/signon/?server=2&return=%2Fs%2F2%2Fdb%2Fshop%3Fx%3D1%26y%3D2',
    )
    expect(signonAddress({ url: '/signon/', returnParam: 'return' }, '/s/2')).toBe('/signon/?return=%2Fs%2F2')
  })
  it('leaves the address of another application alone', () => {
    expect(signonAddress({ url: 'https://portal.example/login', returnParam: null }, '/s/2')).toBe(
      'https://portal.example/login',
    )
  })
  it('keeps a fragment last', () => {
    expect(signonAddress({ url: '/signon/#top', returnParam: 'return' }, '/s/2')).toBe(
      '/signon/?return=%2Fs%2F2#top',
    )
  })
})

describe('goToSignon', () => {
  const env = (store: { v: string | null }, time: { t: number }, went: string[]) => ({
    now: () => time.t,
    read: () => store.v,
    write: (v: string) => {
      store.v = v
    },
    back: () => '/s/2/databases',
    assign: (url: string) => {
      went.push(url)
    },
  })
  it('navigates once and refuses a loop', () => {
    const store = { v: null as string | null }
    const time = { t: 1000 }
    const went: string[] = []
    const target = { url: '/signon/?server=2', returnParam: 'return' }
    expect(goToSignon(target, env(store, time, went))).toBe(true)
    expect(went).toEqual(['/signon/?server=2&return=%2Fs%2F2%2Fdatabases'])
    time.t = 3000
    expect(goToSignon(target, env(store, time, went))).toBe(false)
    expect(went).toHaveLength(1)
    // later the same address is tried again: the provider's session may be back
    time.t = 60_000
    expect(goToSignon(target, env(store, time, went))).toBe(true)
    expect(went).toHaveLength(2)
  })
  it('another server is another try', () => {
    const store = { v: null as string | null }
    const time = { t: 1000 }
    const went: string[] = []
    expect(goToSignon({ url: '/signon/?server=2', returnParam: 'return' }, env(store, time, went))).toBe(true)
    expect(goToSignon({ url: '/signon/?server=3', returnParam: 'return' }, env(store, time, went))).toBe(true)
    expect(went).toHaveLength(2)
  })
})
