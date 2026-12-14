import type { EngineScope } from '@bettermyadmin/contracts'
import { type CapabilitySet, NO_CAPABILITIES, type ObjectRef } from '@bettermyadmin/engine-api'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { engineApi } from '../../../lib/engine/api.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { type TabLevel, registerTab } from '../../shell/tabs.ts'

/**
 * The tabs of the administration, transfer and object pages of a server of the engine-neutral
 * pages. Which of them a level shows is the server's answer (`ServerScope.neutral.adminTabs`,
 * `EngineScope.tabs`); phpMyAdmin's own keys
 * are used where a tab means the same (Status, User accounts, Export, Import, Operations,
 * Privileges, Replication), so labels and icons are the shell's.
 */
registerTab('server', 'engine-activity', { text: 'Activity', icon: 's_process', path: 'activity' })
registerTab('server', 'engine-settings', { text: 'Configuration', icon: 's_vars', path: 'configuration' })
// i18n-new: tab of the page of the jobs the server runs on a schedule (pg_cron)
registerTab('server', 'engine-jobs', { text: 'Jobs', icon: 'b_events', path: 'jobs' })
registerTab('database', 'engine-jobs', { text: 'Jobs', icon: 'b_events', path: 'jobs' })
// the settings of each database, where an engine keeps them there (a SQLite file's PRAGMAs)
registerTab('database', 'engine-settings', { text: 'Configuration', icon: 's_vars', path: 'configuration' })
registerTab('database', 'engine-extensions', { text: 'Extensions', icon: 'b_plugin', path: 'extensions' })
// i18n-new: tab of the page that compares two databases or two schemas
registerTab('database', 'engine-compare', { text: 'Compare', icon: 'b_tblanalyse', path: 'compare' })

/** The page paths of this module per level: what the dispatcher answers for. */
export const ADMIN_PATHS: Record<TabLevel, readonly string[]> = {
  server: [
    'status',
    'activity',
    'privileges',
    'configuration',
    'replication',
    'objects',
    'explain',
    'export',
    'jobs',
  ],
  database: [
    'export',
    'import',
    'operations',
    'configuration',
    'privileges',
    'extensions',
    'objects',
    'explain',
    'compare',
    'jobs',
    'central-columns',
    'tracking',
  ],
  schema: ['export', 'import', 'operations', 'privileges', 'objects', 'explain', 'compare'],
  table: ['export', 'import', 'operations', 'privileges', 'tracking', 'normalize'],
}

/**
 * The tab keys of a level: the ones its scope sent (`EngineScope.tabs`, in the server's order),
 * which follow the connection's capabilities and the engine's ports. Until the scope has answered,
 * the keys the page can tell by itself, so the bar does not jump for the tabs every level has.
 */
export function levelTabKeys(
  scope: Pick<EngineScope, 'tabs'> | undefined,
  meanwhile: readonly string[],
): readonly string[] {
  return scope === undefined ? meanwhile : scope.tabs.map((t) => t.key)
}

/** The page scope of a database, a schema or a record container. */
export function useEngineScope(ref: ObjectRef, enabled = true) {
  return useQuery({
    queryKey: qk.engineScope(ref),
    queryFn: ({ signal }) => engineApi.scope(ref, signal),
    enabled: enabled && ref.path.length > 0,
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
  })
}

/**
 * The capabilities of the connection that serves the database of `ref` (`EngineScope.caps`): what
 * a page below a database decides on. They are the server's, without what this database is not
 * open for (a SQLite file the person may read and not change has no form that writes). None until
 * the database has answered, so that nothing is offered and then taken away.
 */
export function useDatabaseCaps(ref: ObjectRef): CapabilitySet {
  const server = capsOf(useServerScope(ref.server).data)
  const first = ref.path[0]
  const own = useEngineScope({ server: ref.server, path: first === undefined ? [] : [first] })
  if (first === undefined || own.isError) return server
  if (own.data === undefined || own.isPlaceholderData) return NO_CAPABILITIES
  return capsOf(own.data)
}
