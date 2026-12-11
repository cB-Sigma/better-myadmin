import type { ServerListEntry } from '@bettermyadmin/contracts'
import { DEFAULT_ENGINE_INFO, type EngineInfo, engineInfoOf } from '../../../lib/engine/caps.ts'

/** The name shown for a server without an engine entry: the pages ported from phpMyAdmin serve it. */
const PMA_ENGINE = { id: 'mysql', label: 'MySQL' }

/**
 * The engine name shown next to each server, by server index: only when the configured servers are
 * of more than one engine. An installation with one engine shows nothing new.
 */
export function engineBadges(servers: readonly ServerListEntry[]): ReadonlyMap<number, string> {
  const engines = new Set(servers.map((s) => (s.engine ?? PMA_ENGINE).id))
  const out = new Map<number, string>()
  if (engines.size <= 1) return out
  for (const s of servers) out.set(s.index, (s.engine ?? PMA_ENGINE).label)
  return out
}

/** The server list says it: a server with an `engine` entry is served by the engine-neutral pages. */
export function listedAsNeutral(servers: readonly ServerListEntry[] | undefined, server: number): boolean {
  const entry = servers?.find((s) => s.index === server)
  return entry?.engine !== undefined && entry.mysqlPages !== true
}

/**
 * What the panel knows of the current server's engine: the scope payload once it is loaded, before
 * that the entry of the server list (already there when the panel mounts), else the pages ported
 * from phpMyAdmin, as always.
 */
export function serverEngine(
  servers: readonly ServerListEntry[] | undefined,
  server: number,
  scope: Parameters<typeof engineInfoOf>[0],
): EngineInfo {
  if (scope !== null && scope !== undefined && scope.engine !== undefined) return engineInfoOf(scope)
  const entry = servers?.find((s) => s.index === server)
  const listed = entry?.engine
  if (listed === undefined || entry?.mysqlPages === true) return DEFAULT_ENGINE_INFO
  // the levels are not known yet; the tree does not need them and the scope arrives with the page
  return {
    engine: listed.id,
    flavor: listed.id,
    namespaceLevels: ['database'],
    hasSchemas: false,
    pmaPages: false,
  }
}
