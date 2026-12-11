import { createFileRoute } from '@tanstack/react-router'
import { SchemaScopeLayout } from '../../../../../../../features/shell/layout/ScopeLayouts.tsx'

/**
 * Schema scope layout, for a server whose engine has a schema level between a database and its
 * objects (docs/architecture/18-multi-engine.md#contracts-paths-and-pages). The scope is fetched
 * by the layout once the engine is known: on any other server this address is no page.
 */
export const Route = createFileRoute('/s/$server/db/$db/schema/$schema')({ component: SchemaScopeLayout })
