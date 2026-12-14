/**
 * The administration ports of the SQL Server engine. Each is typed more closely than the neutral
 * port it implements.
 */
import type { FeaturePorts } from '@bettermyadmin/engine-api/server'
import { createMssqlAccountsPort } from './accounts.ts'
import { createMssqlActivityPort } from './activity.ts'
import { createMssqlExplainPort } from './explain.ts'
import { createMssqlMaintenancePort } from './maintenance.ts'
import { createMssqlSettingsPort } from './settings.ts'
import { createMssqlStatusPort } from './status.ts'

export function createMssqlAdminPorts(): Pick<
  FeaturePorts,
  'accounts' | 'activity' | 'settings' | 'status' | 'maintenance' | 'explain'
> {
  return {
    accounts: createMssqlAccountsPort(),
    activity: createMssqlActivityPort(),
    settings: createMssqlSettingsPort(),
    status: createMssqlStatusPort(),
    maintenance: createMssqlMaintenancePort(),
    explain: createMssqlExplainPort(),
  }
}

export const MSSQL_ADMIN_PORT_KEYS = [
  'accounts',
  'activity',
  'settings',
  'status',
  'maintenance',
  'explain',
] as const
