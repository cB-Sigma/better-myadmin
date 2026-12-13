import { type CapabilityKey, type CapabilitySet, isCapabilityKey } from './capabilities.ts'
import type { EngineId } from './errors.ts'
import { NAMESPACE_KINDS, type NamespaceKind } from './ref.ts'

/**
 * The browser-safe half of an engine (docs/architecture/18-multi-engine.md#the-engine-boundary):
 * what the web app may bundle. No driver, no Node APIs.
 */
export interface EngineDescriptor {
  readonly id: EngineId
  /** Shown as the server's badge. */
  readonly label: string
  /** Namespace levels between the server and a record container, outermost first. */
  readonly namespaces: readonly NamespaceKind[]
  /** The record container kinds: what Browse opens. */
  readonly containers: readonly string[]
  /**
   * The kinds of object of a namespace, beside its record containers, that `Catalog.search` finds
   * by name and takes in `SearchRequest.kinds` (sequences, functions, types), in the order a
   * search form lists them. Absent or empty: a search finds record containers only.
   */
  readonly searchKinds?: readonly string[]
  /** The port a server of this engine listens on by default; 0 for an engine that is not reached over a network. */
  readonly defaultPort: number
  /**
   * 'credentials' (the default): a session is opened as an account, with a user name and a
   * password the server checks. 'none': the engine has no accounts (files the application's own
   * process opens); `Credentials` are not read, a sign-in form asks for none, and who may use the
   * server is decided by the application alone (its sign-on and access rules).
   */
  readonly authentication?: 'credentials' | 'none'
  /**
   * What stopping a running statement can cost (`Connector.cancel`). 'statement' (the default): the
   * statement alone ends and its session goes on. 'session': the engine may have to end the
   * session to stop the statement (SQLite inside one step: the connection's process is ended), so
   * its temporary objects, its settings and an open transaction can go with it; a console says so
   * before it stops a statement, and `Session.lost` says afterwards whether it happened.
   */
  readonly cancel?: 'statement' | 'session'
  /**
   * Extra per-server settings the engine reads from `Servers[i]`. An engine whose connections are
   * to one database each names the database its server-wide pages use here (`maintenance_db`,
   * `default_database`): a `Scope` of level 'server' has no database of its own.
   */
  readonly connectionSettings: readonly SettingSpec[]
  /** Query languages of the editor; the first is the default. */
  readonly languages: readonly QueryLanguage[]
  /** Engine scope: true before any connection exists (login form, server list). */
  readonly staticCapabilities: readonly CapabilityKey[]
  /**
   * The account names of the engine's built-in administrator, which `AllowRoot = false` refuses
   * before a connection is made ('root', 'postgres'). An account that is an administrator under
   * another name is found after it, by `Session.account`.
   */
  readonly rootAccounts?: readonly string[]
  /**
   * 'key' (the default): a record's identity is the values of a declared key (or, with
   * `edit.keyless`, of all its fields) and changes when they change. 'intrinsic': every record has
   * an identity of its own that no change alters.
   */
  readonly recordIdentity?: 'key' | 'intrinsic'
  /**
   * Identifier quoting for previews shown in the editor only; executed statements come from the
   * server. Absent for an engine whose language has no quoted identifiers.
   */
  quoteIdentifier?(name: string): string
}

/**
 * The editor language packs a query language can name. The list is the vocabulary, not what a
 * build of the web app has: a client without the pack of a language edits it as plain text of the
 * nearest kind (`sql-*` as SQL), so an engine may name its pack before the client ships it.
 */
export const EDITOR_LANGUAGES = [
  'sql-mysql',
  'sql-postgresql',
  'sql-mssql',
  'sql-sqlite',
  'json',
  'javascript',
] as const
export interface QueryLanguage {
  /** 'sql:mysql', 'sql:postgresql', … Unique within the engine. */
  readonly id: string
  readonly label: string
  /** The editor language pack the web app loads for it. */
  readonly editor: (typeof EDITOR_LANGUAGES)[number]
}

/** A per-server setting an engine declares, as data the config schema and the setup form read. */
export type SettingSpec =
  | { readonly name: string; readonly type: 'string'; readonly default: string; readonly doc: string }
  | { readonly name: string; readonly type: 'boolean'; readonly default: boolean; readonly doc: string }
  | { readonly name: string; readonly type: 'integer'; readonly default: number; readonly doc: string }
  | {
      readonly name: string
      readonly type: 'enum'
      readonly values: readonly string[]
      /** '' when the engine derives the value from other settings. */
      readonly default: string
      readonly doc: string
    }
  | {
      readonly name: string
      /** A list of records, each with the settings of `item` (which are not lists themselves). */
      readonly type: 'list'
      readonly item: readonly Exclude<SettingSpec, { type: 'list' }>[]
      readonly default: readonly []
      readonly doc: string
    }

