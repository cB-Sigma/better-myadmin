/**
 * The capability vocabulary (docs/architecture/18-multi-engine.md#capabilities).
 *
 * Closed and positive: a key that an engine does not declare is off, and asking for a key that is
 * not in this list throws. A key names a product feature, not a piece of syntax. A dotted key
 * implies every prefix of it that is itself a key (`query.explain.visual` implies `query.explain`,
 * `accounts.roles` implies `accounts`).
 */
export const CAPABILITIES = [
  // structure
  'schemas',
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.comments',
  'structure.definitions',
  'ddl.transactional',
  'ddl.preview',
  /** Two namespaces can be compared and the statements that close the difference written. */
  'structure.compare',
  /** A record container or a database can be copied: its structure, its records, or both (`DdlPort.copy`). */
  'structure.duplicate',
  /**
   * Every record of a record container can be removed at once, the container staying as it is
   * (`DdlPort.empty`, revision 6): shown before it runs, like every other change of the port.
   */
  'structure.empty',
  /** The normalization wizard: a repeating group or the fields a key decides move to a container of their own. */
  'structure.normalize',
  // queries
  /** A console exists, in whatever language; `query.sql`: the language is SQL. */
  'query.native',
  'query.sql',
  'query.multi',
  'query.cancel',
  'query.explain',
  'query.explain.visual',
  /**
   * A plan can be taken of a statement that really ran, with what happened beside what was planned
   * (`ExplainRequest.analyze`). Without it the engine plans and never runs the statement.
   */
  'query.explain.analyze',
  'query.profiling',
  'query.format',
  'query.lint',
  'query.session',
  'query.transactionStatus',
  /**
   * A unit of a script can yield several results and messages whose order matters (a T-SQL batch:
   * result sets, row counts, PRINT, errors after which it goes on). The console keeps every result
   * and the messages in the order they came, instead of the last result and the notices.
   */
  'query.messages',
  /**
   * A statement can be run so that the server itself refuses whatever it would change
   * (`ExecuteOptions.readOnly`): data, structure, anything the engine stores.
   */
  'query.readOnly',
  /**
   * A session opened on a schema looks up the names a statement gives without one in that schema
   * first. Without the key the schema of a scope only says where the session's pages are: a server
   * whose name lookup belongs to the account (SQL Server's default schema) cannot be told.
   */
  'query.defaultSchema',
  // records
  'edit.rows',
  'edit.keyless',
  'edit.unset',
  'edit.replace',
  'edit.returning',
  /** An insert can carry a value for a field the engine numbers only on request (`InsertChange.explicitIdentity`). */
  'edit.explicitIdentity',
  /** Records of some containers carry a version, and a change can be made conditional on it (`RecordData.version`). */
  'edit.version',
  /** Text can be found and replaced in one field of every record of a container (`DataPort.replaceText`). */
  'edit.findReplace',
  /** The text to find can be a regular expression of the engine's own (`TextReplace.regex`). */
  'edit.findReplaceRegex',
  'filter.raw',
  /** A filter can look for a text in several fields at once, whatever their types (`FilterText`). */
  'filter.text',
  /** Spatial values (`geometry` columns) can be prepared for a map and filtered by position. */
  'types.spatial',
  'count.exact',
  'count.estimate',
  'paging.offset',
  'paging.cursor',
  'transactions',
  // object kinds
  'objects.view',
  'objects.matview',
  'objects.routine',
  'objects.trigger',
  'objects.event',
  'objects.sequence',
  'objects.type',
  'objects.extension',
  'objects.partition',
  'objects.policy',
  'objects.index',
  'objects.foreignKey',
  'objects.foreignTable',
  /** Names that stand for another object (`TreeNode.target`): SQL Server's synonyms. */
  'objects.synonym',
  // accounts
  'accounts',
  'accounts.hosts',
  'accounts.roles',
  'accounts.memberships',
  'accounts.changeOwnPassword',
  /** An account can be locked and unlocked. */
  'accounts.locking',
  /** The authentication plugin of an account can be chosen. */
  'accounts.authPlugins',
  /** Privileges held through the session's active roles count for the current user. */
  'accounts.activeRoles',
  // sign-on
  'signon.provision',
  // server
  'activity',
  'activity.cancel',
  'activity.terminate',
  /** The session list reports the progress of a running statement. */
  'activity.progress',
  'settings',
  'settings.write',
  'status',
  'status.advisor',
  'status.statements',
  'replication',
  'binlog',
  'storageEngines',
  /** The server keeps a list of storage engines that may not be used for new tables. */
  'storageEngines.disabled',
  'charsets',
  'plugins',
  'maintenance',
  /** Jobs the server runs on a schedule can be listed, scheduled, changed and removed. */
  'jobs',
  // transfer
  'export.nativeDump',
  /** What belongs to the server and not to one namespace (accounts, storage locations) can be exported as a script. */
  'export.globals',
  'import.nativeDump',
  'import.bulk',
  'export.bulk',
  /** The database can be downloaded as the engine's own file, copied at one moment (a SQLite file). */
  'export.file',
  // stored metadata
  'metadata.pmadb',
  'metadata.tracking',
  'metadata.centralColumns',
  'metadata.designer',
] as const

