import { type SearchSchemaInput, createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { DatabasesPage } from '../../../features/server/DatabasesPage'
import { isNeutralAddress } from '../../../lib/engine/neutralServers.ts'
import { AdminPage } from '../../../lib/mobileAdmin'
import { qs } from '../../../lib/search'

const Search = z.object({
  statistics: qs.flag(),
  pos: qs.intOr(0, 0),
  sort_by: qs.strOr(''),
  sort_order: qs.strOr(''),
})

/** pma: /server/databases */
export const Route = createFileRoute('/s/$server/databases')({
  // The list of a server of the engine-neutral pages is another page at this address: it has none
  // of these parameters, so none is written into its address. Every other server: as it always was.
  validateSearch: (raw: z.input<typeof Search> & SearchSchemaInput): z.output<typeof Search> =>
    isNeutralAddress(window.location.pathname) ? ({} as z.output<typeof Search>) : Search.parse(raw),
  component: function Databases() {
    const { server } = Route.useParams()
    const search = Route.useSearch()
    const navigate = Route.useNavigate()
    return (
      <AdminPage>
        <DatabasesPage
          server={server}
          search={search}
          onSearch={(s) => void navigate({ search: (p) => ({ ...p, ...s }) })}
        />
      </AdminPage>
    )
  },
})
