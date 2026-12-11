import type { ObjectRef } from '@bettermyadmin/engine-api'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, createContext, useContext, useMemo } from 'react'
import { adminKey } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'

/**
 * What the fields of an object's form need to know of where they are: the types the engine's type
 * catalogue offers there (suggested in a field of type `type`), and whether the object is being
 * created or altered (a record of a list shows its alter-only fields only then).
 */
interface FormContext {
  types: string[]
  mode: 'create' | 'alter'
}
const Ctx = createContext<FormContext>({ types: [], mode: 'create' })

export const TYPE_LIST_ID = 'engine-type-names'
export const useTypeNames = (): string[] => useContext(Ctx).types
export const useFormMode = (): 'create' | 'alter' => useContext(Ctx).mode

/** The namespace an object lives in: the database and schema parts of its reference. */
export const formNamespace = (ref: ObjectRef): ObjectRef => ({
  server: ref.server,
  path: ref.path.filter((p) => p.kind === 'database' || p.kind === 'schema'),
})

export function FormContextProvider({
  at,
  mode,
  wantsTypes,
  children,
}: {
  /** Where the object is or will be. */
  at: ObjectRef
  mode: 'create' | 'alter'
  /** Only a form with a type field asks for the catalogue. */
  wantsTypes: boolean
  children: ReactNode
}) {
  const ns = useMemo(() => formNamespace(at), [at])
  const types = useQuery({
    queryKey: adminKey(at.server, 'type-names', ns),
    queryFn: () => engineApi.types(ns),
    enabled: wantsTypes && ns.path.length > 0,
    staleTime: 300_000,
  })
  const value = useMemo<FormContext>(
    () => ({
      types: [...new Set((types.data?.groups ?? []).flatMap((g) => g.types.map((x) => x.nativeType)))],
      mode,
    }),
    [types.data, mode],
  )
  return (
    <Ctx.Provider value={value}>
      {children}
      {value.types.length > 0 && (
        <datalist id={TYPE_LIST_ID}>
          {value.types.map((x) => (
            <option key={x} value={x} />
          ))}
        </datalist>
      )}
    </Ctx.Provider>
  )
}
