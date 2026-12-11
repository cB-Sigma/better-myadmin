import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, createContext, useContext, useMemo } from 'react'
import { adminKey } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { queryLanguagesOf } from '../../../lib/engine/language.ts'
import { useServerScope } from '../../shell/scope.ts'

/** The language whose definitions the structured editors of `builders/` can take apart. */
const STRUCTURED_LANGUAGE = 'sql:postgresql'

/**
 * What the fields of an object's form need to know of where they are: the types the engine's type
 * catalogue offers there (suggested in a field of type `type`), and whether the object is being
 * created or altered (a record of a list shows its alter-only fields only then).
 */
interface FormContext {
  types: string[]
  mode: 'create' | 'alter'
  /** The kind of the object the form is of. */
  kind: string
  /** True where the definitions of the server are ones the structured editors read and write. */
  structured: boolean
  /** The container the object hangs on (the table of an index or constraint), when it has one. */
  container: ObjectRef | null
  /** The database of the object: where the tables a foreign key can point at are looked up. */
  database: ObjectRef | null
  /** The record of a list the form was opened for: the one of that name, or a new last one. */
  focus: FormFocus | null
  /** The name the statement of a new object writes (schema.name), once the form has a name. */
  newName: string | null
}
export interface FormFocus {
  list: string
  /** The name of the record to show; absent: the last one (just added). */
  name?: string
}
const Ctx = createContext<FormContext>({
  types: [],
  mode: 'create',
  kind: '',
  structured: false,
  container: null,
  database: null,
  focus: null,
  newName: null,
})

export const TYPE_LIST_ID = 'engine-type-names'
export const useTypeNames = (): string[] => useContext(Ctx).types
export const useFormMode = (): 'create' | 'alter' => useContext(Ctx).mode
export const useFormContext = (): FormContext => useContext(Ctx)

/** The namespace an object lives in: the database and schema parts of its reference. */
export const formNamespace = (ref: ObjectRef): ObjectRef => ({
  server: ref.server,
  path: ref.path.filter((p) => p.kind === 'database' || p.kind === 'schema'),
})

export function FormContextProvider({
  at,
  mode,
  kind = '',
  focus = null,
  newName = null,
  wantsTypes,
  children,
}: {
  /** Where the object is or will be: the object when altering, its parent when creating. */
  at: ObjectRef
  mode: 'create' | 'alter'
  kind?: string
  focus?: FormFocus | null
  newName?: string | null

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
  const scope = useServerScope(at.server)
  // the structured editors read and write definitions in this one language; others stay text
  const structured = queryLanguagesOf(scope.data)[0]?.id === STRUCTURED_LANGUAGE
  const value = useMemo<FormContext>(() => {
    const parent: ObjectRef = mode === 'create' ? at : { server: at.server, path: at.path.slice(0, -1) }
    const holds = refLeaf(parent)?.kind
    const db = at.path.find((p) => p.kind === 'database')
    return {
      types: [...new Set((types.data?.groups ?? []).flatMap((g) => g.types.map((x) => x.nativeType)))],
      mode,
      kind,
      structured,
      container: holds !== undefined && holds !== 'schema' && holds !== 'database' ? parent : null,
      database: db === undefined ? null : { server: at.server, path: [db] },
      focus,
      newName,
    }
  }, [types.data, mode, kind, structured, at, focus, newName])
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
