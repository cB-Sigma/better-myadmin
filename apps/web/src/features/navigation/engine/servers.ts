import type { ServerListEntry } from '@bettermyadmin/contracts'
import { DEFAULT_ENGINE_INFO, type EngineInfo, engineInfoOf } from '../../../lib/engine/caps.ts'

/**
 * AWAITING THE SERVER CONTRACT: `ServerListEntry` (GET /api/auth) is to carry the engine of each
 * configured server, so the selector and the panel know it before a server is opened.
 */
export type ServerListEntryWithEngine = ServerListEntry & {
  /** `Servers[i].engine`; absent from a server that only has MySQL. */
  engine?: string | undefined
  /** The engine's name for people ('PostgreSQL'); the id is shown when absent. */
  engineLabel?: string | undefined
}

/**
 * The engine name shown next to each server, by server index: only when the configured servers are
 * of more than one engine. An installation with one engine shows nothing new.
 */
export function engineBadges(servers: readonly ServerListEntryWithEngine[]): ReadonlyMap<number, string> {
  const engines = new Set(servers.map((s) => s.engine ?? 'mysql'))
  const out = new Map<number, string>()
  if (engines.size <= 1) return out
  for (const s of servers)
    out.set(s.index, s.engineLabel ?? ENGINE_NAMES[s.engine ?? 'mysql'] ?? s.engine ?? '')
  return out
}

/** Product names, not translated. */
const ENGINE_NAMES: Readonly<Record<string, string>> = { mysql: 'MySQL', postgresql: 'PostgreSQL' }

/**
 * What the panel knows of the current server's engine: the scope payload once it is loaded, before
 * that the entry of the server list (already there when the panel mounts), else MySQL as always.
 */
export function serverEngine(
  servers: readonly ServerListEntryWithEngine[] | undefined,
  server: number,
  scope: Parameters<typeof engineInfoOf>[0],
): EngineInfo {
  if (scope !== null && scope !== undefined && scope.engine !== undefined) return engineInfoOf(scope)
  const listed = servers?.find((s) => s.index === server)?.engine
  if (listed === undefined || listed === 'mysql') return DEFAULT_ENGINE_INFO
  // the levels are not known yet; the tree does not need them and the scope arrives with the page
  return { engine: listed, flavor: listed, namespaceLevels: ['database'], hasSchemas: false, pmaPages: false }
}
