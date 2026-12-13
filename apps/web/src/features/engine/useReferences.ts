import type { ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import { refKey } from '@bettermyadmin/engine-api'
import { useQueries } from '@tanstack/react-query'
import { useMemo } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { qk } from '../../lib/queryKeys.ts'
import { type ColumnReference, columnReferences } from './foreign.ts'

/** A result of a query names at most this many containers whose references are read. */
const MAX_SOURCES = 8

/**
 * The references of the columns of a query result: the containers the columns come from
 * (`ColumnMeta.source`) are described, and their references tell which values link to a record.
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
  const described = useQueries({
    queries: sources.map((ref) => ({
      queryKey: qk.engineDescription(ref),
      queryFn: () => engineApi.describe(ref),
      staleTime: 60_000,
      retry: false,
    })),
  })
  const relations = described.map((q) => q.data?.relations)
  const stamp = described.map((q) => q.dataUpdatedAt).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stamp stands for the descriptions
  return useMemo(() => {
    if (columns === null || sources.length === 0) return undefined
    const byKey = new Map(sources.map((ref, i) => [refKey(ref), relations[i]]))
    return columnReferences(columns, (ref) => byKey.get(refKey(ref)))
  }, [columns, sources, stamp])
}
