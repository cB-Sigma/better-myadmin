import type { ObjectRef } from '@bettermyadmin/engine-api'
import { refHref } from '../../../lib/engine/ref.ts'

/**
 * Where the designer of a container is, as an address: the container's Structure page with
 * `?design`. `column` names the record to show, `add` asks for a new one.
 */
export interface DesignRequest {
  column: string | null
  add: boolean
}
export function designRequest(search: string): DesignRequest | null {
  const q = new URLSearchParams(search)
  if (!q.has('design')) return null
  return { column: q.get('column'), add: q.get('add') === '1' }
}
export function designHref(container: ObjectRef, to: { column?: string; add?: boolean } = {}): string {
  const q = new URLSearchParams({ design: '1' })
  if (to.column !== undefined) q.set('column', to.column)
  if (to.add === true) q.set('add', '1')
  return `${refHref(container)}/structure?${q.toString()}`
}
