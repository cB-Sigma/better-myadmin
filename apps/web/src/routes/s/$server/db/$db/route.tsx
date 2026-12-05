import { createFileRoute } from '@tanstack/react-router'
import { DatabaseScopeLayout } from '../../../../../features/shell/layout/ScopeLayouts.tsx'
import { databaseScopeQuery } from '../../../../../features/shell/scope.ts'
import { api } from '../../../../../lib/api'
import { qk } from '../../../../../lib/queryKeys'

/** Database scope layout: tab bar of Menu::getDbTabs above the database pages. */
export const Route = createFileRoute('/s/$server/db/$db')({
  loader: ({ context, params }) => {
    // tabs render complete on scope entry (preloading policy); errors show in the layout
    void context.queryClient.prefetchQuery(databaseScopeQuery(params.server, params.db))
    // a database was opened: its old suggested relations are refreshed in the background (X66);
    // once an hour per database at most, and nothing waits for the answer
    void context.queryClient.prefetchQuery({
      queryKey: qk.suggestTouch({ server: params.server, db: params.db }),
      queryFn: () =>
        api
          .relationSuggestionsTouch({ server: params.server, db: params.db })
          .catch(() => ({ started: false })),
      staleTime: 60 * 60 * 1000,
    })
  },
  component: DatabaseScopeLayout,
})
