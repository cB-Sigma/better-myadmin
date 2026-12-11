import { createFileRoute } from '@tanstack/react-router'
import { TableScopeLayout } from '../../../../../../../../../features/shell/layout/ScopeLayouts.tsx'

/** Table scope layout below a schema: the same tab bar and pages as `/s/:s/db/:db/t/:table`. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/t/$table')({
  component: TableScopeLayout,
})
