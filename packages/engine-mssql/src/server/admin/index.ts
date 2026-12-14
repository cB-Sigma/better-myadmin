/**
 * The administration ports of the SQL Server engine. Each is typed more closely than the neutral
 * port it implements.
 */
import type { FeaturePorts } from '@bettermyadmin/engine-api/server'
import { createMssqlActivityPort } from './activity.ts'
import { createMssqlSettingsPort } from './settings.ts'

export function createMssqlAdminPorts(): Pick<FeaturePorts, 'activity' | 'settings'> {
  return {
    activity: createMssqlActivityPort(),
    settings: createMssqlSettingsPort(),
  }
}

export const MSSQL_ADMIN_PORT_KEYS = ['activity', 'settings'] as const
