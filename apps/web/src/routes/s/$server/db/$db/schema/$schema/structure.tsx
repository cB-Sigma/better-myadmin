import { createFileRoute } from '@tanstack/react-router'
import { ObjectListPage } from '../../../../../../../features/engine/ObjectListPage.tsx'

/** The Structure tab of a schema: its objects, as the engine's catalog lists them. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/structure')({
  component: ObjectListPage,
})
