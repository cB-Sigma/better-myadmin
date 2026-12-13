import { describe, expect, it } from 'vitest'
import { objectSearchKinds } from './ObjectSearchPage.tsx'

describe('the kinds the object search offers', () => {
  it('are the containers of the engine and then the kinds its search finds', () => {
    expect(
      objectSearchKinds({ containers: ['table', 'view'], searchKinds: ['sequence', 'function', 'type'] }),
    ).toEqual(['table', 'view', 'sequence', 'function', 'type'])
  })
  it('are the containers alone for an engine whose search finds nothing else', () => {
    expect(objectSearchKinds({ containers: ['table', 'view'] })).toEqual(['table', 'view'])
  })
  it('name a kind once and are empty before the scope is known', () => {
    expect(objectSearchKinds({ containers: ['table'], searchKinds: ['table', 'synonym'] })).toEqual([
      'table',
      'synonym',
    ])
    expect(objectSearchKinds(undefined)).toEqual([])
  })
})
