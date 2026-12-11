import { describe, expect, it } from 'vitest'
import { treeMove } from './keys.ts'

// db (open) › schema (open) › [Tables (closed), Views (open) › v1], db2 (closed), leaf
const items = [
  { level: 1, expanded: true },
  { level: 2, expanded: true },
  { level: 3, expanded: false },
  { level: 3, expanded: true },
  { level: 4, expanded: undefined },
  { level: 1, expanded: false },
  { level: 1, expanded: undefined },
]

describe('keys of the tree', () => {
  it('moves down and up through the visible items and stops at the ends', () => {
    expect(treeMove(items, 0, 'ArrowDown')).toEqual({ type: 'focus', index: 1 })
    expect(treeMove(items, 3, 'ArrowUp')).toEqual({ type: 'focus', index: 2 })
    expect(treeMove(items, 0, 'ArrowUp')).toBeNull()
    expect(treeMove(items, 6, 'ArrowDown')).toBeNull()
  })
  it('jumps to the first and the last item', () => {
    expect(treeMove(items, 3, 'Home')).toEqual({ type: 'focus', index: 0 })
    expect(treeMove(items, 3, 'End')).toEqual({ type: 'focus', index: 6 })
    expect(treeMove(items, 0, 'Home')).toBeNull()
  })
  it('opens with the right arrow, then goes to the first child', () => {
    expect(treeMove(items, 2, 'ArrowRight')).toEqual({ type: 'toggle' })
    expect(treeMove(items, 3, 'ArrowRight')).toEqual({ type: 'focus', index: 4 })
    expect(treeMove(items, 4, 'ArrowRight')).toBeNull()
  })
  it('closes with the left arrow, else goes to the parent', () => {
    expect(treeMove(items, 3, 'ArrowLeft')).toEqual({ type: 'toggle' })
    expect(treeMove(items, 4, 'ArrowLeft')).toEqual({ type: 'focus', index: 3 })
    expect(treeMove(items, 2, 'ArrowLeft')).toEqual({ type: 'focus', index: 1 })
    expect(treeMove(items, 6, 'ArrowLeft')).toBeNull()
  })
  it('follows the link with Enter and toggles with Space', () => {
    expect(treeMove(items, 1, 'Enter')).toEqual({ type: 'open' })
    expect(treeMove(items, 1, ' ')).toEqual({ type: 'toggle' })
    expect(treeMove(items, 4, ' ')).toEqual({ type: 'open' })
  })
  it('ignores other keys and an index outside the list', () => {
    expect(treeMove(items, 1, 'a')).toBeNull()
    expect(treeMove(items, 99, 'ArrowDown')).toBeNull()
  })
})
