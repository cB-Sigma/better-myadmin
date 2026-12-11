import { createFileRoute } from '@tanstack/react-router'
import { NotFound } from '../../../../../../../../../features/shell/NotFound'

/** Any URL of a table in a schema that matches no built page. */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema/t/$table/$')({ component: NotFound })
