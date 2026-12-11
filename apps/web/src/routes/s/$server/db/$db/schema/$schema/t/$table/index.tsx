import { createFileRoute } from '@tanstack/react-router'
import { ContainerStructurePage } from '../../../../../../../../../features/engine/ContainerStructurePage.tsx'

/** `/s/:s/db/:db/schema/:schema/t/:table` shows the table's structure. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/t/$table/')({
  component: ContainerStructurePage,
})
