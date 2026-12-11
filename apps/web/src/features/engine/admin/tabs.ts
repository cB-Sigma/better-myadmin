import type { CapabilitySet } from '@bettermyadmin/engine-api'
import { type TabLevel, registerTab } from '../../shell/tabs.ts'

/**
 * The tabs of the administration, transfer and object pages of a server of the engine-neutral
 * pages. Which of them a level shows follows the connection's capabilities; phpMyAdmin's own keys
 * are used where a tab means the same (Status, User accounts, Export, Import, Operations,
 * Privileges, Replication), so labels and icons are the shell's.
 */
registerTab('server', 'engine-activity', { text: 'Activity', icon: 's_process', path: 'activity' })
registerTab('server', 'engine-settings', { text: 'Configuration', icon: 's_vars', path: 'configuration' })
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
  ],
  database: ['export', 'import', 'operations', 'privileges', 'extensions', 'objects', 'explain', 'compare'],
  schema: ['export', 'import', 'operations', 'privileges', 'objects', 'explain', 'compare'],
  table: ['export', 'import', 'operations', 'privileges'],
}

/**
 * The tab keys a level gets after the ones it already has, by what the connection can do.
 * `ports`: the feature ports the engine answers the generic routes with (`ServerScope.neutral.ports`).
 */
export function adminTabKeys(level: TabLevel, caps: CapabilitySet, ports: readonly string[]): string[] {
  const has = (port: string) => ports.includes(port)
  const transfer = [
    ...(caps.any('export.nativeDump', 'export.bulk') ? ['export'] : []),
    ...(caps.any('import.nativeDump', 'import.bulk') ? ['import'] : []),
  ]
  const privileges = caps.has('accounts') && has('accounts') ? ['privileges'] : []
  const compare = caps.has('structure.compare') && has('compare') ? ['engine-compare'] : []
  const operations = has('ddl') || (caps.has('maintenance') && has('maintenance')) ? ['operation'] : []
  switch (level) {
    case 'server':
      return [
        ...(caps.has('status') && has('status') ? ['status'] : []),
        ...(caps.has('activity') && has('activity') ? ['engine-activity'] : []),
        ...(caps.has('accounts') && has('accounts') ? ['rights'] : []),
        ...(caps.has('settings') && has('settings') ? ['engine-settings'] : []),
        ...(caps.has('replication') && has('replication') ? ['replication'] : []),
        ...(caps.has('export.globals') && has('nativeDump') ? ['export'] : []),
      ]
    case 'database':
      return [
        ...transfer,
        ...operations,
        ...privileges,
        ...(caps.has('objects.extension') && has('ddl') ? ['engine-extensions'] : []),
        ...compare,
      ]
    case 'schema':
      return [...transfer, ...operations, ...privileges, ...compare]
    case 'table':
      return [
        ...(caps.has('export.bulk') || caps.has('export.nativeDump') ? ['export'] : []),
        ...(caps.has('import.bulk') ? ['import'] : []),
        ...privileges,
        ...operations,
      ]
  }
}
