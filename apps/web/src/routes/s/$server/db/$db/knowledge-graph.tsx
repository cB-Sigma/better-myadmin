import { createFileRoute } from '@tanstack/react-router'
import { KnowledgeGraphPage } from '../../../../../features/database/knowledge-graph/KnowledgeGraphPage'
import { AdminPage } from '../../../../../lib/mobileAdmin'

/** pma: none — the BetterMyAdmin-only knowledge graph export (X66) next to the Diagram */
export const Route = createFileRoute('/s/$server/db/$db/knowledge-graph')({
  component: function Page() {
    const { server, db } = Route.useParams()
    return (
      <AdminPage>
        <KnowledgeGraphPage key={db} server={server} db={db} />
      </AdminPage>
    )
  },
})
