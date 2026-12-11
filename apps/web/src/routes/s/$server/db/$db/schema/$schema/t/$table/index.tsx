import { createFileRoute } from '@tanstack/react-router'
import { NotFound } from '../../../../../../../../../features/shell/NotFound'

/** `/s/:s/db/:db/schema/:schema/t/:table`: shown by the shell on a server that has schemas; no page on any other. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/t/$table/')({ component: NotFound })
