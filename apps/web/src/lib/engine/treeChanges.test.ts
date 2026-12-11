import { ref } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { noteTreeChange, takeTreeChanges } from './treeChanges.ts'

describe('what the tree is told has changed', () => {
  it('is each noted parent once, per server, until it is taken', () => {
    const shop = ref(1, ['database', 'd'], ['schema', 'shop'])
    noteTreeChange(shop)
    noteTreeChange(ref(1, ['database', 'd'], ['schema', 'shop']))
    noteTreeChange(ref(1, ['database', 'd']))
    noteTreeChange(ref(2, ['database', 'x']))
    expect(takeTreeChanges(1)).toEqual([shop, ref(1, ['database', 'd'])])
    // taken: a reload nobody noted anything for is of unknown extent
    expect(takeTreeChanges(1)).toBeNull()
    expect(takeTreeChanges(2)).toEqual([ref(2, ['database', 'x'])])
    expect(takeTreeChanges(3)).toBeNull()
  })
})
