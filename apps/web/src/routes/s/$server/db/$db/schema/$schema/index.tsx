import { createFileRoute } from '@tanstack/react-router'
import { ObjectListPage } from '../../../../../../../features/engine/ObjectListPage.tsx'

/** `/s/:s/db/:db/schema/:schema` shows what is in the schema. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/')({ component: ObjectListPage })
