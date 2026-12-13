import type { ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import { refKey } from '@bettermyadmin/engine-api'
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { qk } from '../../lib/queryKeys.ts'
import { type ColumnReference, columnReferences } from './foreign.ts'

/** A result of a query names at most this many containers whose references are read. */
const MAX_SOURCES = 8

/**
 * The references of the columns of a query result: the containers the columns come from
 * (`ColumnMeta.source`) are asked for their references in one request, and their references tell which values link to a record.
 * A result whose columns have no known origin asks for nothing and links nothing.
 */
export function useResultReferences(
  columns: readonly ColumnMeta[] | null,
): readonly (ColumnReference | null)[] | undefined {
  const sources = useMemo(() => {
    const seen = new Map<string, ObjectRef>()
    for (const c of columns ?? []) {
      if (c.source === null) continue
      const key = refKey(c.source.container)
      if (!seen.has(key) && seen.size < MAX_SOURCES) seen.set(key, c.source.container)
    }
    return [...seen.values()]
  }, [columns])
  const server = sources[0]?.server ?? 0
  const keys = useMemo(() => sources.map(refKey), [sources])
  const described = useQuery({
    queryKey: qk.engineReferences(server, keys),
    queryFn: async () => (await engineApi.references(server, sources)).relations,
    enabled: sources.length > 0,
    staleTime: 60_000,
    retry: false,
  })
  const relations = described.data
  return useMemo(() => {
    if (columns === null || sources.length === 0) return undefined
    const byKey = new Map(keys.map((key, i) => [key, relations?.[i] ?? undefined]))
    return columnReferences(columns, (ref) => byKey.get(refKey(ref)))
  }, [columns, sources, keys, relations])
}
