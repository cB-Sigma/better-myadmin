import { useParams } from '@tanstack/react-router'
import { Suspense, lazy } from 'react'
import { DragDropImport } from '../import/DragDropImport'
import { NavigationPanel } from '../navigation/NavigationPanel'
import { ShellLayout } from './layout/ShellLayout.tsx'
import { useNeutralServer } from './scope.ts'

// the SQL console is a deferred chunk (docs/architecture/08-performance-and-snappiness.md)
const Console = lazy(() => import('../console/Console'))

/**
 * Server scope layout route component: the shell layout with the navigation panel (navigation
 * feature) in its `nav` slot and the SQL console (console feature) in its `console` slot.
 */
export function ServerShell() {
  const { server } = useParams({ from: '/s/$server' })
  // the console drawer and the drop-to-import target belong to the pages ported from phpMyAdmin
  const neutral = useNeutralServer(server)
  if (neutral) return <ShellLayout server={server} nav={<NavigationPanel server={server} />} />
  return (
    <>
      <ShellLayout
        server={server}
        nav={<NavigationPanel server={server} />}
        console={
          <Suspense fallback={null}>
            <Console server={server} />
          </Suspense>
        }
      />
      <DragDropImport server={server} />
    </>
  )
}
