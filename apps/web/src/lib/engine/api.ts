import type {
  EngineBrowseRequest,
  EngineBrowseResponse,
  EngineCancelResponse,
  EngineChangesPreview,
  EngineChangesRequest,
  EngineChangesResponse,
  EngineCountRequest,
  EngineDefinitionResponse,
  EngineExecuteRequest,
  EngineExecuteResponse,
  EngineKeepAliveResponse,
  EngineRecordResponse,
  EngineReferencesResponse,
  EngineReplacePreview,
  EngineReplaceRequest,
  EngineReplaceResponse,
  EngineScope,
  EngineSpatialDisplayResponse,
  EngineTreeResponse,
  EngineTypesResponse,
} from '@bettermyadmin/contracts'
import {
  type CompletionSchema,
  type ContainerDescription,
  type Count,
  type InsertForm,
  type ObjectRef,
  type TreeNode,
  type TypeInfo,
  refDatabase,
  refLeaf,
  refSchema,
} from '@bettermyadmin/engine-api'
import { call } from '../api.ts'

/**
 * The engine-neutral API (packages/contracts/src/engine.ts,
 * docs/architecture/05-api-reference.md#engine-neutral-api-experimental): what the pages of a
 * server that is not served by the phpMyAdmin-ported MySQL pages call. The answers are the engine
 * ports' own shapes (`TreeNode`, `ContainerDescription`, …), plain JSON by design.
 */

const enc = encodeURIComponent

/** `/servers/1[/databases/shop[/schemas/public]]`: the namespace part of a ref. */
export function nsPath(ref: ObjectRef): string {
  let path = `/servers/${ref.server}`
  const db = refDatabase(ref)
  if (db !== null) {
    path += `/databases/${enc(db)}`
    const schema = refSchema(ref)
    if (schema !== null) path += `/schemas/${enc(schema)}`
  }
  return path
}

/**
 * The API path of a record container: its namespace, then `<kind>s/<name>` (`tables/orders`,
 * `views/v`, `matviews/m`, `foreign-tables/f`). The kind is the last segment's own.
 */
export function containerPath(ref: ObjectRef): string {
  const leaf = refLeaf(ref)
  if (leaf === null) throw new Error('a record container has a name')
  return `${nsPath(ref)}/${enc(leaf.kind)}s/${enc(leaf.name)}`
}

/** A reference in a query string: the JSON of its path. */
const refParam = (ref: ObjectRef): string => JSON.stringify(ref.path)

function query(params: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') p.set(k, String(v))
  const qs = p.toString()
  return qs === '' ? '' : `?${qs}`
}

export interface TreeChildrenQuery {
  /** One heading per kind where the children are of several kinds, each with its count. */
  grouped?: boolean
  kinds?: readonly string[]
  search?: string
  pos?: number
  limit?: number
}

/** A page of a node's children with what the paging says about the whole list. */
export interface TreeChildrenPage {
  nodes: TreeNode[]
  /** How many children there are in all (each node carries it); null when the engine cannot say. */
  total: number | null
}

export function treeChildrenPath(parent: ObjectRef, q: TreeChildrenQuery = {}): string {
  return `/servers/${parent.server}/tree${query({
    parent: parent.path.length > 0 ? refParam(parent) : undefined,
    kinds: q.kinds !== undefined && q.kinds.length > 0 ? q.kinds.join(',') : undefined,
    grouped: q.grouped === true ? '1' : undefined,
    search: q.search,
    pos: q.pos !== undefined && q.pos > 0 ? q.pos : undefined,
    limit: q.limit,
  })}`
}

export interface DefinitionOptions {
  owner?: boolean
  privileges?: boolean
  comments?: boolean
  ifNotExists?: boolean
  drop?: boolean
}
const definitionQuery = (o: DefinitionOptions, extra: Record<string, string> = {}) =>
  query({
    ...extra,
    ...Object.fromEntries(
      Object.entries(o)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, v ? '1' : '0']),
    ),
  })

