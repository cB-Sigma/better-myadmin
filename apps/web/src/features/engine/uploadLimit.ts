import type { ObjectRef } from '@bettermyadmin/engine-api'
import { useQuery } from '@tanstack/react-query'
import { adminApi, adminKey } from '../../lib/engine/admin.ts'

/**
 * The largest file the server takes (MaxUploadSize) for the database of `ref`, from its transfer
 * options; null while unknown or where the server has none (the server still refuses a larger one).
 */
export function useUploadLimit(ref: ObjectRef): number | null {
  const db = ref.path[0]
  const dbRef: ObjectRef = { server: ref.server, path: db === undefined ? [] : [db] }
  const o = useQuery({
    queryKey: adminKey(ref.server, 'transfer-options', dbRef),
    queryFn: () => adminApi.transferOptions(dbRef),
    enabled: db !== undefined,
    retry: false,
    staleTime: 300_000,
  })
  return o.data?.maxUploadSize ?? null
}
