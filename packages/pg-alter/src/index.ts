/**
 * Creating, altering and dropping PostgreSQL objects (15 to 19) as a plan: ordered statements, each
 * with what it costs to run. `align` then `plan` for two snapshots; `planOnServer` against a live
 * database; `apply` to run a plan.
 */
export type { ColumnRename, Plan, PlanOptions, PlannedStatement, Safety } from './types.ts'
export { align, objectIdentity, type ObjectRename } from './align.ts'
export { plan, dropStatement, commentTarget, target } from './plan.ts'
export { planOnServer, type ServerPlanOptions } from './server.ts'
export { apply, type ApplyReport } from './apply.ts'
export { describeObject } from './context.ts'
export { keepsStorage } from './table.ts'
export { mappingName, optionChanges } from './foreign.ts'
export {
  dependentsOf,
  planCreate,
  planDrop,
  planRefresh,
  planReindex,
  planSecurityLabel,
  planTruncate,
  type DropOptions,
  type RefreshOptions,
  type ReindexOptions,
  type TruncateOptions,
} from './operations.ts'
