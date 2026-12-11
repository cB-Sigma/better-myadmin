import {
  type ChildrenRequest,
  type CompletionSchema,
  type ContainerDescription,
  type FieldPath,
  type ObjectRef,
  type TreeNode,
  refChild,
  refDatabase,
} from '@bettermyadmin/engine-api'
import type { Catalog, Session } from '@bettermyadmin/engine-api/server'
import { own } from './connector.ts'
import { CONTAINER_KINDS } from './descriptor.ts'
import type { Ejson } from './ejson.ts'
import { DocumentEngineError } from './errors.ts'
import { type SchemaOptions, collectionSchema } from './schema.ts'
import { repOf } from './types.ts'

const isObject = (v: unknown): v is Record<string, Ejson> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const matches = (name: string, search: string | undefined) =>
  search === undefined || search === '' || name.toLowerCase().includes(search.toLowerCase())

/** The database and collection a container reference names; a not-found error for any other shape. */
export function address(ref: ObjectRef): { db: string; coll: string; kind: string } {
  const [d, c] = ref.path
  if (d?.kind !== 'database' || c === undefined || !(CONTAINER_KINDS as readonly string[]).includes(c.kind)) {
    throw new DocumentEngineError('not-found', 'Not a collection')
  }
  return { db: d.name, coll: c.name, kind: c.kind }
}

async function databases(s: Session): Promise<string[]> {
  const res = await own(s).call<{ databases: { name: string }[] }>('listDatabases', {}, { listDatabases: 1 })
  return res.databases.map((d) => d.name).sort(byName)
}

async function collections(s: Session, db: string): Promise<{ name: string; kind: 'collection' | 'view' }[]> {
  const res = await own(s).call<{ collections: Record<string, Ejson>[] }>(
    'listCollections',
    { db },
    { listCollections: 1 },
  )
  return res.collections
    .map((c) => ({
      name: String(c.name),
      kind: c.type === 'view' ? ('view' as const) : ('collection' as const),
    }))
    .filter((c) => !c.name.startsWith('system.'))
    .sort((a, b) => byName(a.name, b.name))
}

const databaseNode = (server: number, name: string): TreeNode => ({
  ref: { server, path: [{ kind: 'database', name }] },
  kind: 'database',
  label: name,
  icon: 'database',
  hasChildren: true,
  features: ['create-child:collection', 'drop'],
})

const collectionNode = (parent: ObjectRef, c: { name: string; kind: string }): TreeNode => ({
  ref: refChild(parent, c.kind, c.name),
  kind: c.kind,
  label: c.name,
  icon: c.kind === 'view' ? 'view' : 'collection',
  hasChildren: c.kind === 'collection',
  features:
    c.kind === 'view' ? ['browse', 'drop'] : ['browse', 'insert', 'rename', 'drop', 'create-child:index'],
})

function paged(nodes: TreeNode[], req: ChildrenRequest): TreeNode[] {
  return nodes
    .slice(req.pos, req.pos + req.limit)
    .map((n) => ({ ...n, page: { pos: req.pos, total: nodes.length } }))
}

async function indexes(s: Session, db: string, coll: string) {
  const res = await own(s).call<{ indexes: Record<string, Ejson>[] }>(
    'listIndexes',
    { db, coll },
    { listIndexes: coll },
  )
  return res.indexes.map((ix) => {
    const key = isObject(ix.key) ? ix.key : {}
    const special = Object.values(key).find((v) => typeof v === 'string')
    const { v: _v, key: _key, name: _name, unique: _unique, ...native } = ix
    return {
      name: String(ix.name),
      unique: ix.unique === true || ix.name === '_id_',
      method: typeof special === 'string' ? special : null,
      // dot notation is the server's own: a name with a dot in it cannot be told from a nested field
      fields: Object.keys(key).map((k) => k.split('.') as FieldPath),
      native: { key, ...native } as Record<string, unknown>,
    }
  })
}

