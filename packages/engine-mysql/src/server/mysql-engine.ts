import { type CapabilitySet, type EngineError, capabilitySet } from '@bettermyadmin/engine-api'
import {
  type Connector,
  type Engine,
  type FeatureKey,
  type Session,
  capabilitiesWithPorts,
  defineEngine,
} from '@bettermyadmin/engine-api/server'
import { mysqlDescriptor } from '../descriptor/index.ts'
import { MysqlEngineError } from '../language/engine-error.ts'
import { mysqlSqlLanguagePort } from '../language/port.ts'
import { createMysqlTypeCatalog } from '../language/types.ts'
import { mysqlCapabilities } from './capabilities.ts'
import { createMysqlCatalog } from './catalog.ts'
import { createMysqlDataPort } from './data.ts'
import { createMysqlDefinitionsPort } from './definitions.ts'
import {
  type MysqlLoginProvisionerOptions,
  MysqlProvisionStatementError,
  createMysqlLoginProvisioner,
} from './provision.ts'

export interface MysqlEngineOptions {
  /**
   * The capabilities whose feature port this engine does not have yet (accounts, activity,
   * settings, status, replication, maintenance, the dump, DDL) are served by the application's
   * MySQL pages: keep them on. Without it (the default) a capability is on only when its port
   * exists, as the engine boundary asks.
   */
  pageServices?: boolean
  provisioning?: MysqlLoginProvisionerOptions
}

/** The feature ports this build has. */
const PORTS: ReadonlySet<FeatureKey> = new Set([
  'queryLanguage',
  'sqlLanguage',
  'definitions',
  'provisioning',
])

/** The connector with the engine's own errors added to what it can put in neutral form. */
function withEngineErrors(connector: Connector): Connector {
  return {
    probe: (server, creds) => connector.probe(server, creds),
    open: (req) => connector.open(req),
    openDedicated: (req) => connector.openDedicated(req),
    cancel: (req, target) => connector.cancel(req, target),
    dropLogin: (loginKey) => connector.dropLogin(loginKey),
    closeAll: () => connector.closeAll(),
    normaliseError(e: unknown): EngineError | null {
      if (e instanceof MysqlEngineError || e instanceof MysqlProvisionStatementError) return e.engineError
      return connector.normaliseError(e)
    },
  }
}

/**
 * The MySQL-family engine as a whole `Engine` (docs/architecture/18-multi-engine.md#the-engine-boundary):
 * the mandatory core over `information_schema` and the connection layer, with the `sqlLanguage`,
 * `definitions` and `provisioning` ports. `connector` is the connection layer's (`MysqlConnector` over the
 * application's pools).
 *
 * The application still resolves its MySQL servers to `mysqlEngineCore` and reads tables through
 * its own page services; this object is what they move behind.
 */
export function createMysqlEngine(connector: Connector, opts: MysqlEngineOptions = {}): Engine {
  return defineEngine({
    descriptor: mysqlDescriptor,
    connector: withEngineErrors(connector),
    catalog: createMysqlCatalog(),
    data: createMysqlDataPort(),
    types: createMysqlTypeCatalog(),
    capabilities: async (session: Session): Promise<CapabilitySet> => {
      // `structure.definitions` is this object's: the MySQL pages have their own SHOW CREATE and read
      // no such key, so the capabilities of the application's page services stay what they were
      const all = capabilitySet([...mysqlCapabilities(session.identity).toJSON(), 'structure.definitions'])
      if (opts.pageServices === true) return all
      return capabilitySet(capabilitiesWithPorts(all.toJSON(), (port) => PORTS.has(port)))
    },
    features: {
      sqlLanguage: mysqlSqlLanguagePort(),
      definitions: createMysqlDefinitionsPort(),
      provisioning: createMysqlLoginProvisioner(opts.provisioning),
    },
  })
}
