/**
 * The administration ports of the PostgreSQL engine: roles and privileges, activity, settings,
 * statistics, maintenance, query plans, (read only) replication and pg_cron's scheduled jobs. Each is typed more closely than
 * the neutral port it implements; the engine's own pages import the types from here.
 */
import type { FeaturePorts } from '@bettermyadmin/engine-api/server'
import { createAccountsPort } from './accounts.ts'
import { createActivityPort } from './activity.ts'
import { createExplainPort } from './explain.ts'
import { createJobsPort } from './jobs.ts'
import { createMaintenancePort } from './maintenance.ts'
import { createReplicationPort } from './replication.ts'
import { createSettingsPort } from './settings.ts'
import { createStatusPort } from './status.ts'

export function createAdminPorts(): Pick<
  FeaturePorts,
  'accounts' | 'activity' | 'settings' | 'status' | 'maintenance' | 'explain' | 'replication' | 'jobs'
> {
  return {
    accounts: createAccountsPort(),
    activity: createActivityPort(),
    settings: createSettingsPort(),
    status: createStatusPort(),
    maintenance: createMaintenancePort(),
    explain: createExplainPort(),
    replication: createReplicationPort(),
    jobs: createJobsPort(),
  }
}

export const ADMIN_PORT_KEYS = [
  'accounts',
  'activity',
  'settings',
  'status',
  'maintenance',
  'explain',
  'replication',
  'jobs',
] as const

export * from './accounts.ts'
export * from './acl.ts'
export * from './activity.ts'
export * from './explain.ts'
export * from './jobs.ts'
export * from './maintenance-sql.ts'
export * from './maintenance.ts'
export * from './replication.ts'
export * from './replication-actions.ts'
export * from './role-sql.ts'
export * from './settings.ts'
export * from './status.ts'
export type { AdminTable } from './run.ts'