export function createCatalog(opts: SchemaOptions): Catalog {
  const wants = (req: { kinds?: readonly string[] }, kind: string) =>
    req.kinds === undefined || req.kinds.includes(kind)

  const catalog: Catalog = {
    async children(s, parent, req) {
      const server = s.server.index
      if (parent === null || parent.path.length === 0) {
        if (!wants(req, 'database')) return []
        const names = (await databases(s)).filter((n) => matches(n, req.search))
        return paged(
          names.map((n) => databaseNode(server, n)),
          req,
        )
      }
      const db = refDatabase(parent)
      if (db === null) return []
      if (parent.path.length === 1) {
        const list = (await collections(s, db)).filter(
          (c) => wants(req, c.kind) && matches(c.name, req.search),
        )
        return paged(
          list.map((c) => collectionNode(parent, c)),
          req,
        )
      }
      const leaf = parent.path[1]
      if (parent.path.length === 2 && leaf?.kind === 'collection') {
        if (!wants(req, 'index')) return []
        const list = (await indexes(s, db, leaf.name)).filter((ix) => matches(ix.name, req.search))
        return paged(
          list.map((ix) => ({
            ref: refChild(parent, 'index', ix.name),
            kind: 'index',
            label: ix.name,
            icon: 'index',
            hasChildren: false,
            features: ix.name === '_id_' ? [] : ['drop'],
            ...(ix.unique ? { badges: [{ text: 'unique' }] } : {}),
          })),
          req,
        )
      }
      return []
    },

    async exists(s, ref) {
      if (ref.path.length === 0) return true
      const db = ref.path[0]
      if (db?.kind !== 'database') return false
      if (ref.path.length === 1) return (await databases(s)).includes(db.name)
      const c = ref.path[1]
      if (c === undefined) return false
      if ((CONTAINER_KINDS as readonly string[]).includes(c.kind)) {
        const found = (await collections(s, db.name)).some((x) => x.name === c.name && x.kind === c.kind)
        if (ref.path.length === 2) return found
        const ix = ref.path[2]
        if (!found || ref.path.length !== 3 || ix?.kind !== 'index') return false
        return (await indexes(s, db.name, c.name)).some((x) => x.name === ix.name)
      }
      return false
    },

    async describe(s, ref): Promise<ContainerDescription> {
      const { db, coll, kind } = address(ref)
      const session = own(s)
      const schema = await collectionSchema(session, db, coll, opts)
      if (schema.kind !== kind) throw new DocumentEngineError('not-found', `No ${kind} "${coll}" in "${db}"`)
      const container: ObjectRef = { server: ref.server, path: ref.path.slice(0, 2) }
      const list = schema.kind === 'collection' ? await indexes(s, db, coll) : []
      const estimate =
        schema.kind === 'collection'
          ? await session.call<{ value: number }>('count', { db, coll, estimate: true }, { count: coll })
          : null
      return {
        ref: container,
        kind: schema.kind,
        provenance: schema.provenance,
        comment: null,
        fields: schema.fields.map((f) => ({
          path: f.path,
          nativeType: f.type,
          rep: repOf(f.type),
          nullable: f.nullable,
          default: null,
          generated: false,
          comment: f.comment,
          native: f.native,
        })),
        keys: list
          .filter((ix) => ix.unique && !(opts.hideSystemKey && ix.name === '_id_'))
          .map((ix) => ({ name: ix.name, primary: ix.name === '_id_', fields: ix.fields })),
        indexes: list,
        relations: [],
        referencedBy: [],
        checks:
          schema.validator === null
            ? []
            : [{ name: 'validator', expression: JSON.stringify(schema.validator) }],
        rowEstimate: estimate === null ? null : { value: estimate.value, quality: 'estimated' },
        features: schema.kind === 'view' ? ['browse'] : ['browse', 'insert', 'edit', 'delete'],
        native: { closed: schema.closed },
      }
    },

    async search(s, scope, req) {
      const text = req.text
      const out: TreeNode[] = []
      const dbs = scope.path.length === 0 ? await databases(s) : [refDatabase(scope) ?? '']
      for (const db of dbs) {
        if (out.length >= req.limit) break
        const parent: ObjectRef = { server: s.server.index, path: [{ kind: 'database', name: db }] }
        if (scope.path.length === 0 && wants(req, 'database') && matches(db, text))
          out.push(databaseNode(parent.server, db))
        for (const c of await collections(s, db)) {
          if (wants(req, c.kind) && matches(c.name, text)) out.push(collectionNode(parent, c))
        }
      }
      return out.slice(0, req.limit)
    },

    async completion(s, scope): Promise<CompletionSchema> {
      const db = refDatabase(scope)
      if (db === null) return { containers: [], words: [] }
      const containers: CompletionSchema['containers'] = []
      for (const c of await collections(s, db)) {
        const schema = await collectionSchema(own(s), db, c.name, opts)
        containers.push({
          ref: refChild({ server: s.server.index, path: [{ kind: 'database', name: db }] }, c.kind, c.name),
          kind: c.kind,
          // nested fields complete as the dotted paths a query document takes
          fields: schema.fields.map((f) => f.path.join('.')),
        })
      }
      return {
        containers,
        words: [
          'find',
          'aggregate',
          'filter',
          'pipeline',
          '$match',
          '$group',
          '$project',
          '$sort',
          '$limit',
          '$lookup',
          '$unwind',
        ],
      }
    },
  }
  return catalog
}
