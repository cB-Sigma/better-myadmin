import type { CapabilitySet } from './capabilities.ts'
import { type EngineDescriptor, descriptorIssues } from './descriptor.ts'
import type { EngineId } from './errors.ts'
import { FEATURE_KEYS, type FeatureKey, type FeaturePorts } from './features.ts'
import type { Catalog, Connector, DataPort, Session, TypeCatalog } from './ports.ts'

/** Resolved once per configured server. Stateless: connections are sessions passed to each call. */
export interface Engine {
  readonly id: EngineId
  readonly descriptor: EngineDescriptor
  readonly connector: Connector
  readonly catalog: Catalog
  readonly data: DataPort
  readonly types: TypeCatalog
  /** Connection scope: flavour, version and the user's privileges decide. */
  capabilities(session: Session): Promise<CapabilitySet>
  /** An optional port, or null when this engine does not have the feature at all. */
  feature<K extends FeatureKey>(key: K): FeaturePorts[K] | null
}

/** What an engine package hands to `defineEngine`: the core, and the optional ports it has. */
export interface EngineSpec {
  descriptor: EngineDescriptor
  connector: Connector
  catalog: Catalog
  data: DataPort
  types: TypeCatalog
  capabilities(session: Session): Promise<CapabilitySet>
  features?: { readonly [K in FeatureKey]?: FeaturePorts[K] }
}

/** Builds the engine object of a package. Throws when the descriptor is malformed or a feature key is unknown. */
export function defineEngine(spec: EngineSpec): Engine {
  const issues = descriptorIssues(spec.descriptor)
  const features: Partial<Record<string, unknown>> = { ...(spec.features ?? {}) }
  for (const key of Object.keys(features)) {
    if (!(FEATURE_KEYS as readonly string[]).includes(key)) issues.push(`unknown feature port "${key}"`)
    else if (features[key] === undefined || features[key] === null) delete features[key]
  }
  if (issues.length > 0) throw new Error(`Engine "${spec.descriptor.id}": ${issues.join('; ')}`)
  return Object.freeze({
    id: spec.descriptor.id,
    descriptor: spec.descriptor,
    connector: spec.connector,
    catalog: spec.catalog,
    data: spec.data,
    types: spec.types,
    capabilities: (session: Session) => spec.capabilities(session),
    feature: <K extends FeatureKey>(key: K): FeaturePorts[K] | null => {
      if (!(FEATURE_KEYS as readonly string[]).includes(key)) throw new Error(`Unknown feature port "${key}"`)
      // an SQL language port is the engine's query language port
      const at = key === 'queryLanguage' && features[key] === undefined ? 'sqlLanguage' : key
      return (features[at] as FeaturePorts[K] | undefined) ?? null
    },
  })
}

export interface EngineRegistry {
  register(engine: Engine): void
  /** The engine of an id; throws for an id that is not registered. */
  get(id: EngineId): Engine
  has(id: EngineId): boolean
  ids(): EngineId[]
}

/** The map from `Servers[i].engine` to an engine object: the one selection point of an application. */
export function createEngineRegistry(engines: readonly Engine[] = []): EngineRegistry {
  const byId = new Map<EngineId, Engine>()
  const registry: EngineRegistry = {
    register(engine) {
      if (byId.has(engine.id)) throw new Error(`Engine "${engine.id}" is registered twice`)
      byId.set(engine.id, engine)
    },
    get(id) {
      const engine = byId.get(id)
      if (engine === undefined)
        throw new Error(`No engine "${id}" (registered: ${[...byId.keys()].join(', ') || 'none'})`)
      return engine
    },
    has: (id) => byId.has(id),
    ids: () => [...byId.keys()],
  }
  for (const engine of engines) registry.register(engine)
  return registry
}
