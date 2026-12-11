import type { AuthState } from '@bettermyadmin/contracts'
import type { CapabilitySet, ObjectRef } from '@bettermyadmin/engine-api'
import { type QueryClient, useQuery } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { useMemo } from 'react'
import { api } from '../../lib/api'
import { type EngineInfo, capsOf, engineInfoOf } from '../../lib/engine/caps.ts'
import { type EditorLanguageId, editorLanguageOf } from '../../lib/engine/language.ts'
import { scopeRef } from '../../lib/engine/ref.ts'
import { qk } from '../../lib/queryKeys.ts'
import { listedAsNeutral } from '../navigation/engine/servers.ts'

/**
 * Is this server served by the engine-neutral pages (docs/architecture/18-multi-engine.md)? Read
 * from the server list of the login state, which is there before any page of a server mounts, so
 * a page ported from phpMyAdmin never mounts (and never asks its endpoints) on such a server. The
 * list is only read here, never fetched: the login gate owns it.
 */
export function useNeutralServer(server: number): boolean {
  const auth = useQuery<AuthState>({ queryKey: qk.auth, enabled: false })
  return listedAsNeutral(auth.data?.servers, server)
}

/** The same for a route loader, from the query cache. */
export function isNeutralServer(qc: QueryClient, server: number): boolean {
  return listedAsNeutral(qc.getQueryData<AuthState>(qk.auth)?.servers, server)
}

/**
 * The scope of the current route (server, optional database and table), like CommonParams.
 * `schema` is the schema segment of a server whose engine has a schema level, else ''. On a server
 * without one, an address with a schema segment names no schema and no table (it is no page).
 */
export function useScopeParams(): { server: number; db: string; table: string; schema: string } {
  const p = useParams({ strict: false }) as {
    server?: number | string
    db?: string
    table?: string
    schema?: string
  }
  const server = Number(p.server ?? 0)
  // only an address with a schema segment has to know the engine
  const scope = useQuery({ ...serverScopeQuery(server), enabled: server > 0 && p.schema !== undefined })
  if (p.schema === undefined) return { server, db: p.db ?? '', table: p.table ?? '', schema: '' }
  if (!engineInfoOf(scope.data).hasSchemas) return { server, db: p.db ?? '', table: '', schema: '' }
  return { server, db: p.db ?? '', table: p.table ?? '', schema: p.schema }
}

/** The object the current route is about, as a ref (docs/architecture/18-multi-engine.md#object-addressing). */
export function useObjectRef(): ObjectRef {
  const { server, db, schema, table } = useScopeParams()
  return useMemo(() => scopeRef(server, db, schema, table), [server, db, schema, table])
}

/** Scope payloads are cached per session on the server; on the client they live until a reload. */
const SCOPE_STALE = 5 * 60_000

export const serverScopeQuery = (server: number) => ({
  queryKey: qk.scope(server),
  queryFn: () => api.serverScope(server),
  staleTime: SCOPE_STALE,
})

/** `schema`: the scope of a schema of the database (an engine with a schema level). */
export const databaseScopeQuery = (server: number, db: string, schema?: string) => ({
  queryKey: qk.dbScope({ server, db, schema }),
  queryFn: () => api.databaseScope({ server, db, schema }),
  staleTime: SCOPE_STALE,
})

export const tableScopeQuery = (server: number, db: string, table: string, schema?: string) => ({
  queryKey: qk.tableScope({ server, db, schema, table }),
  queryFn: () => api.tableScope({ server, db, schema, table }),
  staleTime: SCOPE_STALE,
})

export function useServerScope(server: number) {
  return useQuery({ ...serverScopeQuery(server), enabled: server > 0 })
}

/** Disabled on a server of the engine-neutral pages: it has no database scope payload. */
export function useDatabaseScope(server: number, db: string, schema?: string) {
  const neutral = useNeutralServer(server)
  return useQuery({
    ...databaseScopeQuery(server, db, schema),
    enabled: server > 0 && db !== '' && !neutral,
  })
}

/** Disabled on a server of the engine-neutral pages: a container's description says what it is. */
export function useTableScope(server: number, db: string, table: string, schema?: string) {
  const neutral = useNeutralServer(server)
  return useQuery({
    ...tableScopeQuery(server, db, table, schema),
    enabled: server > 0 && db !== '' && table !== '' && !neutral,
  })
}

/**
 * The capabilities of the connection to a server: what a page decides on, in place of the engine's
 * name, flavour or version (`useCaps(server).has('objects.sequence')`). Empty until the scope loads.
 */
export function useCaps(server: number): CapabilitySet {
  return capsOf(useServerScope(server).data)
}

/** The engine of a server as the shell needs it (schema level, which pages serve it). */
export function useEngineInfo(server: number): EngineInfo {
  const scope = useServerScope(server).data
  return useMemo(() => engineInfoOf(scope), [scope])
}

/** The editor language of a server's query language; MySQL until the scope says otherwise. */
export function useEditorLanguage(server: number): EditorLanguageId {
  return editorLanguageOf(useServerScope(server).data)
}