export type CapabilityKey = (typeof CAPABILITIES)[number]

const KNOWN: ReadonlySet<string> = new Set(CAPABILITIES)

export function isCapabilityKey(key: unknown): key is CapabilityKey {
  return typeof key === 'string' && KNOWN.has(key)
}

/** Thrown for a key that is not in the vocabulary: a typo must not read as "off". */
export class UnknownCapabilityError extends Error {
  constructor(readonly key: string) {
    super(`Unknown capability "${key}"`)
    this.name = 'UnknownCapabilityError'
  }
}

function known(key: string): CapabilityKey {
  if (!KNOWN.has(key)) throw new UnknownCapabilityError(key)
  return key as CapabilityKey
}

/** The keys a key implies: its dotted prefixes that are keys themselves, nearest first. */
export function impliedCapabilities(key: CapabilityKey): CapabilityKey[] {
  known(key)
  const out: CapabilityKey[] = []
  let at = key.lastIndexOf('.')
  while (at > 0) {
    const parent = key.slice(0, at)
    if (KNOWN.has(parent)) out.push(parent as CapabilityKey)
    at = parent.lastIndexOf('.')
  }
  return out
}

export interface CapabilitySet {
  /** An unknown key throws. */
  has(key: CapabilityKey): boolean
  /** True when every key is on. */
  all(...keys: CapabilityKey[]): boolean
  /** True when at least one key is on. */
  any(...keys: CapabilityKey[]): boolean
  /** What the client receives: the keys that are on, in vocabulary order. */
  toJSON(): CapabilityKey[]
}

/** A set of the given keys and everything they imply. An unknown key throws. */
export function capabilitySet(keys: Iterable<CapabilityKey>): CapabilitySet {
  const on = new Set<CapabilityKey>()
  for (const key of keys) {
    on.add(known(key))
    for (const parent of impliedCapabilities(key)) on.add(parent)
  }
  const has = (key: CapabilityKey) => on.has(known(key))
  return Object.freeze({
    has,
    all: (...ks: CapabilityKey[]) => ks.every(has),
    any: (...ks: CapabilityKey[]) => ks.some(has),
    toJSON: () => CAPABILITIES.filter((k) => on.has(k)),
  })
}

export const NO_CAPABILITIES: CapabilitySet = capabilitySet([])

/**
 * A capability set from its wire form (`toJSON()`).
 *
 * `unknown: 'throw'` (the default) is for a server and client of one build. `'ignore'` drops keys
 * this build does not know, for an engine that runs in another process and may be newer.
 */
export function parseCapabilities(wire: unknown, opts: { unknown?: 'throw' | 'ignore' } = {}): CapabilitySet {
  if (!Array.isArray(wire)) throw new TypeError('A capability list must be an array of keys')
  const keys: CapabilityKey[] = []
  for (const item of wire) {
    if (typeof item !== 'string') throw new TypeError('A capability key must be a string')
    if (isCapabilityKey(item)) keys.push(item)
    else if (opts.unknown !== 'ignore') throw new UnknownCapabilityError(item)
  }
  return capabilitySet(keys)
}
