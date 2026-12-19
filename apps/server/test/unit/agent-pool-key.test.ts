import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { agentPoolId } from '../../src/agent/auth.ts'

describe('the pool key of the agent API', () => {
  it('is the same for the same credentials, so the pool is reused', () => {
    expect(agentPoolId(1, 'alice', 'secret')).toBe(agentPoolId(1, 'alice', 'secret'))
    expect(agentPoolId(1, 'alice', 'secret', { groups: ['a'] })).toBe(
      agentPoolId(1, 'alice', 'secret', { groups: ['a'] }),
    )
  })

  it('differs with the server, the user, the password and the person', () => {
    const keys = new Set([
      agentPoolId(1, 'alice', 'secret'),
      agentPoolId(2, 'alice', 'secret'),
      agentPoolId(1, 'bob', 'secret'),
      agentPoolId(1, 'alice', 'other'),
      agentPoolId(1, 'alice', 'secret', { groups: ['a'] }),
      agentPoolId(1, 'alice', 'secret', { groups: ['b'] }),
    ])
    expect(keys.size).toBe(6)
  })

  it('is not a plain hash of the password: it cannot be tested against guesses without the process key', () => {
    const id = agentPoolId(1, 'alice', 'secret')
    expect(id).toMatch(/^agent:[0-9a-f]{64}$/)
    const plain = createHash('sha256').update('1\u0000alice\u0000secret').digest('hex')
    expect(id).not.toBe(`agent:${plain}`)
  })
})
