import { Alert, PmaIcon } from '@bettermyadmin/ui'
import { Outlet } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { ApiError } from '../../../lib/api.ts'
import { NotFound } from '../NotFound.tsx'
import { DatabaseTabBar, TableTabBar } from '../ScopeTabBars.tsx'
import { useDatabaseScope, useScopeParams, useServerScope, useTableScope } from '../scope.ts'

export function Sticky({ children }: { children: ReactNode }) {
  return (
    <div className="bma-tabbar sticky top-0 z-10 -mx-3 -mt-3 mb-3 border-b border-(--tab-border) bg-bg px-2 pt-1 print:hidden">
      {children}
    </div>
  )
}

function ScopeError({ error }: { error: unknown }) {
  const text = error instanceof ApiError || error instanceof Error ? error.message : String(error)
  return (
    <Alert variant="error">
      <PmaIcon name="s_error" /> {text}
    </Alert>
  )
}

/** `/s/:s/db/:db/*` — the database tab bar, unless a table is selected (the table layout renders its own). */
export function DatabaseScopeLayout() {
  const { server, db, table, schema } = useScopeParams()
  const scope = useDatabaseScope(server, db)
  // a table and a schema render their own tab bars
  if (table !== '' || schema !== '') return <Outlet />
  return (
    <>
      <Sticky>
        <DatabaseTabBar server={server} db={db} />
      </Sticky>
      {scope.isError ? <ScopeError error={scope.error} /> : <Outlet />}
    </>
  )
}

/**
 * `/s/:s/db/:db/schema/:schema/*` — the tab bar of a schema, on a server whose engine has a schema
 * level (docs/architecture/18-multi-engine.md#contracts-paths-and-pages). On any other server the
 * address is no page: the database layout above has drawn its tab bar, and this says so.
 */
export function SchemaScopeLayout() {
  const { server, db, table, schema } = useScopeParams()
  const scope = useDatabaseScope(server, db, schema === '' ? undefined : schema)
  // which it is shows once the server's engine is known
  const known = useServerScope(server).data !== undefined
  if (schema === '') return known ? <NotFound /> : null
  if (table !== '') return <Outlet />
  return (
    <>
      <Sticky>
        <DatabaseTabBar server={server} db={db} schema={schema} />
      </Sticky>
      {scope.isError ? <ScopeError error={scope.error} /> : <Outlet />}
    </>
  )
}

/** `/s/:s/db/:db/t/:table/*` and `/s/:s/db/:db/schema/:schema/t/:table/*` — the table tab bar. */
export function TableScopeLayout() {
  const { server, db, table, schema } = useScopeParams()
  const scope = useTableScope(server, db, table, schema === '' ? undefined : schema)
  return (
    <>
      <Sticky>
        <TableTabBar server={server} db={db} table={table} schema={schema} />
      </Sticky>
      {scope.isError ? <ScopeError error={scope.error} /> : <Outlet />}
    </>
  )
}