export const engineApi = {
  /** GET scope?ref=: a database, a schema or a record container as a page scope (tabs, features, facts). */
  scope: (ref: ObjectRef, signal?: AbortSignal) =>
    call<EngineScope>(
      'GET',
      `/servers/${ref.server}/scope${query({ ref: refParam(ref) })}`,
      undefined,
      signal,
    ),
  /** GET tree: the children of a node; of the server when `parent` has no path. */
  async treeChildren(parent: ObjectRef, q: TreeChildrenQuery = {}): Promise<TreeChildrenPage> {
    const r = await call<EngineTreeResponse>('GET', treeChildrenPath(parent, q))
    // an empty page says nothing of the total: nothing more is assumed
    const total = r.nodes[0]?.page?.total
    return { nodes: r.nodes, total: total === undefined ? r.nodes.length : total }
  },
  /** GET search: objects whose name contains `text` below `scope`. */
  search: (scope: ObjectRef, text: string, opts: { kinds?: readonly string[]; limit?: number } = {}) =>
    call<EngineTreeResponse>(
      'GET',
      `/servers/${scope.server}/search${query({
        scope: scope.path.length > 0 ? refParam(scope) : undefined,
        text,
        kinds: opts.kinds?.join(','),
        limit: opts.limit,
      })}`,
    ),
  /** With `tab`: read on that console tab's session when it holds one, so its own objects are listed. */
  completion: (ns: ObjectRef, tab?: string) =>
    call<CompletionSchema>('GET', `${nsPath(ns)}/completion${tab !== undefined ? query({ tab }) : ''}`),
  types: (ns: ObjectRef) => call<EngineTypesResponse>('GET', `${nsPath(ns)}/types`),
  typeInfo: (ns: ObjectRef, nativeType: string) =>
    call<TypeInfo>('GET', `${nsPath(ns)}/types/describe${query({ type: nativeType })}`),
  /**
   * POST …/spatial/display: spatial values prepared for a map (reprojected, curves approximated,
   * two dimensions). Reads only; what is stored is not changed.
   */
  spatialDisplay: (ns: ObjectRef, values: readonly (string | null)[]) =>
    call<EngineSpatialDisplayResponse>(
      'POST',
      `${nsPath({ server: ns.server, path: ns.path.slice(0, 1) })}/spatial/display`,
      { values },
    ),
  /** POST references: the references of several containers; null for one that cannot be described. */
  references: (server: number, containers: readonly ObjectRef[]) =>
    call<EngineReferencesResponse>('POST', `/servers/${server}/references`, {
      containers: containers.map((ref) => ref.path),
    }),
  /** GET …/<kind>s/:name: fields, keys, indexes, references and conditions of a record container. */
  describe: (container: ObjectRef) => call<ContainerDescription>('GET', containerPath(container)),
  browse: (container: ObjectRef, req: EngineBrowseRequest, signal?: AbortSignal) =>
    call<EngineBrowseResponse>('POST', `${containerPath(container)}/browse`, req, signal),
  count: (container: ObjectRef, req: EngineCountRequest) =>
    call<Count>('POST', `${containerPath(container)}/count`, req),
  record: (container: ObjectRef, id: string) =>
    call<EngineRecordResponse>('POST', `${containerPath(container)}/record`, { id }),
  insertForm: (container: ObjectRef) => call<InsertForm>('GET', `${containerPath(container)}/insert-form`),
  previewChanges: (container: ObjectRef, req: EngineChangesRequest) =>
    call<EngineChangesPreview>('POST', `${containerPath(container)}/changes/preview`, req),
  applyChanges: (container: ObjectRef, req: EngineChangesRequest) =>
    call<EngineChangesResponse>('POST', `${containerPath(container)}/changes`, req),
  /** POST …/replace/preview: what a find and replace in one text field would change (`edit.findReplace`). */
  replacePreview: (container: ObjectRef, req: EngineReplaceRequest) =>
    call<EngineReplacePreview>('POST', `${containerPath(container)}/replace/preview`, req),
  replace: (container: ObjectRef, req: EngineReplaceRequest) =>
    call<EngineReplaceResponse>('POST', `${containerPath(container)}/replace`, req),
  /** The statements that recreate a record container. */
  containerDefinition: (container: ObjectRef, o: DefinitionOptions = {}) =>
    call<EngineDefinitionResponse>('GET', `${containerPath(container)}/definition${definitionQuery(o)}`),
  /** The statements that recreate a database or a schema with what is in it. */
  namespaceDefinition: (ns: ObjectRef, o: DefinitionOptions = {}) =>
    call<EngineDefinitionResponse>('GET', `${nsPath(ns)}/definition${definitionQuery(o)}`),
  /** The statements that recreate any object the catalog names (a sequence, a function). */
  objectDefinition: (ref: ObjectRef, o: DefinitionOptions = {}) =>
    call<EngineDefinitionResponse>(
      'GET',
      `/servers/${ref.server}/definition${definitionQuery(o, { ref: refParam(ref) })}`,
    ),
  /** POST …/execute: a script in the namespace of `ns` (the server's, a database's, a schema's). */
  execute: (ns: ObjectRef, req: EngineExecuteRequest, signal?: AbortSignal) =>
    call<EngineExecuteResponse>('POST', `${nsPath(ns)}/execute`, req, signal),
  cancel: (server: number, target: { tab?: string; runId?: string }) =>
    call<EngineCancelResponse>('POST', `/servers/${server}/execute/cancel`, target),
  /** POST execute/keep-alive: counts as use of the tab's session; opens none. */
  keepAlive: (server: number, tab: string, signal?: AbortSignal) =>
    call<EngineKeepAliveResponse>('POST', `/servers/${server}/execute/keep-alive`, { tab }, signal),
  closeTab: (server: number, tab: string) =>
    call<{ ok: true }>('POST', `/servers/${server}/execute/close`, { tab }),
}
