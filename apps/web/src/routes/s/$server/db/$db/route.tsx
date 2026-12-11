import { createFileRoute } from '@tanstack/react-router'
import { DatabaseScopeLayout } from '../../../../../features/shell/layout/ScopeLayouts.tsx'
import { databaseScopeQuery, isNeutralServer } from '../../../../../features/shell/scope.ts'
import { api } from '../../../../../lib/api'
import { qk } from '../../../../../lib/queryKeys'

/** Database scope layout: tab bar of Menu::getDbTabs above the database pages. */
export const Route = createFileRoute('/s/$server/db/$db')({
  loader: ({ context, params }) => {
    const qc = context.queryClient
    const prefetch = () => {
      // a server of the neutral pages has neither this scope nor suggested relations
      if (isNeutralServer(qc, params.server)) return
      // tabs render complete on scope entry (preloading policy); errors show in the layout
      void qc.prefetchQuery(databaseScopeQuery(params.server, params.db))
      // a database was opened: its old suggested relations are refreshed in the background (X66);
      // once an hour per database at most, and nothing waits for the answer
      void qc.prefetchQuery({
        queryKey: qk.suggestTouch({ server: params.server, db: params.db }),
        queryFn: () =>
          api
            .relationSuggestionsTouch({ server: params.server, db: params.db })
            .catch(() => ({ started: false })),
        staleTime: 60 * 60 * 1000,
      })
    }
    // which pages serve the server is in the server list: known at once after a login, and on a
    // page load as soon as the session's state has arrived (the request the shell makes anyway)
    if (qc.getQueryData(qk.auth) !== undefined) prefetch()
    else
      void qc
        .ensureQueryData({ queryKey: qk.auth, queryFn: api.authState, staleTime: Number.POSITIVE_INFINITY })
        .then(prefetch, prefetch)
  },
  component: DatabaseScopeLayout,
})
