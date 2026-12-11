import { type CapabilitySet, NO_CAPABILITIES, parseCapabilities } from '@bettermyadmin/engine-api'

/**
 * The capabilities of a connection, as the server scope payload carries them (`ServerScope.caps`):
 * what pages decide on in place of engine names, flavours and versions
 * (docs/architecture/18-multi-engine.md#capabilities).
 *
 * A key this build does not know is ignored: a newer server may send keys an older cached client
 * has never heard of. Asking for an unknown key still throws (a typo in the page).
 */
const cache = new WeakMap<readonly string[], CapabilitySet>()

export function capsOf(scope: { caps?: readonly string[] | undefined } | null | undefined): CapabilitySet {
  const wire = scope?.caps
  if (wire === undefined) return NO_CAPABILITIES
  let set = cache.get(wire)
  if (set === undefined) {
    set = parseCapabilities(wire, { unknown: 'ignore' })
    cache.set(wire, set)
  }
  return set
}

/** What the shell reads of a server's engine: never compared with an engine name outside this file. */
export interface EngineInfo {
  /** `Servers[i].engine` */
  engine: string
  flavor: string
  /** The namespace levels below the server, outermost first: ['database'] or ['database', 'schema']. */
  namespaceLevels: readonly string[]
  /** There is a schema level between the database and its objects. */
  hasSchemas: boolean
  /**
   * The pages, tree and grid ported from phpMyAdmin serve this server. A server whose scope carries
   * the `neutral` block is served by the engine-neutral tree and pages instead.
   */
  pmaPages: boolean
}

/** Until the scope is loaded the shell behaves as it always has (the MySQL pages). */
export const DEFAULT_ENGINE_INFO: EngineInfo = {
  engine: 'mysql',
  flavor: 'mysql',
  namespaceLevels: ['database'],
  hasSchemas: false,
  pmaPages: true,
}

export function engineInfoOf(
  scope:
    | {
        engine?: string | undefined
        flavor?: string | undefined
        namespaceLevels?: readonly string[] | undefined
        /** `ServerScope.neutral`: present when the server's pages are the engine-neutral ones. */
        neutral?: object | undefined
      }
    | null
    | undefined,
): EngineInfo {
  if (scope === null || scope === undefined || scope.engine === undefined) return DEFAULT_ENGINE_INFO
  const namespaceLevels = scope.namespaceLevels ?? DEFAULT_ENGINE_INFO.namespaceLevels
  return {
    engine: scope.engine,
    flavor: scope.flavor ?? scope.engine,
    namespaceLevels,
    hasSchemas: namespaceLevels.includes('schema'),
    pmaPages: scope.neutral === undefined,
  }
}
