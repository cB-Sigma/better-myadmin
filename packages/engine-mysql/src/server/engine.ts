import type { CapabilitySet, EngineDescriptor } from '@bettermyadmin/engine-api'
import type { Connector, Engine, Session } from '@bettermyadmin/engine-api/server'
import { mysqlDescriptor } from '../descriptor/index.ts'
import { mysqlCapabilities } from './capabilities.ts'

/**
 * The part of the MySQL engine that exists so far: identity, connections and capabilities. The
 * catalogue, the data port, the type catalogue and the feature ports join it as the page services
 * move behind them (docs/architecture/18-multi-engine.md#phases, phase 1); until then it is not a
 * whole `Engine`, and its type says so.
 */
export type MysqlEngineCore = Pick<Engine, 'id' | 'descriptor' | 'connector' | 'capabilities'>

/** `connector`: the application's connection layer, which holds the pools and the driver. */
export function mysqlEngineCore(connector: Connector): MysqlEngineCore {
  const descriptor: EngineDescriptor = mysqlDescriptor
  return Object.freeze({
    id: descriptor.id,
    descriptor,
    connector,
    capabilities: async (session: Session): Promise<CapabilitySet> => mysqlCapabilities(session.identity),
  })
}
