import { engineConformance } from '@bettermyadmin/engine-api/conformance'
import { conformanceTarget, named } from './support.ts'

/**
 * The engine boundary's conformance suite against this engine
 * (docs/architecture/18-multi-engine.md#testing): the same file of expectations every engine runs.
 */
engineConformance('mysql', async () => conformanceTarget(named('conformance')))
