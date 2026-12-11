/**
 * Spike: a document engine (MongoDB through the bridge) written against the engine boundary of
 * docs/architecture/18-multi-engine.md, to find out where that boundary assumes a relational
 * database. Not a product: see docs/architecture/20-document-engine-spike.md.
 */
import { fileURLToPath } from 'node:url'
import { capabilitySet } from '@bettermyadmin/engine-api'
import { type Engine, defineEngine } from '@bettermyadmin/engine-api/server'
import { BridgeClient, type BridgeOptions } from './bridge-client.ts'
import { createCatalog } from './catalog.ts'
import { DocumentConnector } from './connector.ts'
import { type DataOptions, createDataPort } from './data.ts'
import { STATIC_CAPABILITIES, documentDescriptor } from './descriptor.ts'
import { type CommandLanguagePort, createCommandLanguage } from './language.ts'
import { createTypeCatalog } from './types.ts'

export interface DocumentEngineOptions extends Partial<DataOptions> {
  bridge?: Partial<BridgeOptions>
}

export interface DocumentEngine {
  engine: Engine
  /** Not reachable through `engine.feature()`: the API has no key for a language that is not SQL. */
  language: CommandLanguagePort
  bridge: BridgeClient
}

const DEFAULT_BRIDGE = fileURLToPath(new URL('../../bridge/bridge.mjs', import.meta.url))

export function createDocumentEngine(opts: DocumentEngineOptions = {}): DocumentEngine {
  const bridge = new BridgeClient({
    script: opts.bridge?.script ?? DEFAULT_BRIDGE,
    ...(opts.bridge?.node ? { node: opts.bridge.node } : {}),
  })
  const data: DataOptions = { shape: opts.shape ?? 'documents', hideSystemKey: opts.hideSystemKey ?? false }
  const engine = defineEngine({
    descriptor: documentDescriptor,
    connector: new DocumentConnector(bridge),
    catalog: createCatalog(data),
    data: createDataPort(data),
    types: createTypeCatalog(),
    // every login has the same: privileges are not probed in the spike
    capabilities: async () => capabilitySet(STATIC_CAPABILITIES),
  })
  return { engine, language: createCommandLanguage((s) => s.server.index), bridge }
}

export { BridgeClient, BridgeError } from './bridge-client.ts'
export { MONGO_JSON, documentDescriptor } from './descriptor.ts'
export * from './ejson.ts'
export { compileFilter } from './filter.ts'
export { parseRecordId, recordId } from './identity.ts'
export type { CommandLanguagePort } from './language.ts'
