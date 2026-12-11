import { createFileRoute } from '@tanstack/react-router'
import { NotFound } from '../../../../../../../features/shell/NotFound'

/** `/s/:s/db/:db/schema/:schema`: the shell shows the schema's objects on a server that has schemas; on any other server this address is no page. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/')({ component: NotFound })
