import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Loading } from '@bettermyadmin/ui'
import { type ReactNode, Suspense, lazy } from 'react'
import type { TabLevel } from '../../shell/tabs.ts'
import { ADMIN_PATHS } from './tabs.ts'

/**
 * The administration, transfer and object pages of the engine-neutral shell: which page an
 * address below a level names. Every page is its own chunk, loaded when it is opened.
 */
const ActivityPage = lazy(() => import('./ActivityPage.tsx'))
const SettingsPage = lazy(() => import('./SettingsPage.tsx'))
const StatusPage = lazy(() => import('./StatusPage.tsx'))
const ReplicationPage = lazy(() => import('./ReplicationPage.tsx'))
const OperationsPage = lazy(() => import('./OperationsPage.tsx'))
const ExplainPage = lazy(() => import('./ExplainPage.tsx'))
const JobsPage = lazy(() => import('./JobsPage.tsx'))
const ObjectsPage = lazy(() =>
  import('../objects/ObjectActions.tsx').then((m) => ({ default: m.ObjectsPage })),
)
const LevelActionsLazy = lazy(() =>
  import('../objects/ObjectActions.tsx').then((m) => ({ default: m.LevelActions })),
)
const AccountsPage = lazy(() => import('../accounts/AccountsPage.tsx'))
const PrivilegesPage = lazy(() => import('../accounts/PrivilegesPage.tsx'))
const ExportPage = lazy(() => import('../transfer/ExportPage.tsx'))
const ImportPage = lazy(() => import('../transfer/ImportPage.tsx'))
const GlobalsExportPage = lazy(() => import('../transfer/GlobalsExportPage.tsx'))
const ComparePage = lazy(() => import('../compare/ComparePage.tsx'))
// what the application keeps about a server without a configuration storage
const CentralColumnsPage = lazy(() => import('../store/CentralColumnsPage.tsx'))
const TrackingPage = lazy(() => import('../store/TrackingPage.tsx'))
const TrackedTablesPage = lazy(() =>
  import('../store/TrackingPage.tsx').then((m) => ({ default: m.TrackedTablesPage })),
)
const NormalizePage = lazy(() => import('./NormalizePage.tsx'))

/**
 * The page of this module at `rest` below `target` (the server's root, a database, a schema or a
 * record container: its page address), or null when the address is not one of them.
 */
export function adminPage(
  level: TabLevel,
  target: ObjectRef,
  rest: string,
  /** A record container as the catalog names it (its real kind); `target` is its page address. */
  actual?: ObjectRef,
): ReactNode | null {
  const [first = '', ...more] = rest.split('/')
  if (!ADMIN_PATHS[level].includes(first)) return null
  const server = target.server
  let page: ReactNode = null
  if (level === 'server') {
    if (rest === 'activity') page = <ActivityPage server={server} />
    else if (rest === 'configuration') page = <SettingsPage server={server} />
    else if (rest === 'status') page = <StatusPage server={server} />
    else if (rest === 'replication') page = <ReplicationPage server={server} />
    else if (first === 'privileges') page = <AccountsPage server={server} rest={more.join('/')} />
    else if (rest === 'explain') page = <ExplainPage ns={target} />
    else if (rest === 'export') page = <GlobalsExportPage server={server} />
    else if (rest === 'jobs') page = <JobsPage scope={target} />
  } else {
    if (rest === 'operations') page = <OperationsPage target={target} actual={actual ?? target} />
    else if (rest === 'configuration' && level === 'database')
      page = <SettingsPage server={server} database={target} />
    else if (rest === 'privileges') page = <PrivilegesPage target={target} />
    else if (rest === 'normalize' && level === 'table') page = <NormalizePage table={actual ?? target} />
    else if (rest === 'export') page = <ExportPage target={target} />
    else if (rest === 'import') page = <ImportPage target={target} />
    else if (rest === 'explain' && level !== 'table') page = <ExplainPage ns={target} />
    else if (rest === 'compare' && level !== 'table') page = <ComparePage target={target} />
    else if (rest === 'extensions' && level === 'database')
      page = <ObjectsPage parent={target} kind="extension" icon="b_plugin" />
    else if (rest === 'jobs' && level === 'database') page = <JobsPage scope={target} />
    else if (rest === 'central-columns' && level === 'database') page = <CentralColumnsPage db={target} />
    else if (rest === 'tracking' && level === 'database') page = <TrackedTablesPage db={target} />
    else if (rest === 'tracking' && level === 'table') page = <TrackingPage actual={actual ?? target} />
  }
  if (first === 'objects' && more.length === 1 && more[0] !== '' && level !== 'table')
    page = <ObjectsPage parent={target} kind={more[0] ?? ''} />
  if (page === null) return null
  return <Suspense fallback={<Loading />}>{page}</Suspense>
}

/** The buttons a list page of a level gets above it: what can be created there. */
export function LevelActions({ parent }: { parent: ObjectRef }) {
  return (
    <Suspense fallback={null}>
      <LevelActionsLazy parent={parent} />
    </Suspense>
  )
}
