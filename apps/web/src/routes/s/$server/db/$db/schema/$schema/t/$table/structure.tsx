import { createFileRoute } from '@tanstack/react-router'
import { ContainerStructurePage } from '../../../../../../../../../features/engine/ContainerStructurePage.tsx'

/** The Structure tab of a table in a schema: fields, keys, indexes and references. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/t/$table/structure')({
  component: ContainerStructurePage,
})
