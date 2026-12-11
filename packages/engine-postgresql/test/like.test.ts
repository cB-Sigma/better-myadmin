import { describe, expect, it } from 'vitest'
import { likeEscape } from '../src/like.ts'

describe('likeEscape', () => {
  it('escapes the wildcard characters and the escape character', () => {
    expect(likeEscape('50%_off\\')).toBe('50\\%\\_off\\\\')
    expect(likeEscape('plain')).toBe('plain')
  })
})
