import type {
  DesignerPagesResponse,
  DesignerSavePageRequest,
  DesignerSavePageResponse,
  DesignerTable,
  EngineDesignerRelationRequest,
  EngineDesignerResponse,
  EngineStatements,
} from '@bettermyadmin/contracts'
import type { z } from 'zod'
import { call } from '../api.ts'

/**
 * The calls of the Designer of an engine-neutral server (packages/contracts/src/engine-designer.ts):
 * the tables and references of a database or of one schema of it, its saved pages, and a relation
 * as the statements it becomes.
 */

type Request = z.input<typeof EngineDesignerRelationRequest>
/** A relation change as the server takes it, without whether it is to be run. */
export type RelationAsk = Request extends infer R ? (R extends unknown ? Omit<R, 'apply'> : never) : never

const qs = (q: Record<string, string | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, v)
  const s = p.toString()
  return s === '' ? '' : `?${s}`
}

const base = (server: number, db: string): string =>
  `/servers/${server}/databases/${encodeURIComponent(db)}/designer`

export const designerApi = {
  load: (server: number, db: string, q: { page?: string; schema?: string }) =>
    call<EngineDesignerResponse>('GET', `${base(server, db)}${qs(q)}`),
  pages: (server: number, db: string) => call<DesignerPagesResponse>('GET', `${base(server, db)}/pages`),
  table: (server: number, db: string, owner: string, table: string) =>
    call<DesignerTable[]>('GET', `${base(server, db)}/table${qs({ db: owner, table })}`),
  /** The schemas of the database (`owner` ''), or the tables of one. */
  names: (server: number, db: string, owner: string) =>
    call<{ names: string[] }>('GET', `${base(server, db)}/names${qs({ owner })}`),
  savePage: (server: number, db: string, body: DesignerSavePageRequest) =>
    call<DesignerSavePageResponse>('POST', `${base(server, db)}/save-page`, body),
  deletePage: (server: number, db: string, selectedPage: string) =>
    call<{ success: boolean }>('POST', `${base(server, db)}/delete-page`, { selected_page: selectedPage }),
  setting: (server: number, db: string, index: string, value: string) =>
    call<{ success: boolean }>('POST', `${base(server, db)}/setting`, { index, value }),
  /** `apply` false: what would run, and nothing runs. */
  relation: (server: number, db: string, apply: boolean, ask: RelationAsk) =>
    call<EngineStatements>('POST', `${base(server, db)}/relation`, { ...ask, apply }),
}
