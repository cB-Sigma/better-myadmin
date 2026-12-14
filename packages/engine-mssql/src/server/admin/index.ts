/**
 * The administration ports of the SQL Server engine. Each is typed more closely than the neutral
 * port it implements.
 */
import type { FeaturePorts } from '@bettermyadmin/engine-api/server'
import { createMssqlActivityPort } from './activity.ts'
import { createMssqlMaintenancePort } from './maintenance.ts'
import { createMssqlSettingsPort } from './settings.ts'
import { createMssqlStatusPort } from './status.ts'

export function createMssqlAdminPorts(): Pick<
  FeaturePorts,
  'activity' | 'settings' | 'status' | 'maintenance'
> {
  return {
    activity: createMssqlActivityPort(),
    settings: createMssqlSettingsPort(),
    status: createMssqlStatusPort(),
    maintenance: createMssqlMaintenancePort(),
  }
}

export const MSSQL_ADMIN_PORT_KEYS = ['activity', 'settings', 'status', 'maintenance'] as const
