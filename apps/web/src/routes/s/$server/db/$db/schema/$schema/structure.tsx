import { createFileRoute } from '@tanstack/react-router'
import { NotFound } from '../../../../../../../features/shell/NotFound'

/** The Structure tab of a schema, shown by the shell on a server that has schemas; no page on any other. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/structure')({ component: NotFound })