/** The capability of a connection that says objects of a kind exist on it; kinds not listed always do. */
const SEARCH_KIND_CAPABILITY: Readonly<Record<string, CapabilityKey>> = {
  sequence: 'objects.sequence',
  function: 'objects.routine',
  procedure: 'objects.routine',
  type: 'objects.type',
  trigger: 'objects.trigger',
  event: 'objects.event',
  synonym: 'objects.synonym',
}

/**
 * The kinds a search form of a connection offers beside the record containers: the descriptor's
 * `searchKinds` that the connection's capabilities have (a flavour or version without sequences
 * offers none).
 */
export function searchKindsOf(d: Pick<EngineDescriptor, 'searchKinds'>, caps: CapabilitySet): string[] {
  return (d.searchKinds ?? []).filter((kind) => {
    const key = SEARCH_KIND_CAPABILITY[kind]
    return key === undefined || caps.has(key)
  })
}

/** What is wrong with a descriptor; empty when it can be registered. */
export function descriptorIssues(d: EngineDescriptor): string[] {
  const out: string[] = []
  if (!/^[a-z][a-z0-9-]*$/.test(d.id)) out.push(`id "${d.id}" must be lower-case letters, digits and dashes`)
  if (d.label === '') out.push('label is empty')
  const ns = d.namespaces
  if (new Set(ns).size !== ns.length || ns.some((k) => !NAMESPACE_KINDS.includes(k))) {
    out.push('namespaces must be distinct namespace kinds')
  } else if (ns.includes('schema') && ns[0] !== 'database') {
    out.push('a schema level needs a database level above it')
  }
  if (d.containers.length === 0) out.push('containers is empty')
  if (d.containers.some((k) => (NAMESPACE_KINDS as readonly string[]).includes(k))) {
    out.push('a namespace kind cannot be a record container')
  }
  const searchKinds = d.searchKinds ?? []
  if (new Set(searchKinds).size !== searchKinds.length) out.push('searchKinds repeat')
  if (searchKinds.some((k) => d.containers.includes(k) || (NAMESPACE_KINDS as readonly string[]).includes(k)))
    out.push('searchKinds names the kinds that are neither record containers nor namespaces')
  if (!Number.isInteger(d.defaultPort) || d.defaultPort < 0 || d.defaultPort > 65535)
    out.push('defaultPort is not a port')
  if (d.languages.length === 0) out.push('languages is empty')
  if (new Set(d.languages.map((l) => l.id)).size !== d.languages.length) out.push('language ids repeat')
  if (new Set(d.connectionSettings.map((s) => s.name)).size !== d.connectionSettings.length) {
    out.push('connection setting names repeat')
  }
  const enumIssue = (s: SettingSpec, name: string) => {
    if (s.type === 'enum' && s.default !== '' && !s.values.includes(s.default)) {
      out.push(`setting ${name}: the default is not one of its values`)
    }
  }
  for (const s of d.connectionSettings) {
    enumIssue(s, s.name)
    if (s.type !== 'list') continue
    if (s.item.length === 0) out.push(`setting ${s.name}: a list needs the settings of its items`)
    if (new Set(s.item.map((i) => i.name)).size !== s.item.length)
      out.push(`setting ${s.name}: the names of its items' settings repeat`)
    for (const i of s.item) {
      if ((i.type as string) === 'list') out.push(`setting ${s.name}.${i.name}: a list cannot hold lists`)
      enumIssue(i, `${s.name}.${i.name}`)
    }
  }
  if (d.authentication !== undefined && d.authentication !== 'credentials' && d.authentication !== 'none')
    out.push('authentication must be "credentials" or "none"')
  if (d.cancel !== undefined && d.cancel !== 'statement' && d.cancel !== 'session')
    out.push('cancel must be "statement" or "session"')
  if (d.authentication === 'none' && (d.rootAccounts ?? []).length > 0)
    out.push('an engine without accounts has no root accounts')
  for (const key of d.staticCapabilities) {
    if (!isCapabilityKey(key)) out.push(`unknown capability "${String(key)}"`)
  }
  return out
}
