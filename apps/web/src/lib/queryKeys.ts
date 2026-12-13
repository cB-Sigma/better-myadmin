import { type ObjectRef, refKey } from '@bettermyadmin/engine-api'
import type { DbRef, TableRef } from './api.ts'

/**
 * Every query key of the app: hierarchical and scope-first (`['srv', s, 'db', db, 'tbl', t, …]`), so
 * invalidating a prefix (`qk.srv(s)`, `qk.tbl(ref)`) refreshes the subtree; the arguments mirror
 * the `api` call (docs/architecture/03-frontend-architecture.md#query-keys, 16-golden-path.md#data).
 */
/**
 * The database part of a key. A schema (an engine with a schema level) adds two elements, so the
 * same name in two schemas never shares an entry; without one the keys are what they always were.
 */
const dbKey = (r: DbRef) =>
  r.schema === undefined || r.schema === ''
    ? (['db', r.db] as const)
    : (['db', r.db, 'schema', r.schema] as const)

export const qk = {
  /** every server's data (logout) */
  allServers: ['srv'] as const,
  auth: ['auth'] as const,
  i18n: ['i18n'] as const,
  /** the setup script (no server scope): everything under ['setup'] */
  setup: ['setup'] as const,
  setupOverview: (versionCheck: boolean) => ['setup', 'overview', versionCheck] as const,
  setupForm: (formset: string) => ['setup', 'form', formset] as const,
  setupServer: (id: number) => ['setup', 'server', id] as const,
  setupConfig: (eol: string) => ['setup', 'config', eol] as const,
  srv: (s: number) => ['srv', s] as const,
  /** Navigation tree: the root and every branch (docs/architecture/03-frontend-architecture.md#query-keys). */
  nav: (s: number) => ['srv', s, 'nav'] as const,
  /** NavigationPanel: invalidated with qk.nav, its new stamp reloads the tree */
  navReloadSignal: (s: number) => ['srv', s, 'nav', 'reload-signal'] as const,
  navTree: (s: number, q: object) => ['srv', s, 'nav', 'dbs', q] as const,
  navBranch: (s: number, q: object) => ['srv', s, 'nav', 'db', q] as const,
  /** the command palette's databases / tables (under nav: refreshed whenever the tree is) */
  commandPalette: (s: number, q: string, db: string) => ['srv', s, 'nav', 'palette', q, db] as const,
  /** the generic tree of an engine served by the neutral pages: under qk.nav, reloaded with it */
  engineTreeChildren: (parent: ObjectRef, q: object = {}) =>
    ['srv', parent.server, 'nav', 'engine', refKey(parent), q] as const,
  /** the catalog's description of a record container (the neutral Structure page) */
  engineReferences: (server: number, keys: readonly string[]) =>
    ['srv', server, 'engine', 'references', ...keys] as const,
  engineDescription: (ref: ObjectRef) => ['srv', ref.server, 'engine', 'description', refKey(ref)] as const,
  /** the object search of the generic tree */
  /** the page scope of a database, a schema or a container of a neutral server (tabs, features, facts) */
  engineScope: (ref: ObjectRef) => ['srv', ref.server, 'engine', 'scope', refKey(ref)] as const,
  engineSearch: (scope: ObjectRef, text: string, q: object = {}) =>
    ['srv', scope.server, 'nav', 'engine-search', refKey(scope), text, q] as const,
  /** everything the neutral pages hold of one record container (records, counts, forms) */
  /** The normalization wizard of a table; `part`: facts or dependencies. */
  engineNormalize: (ref: ObjectRef, part?: 'facts' | 'dependencies') =>
    ['srv', ref.server, 'engine', 'normalize', refKey(ref), ...(part === undefined ? [] : [part])] as const,
  engineContainer: (ref: ObjectRef) => ['srv', ref.server, 'engine', 'container', refKey(ref)] as const,
  engineRecords: (ref: ObjectRef, req: object) =>
    ['srv', ref.server, 'engine', 'container', refKey(ref), 'records', req] as const,
  /** a statement the server writes about an object (a routine's call with `values`, a refresh, a select) */
  engineObjectStatement: (ref: ObjectRef, action: string, values?: string) =>
    ['srv', ref.server, 'engine', 'statement', refKey(ref), action, values ?? null] as const,
  /** the field order of a container, to read a stored record answered as a list of values */
  engineContainerFields: (ref: ObjectRef) =>
    ['srv', ref.server, 'engine', 'container', refKey(ref), 'fields'] as const,
  /** the facts of an object that is no record container (a sequence, a routine, a type) */
  engineObject: (ref: ObjectRef) => ['srv', ref.server, 'engine', 'object', refKey(ref)] as const,
  engineInsertForm: (ref: ObjectRef) =>
    ['srv', ref.server, 'engine', 'container', refKey(ref), 'insert-form'] as const,
  engineTypeInfo: (ns: ObjectRef, nativeType: string) =>
    ['srv', ns.server, 'engine', 'type', refKey(ns), nativeType] as const,
  /** spatial values prepared for a map (not kept: the values are the key) */
  engineSpatialDisplay: (ns: ObjectRef, values: readonly (string | null)[]) =>
    ['srv', ns.server, 'engine', 'spatial-display', refKey(ns), values] as const,
  engineDefinition: (ref: ObjectRef, options: object) =>
    ['srv', ref.server, 'engine', 'definition', refKey(ref), options] as const,
  /** one record, whole (the value viewer of the grid) */
  engineWholeRecord: (ref: ObjectRef, id: string) =>
    ['srv', ref.server, 'engine', 'container', refKey(ref), 'record', id] as const,
  /** everything the generic tree holds of a server */
  engineNav: (server: number) => ['srv', server, 'nav'] as const,
  /** everything the neutral pages hold of a server */
  engineAll: (server: number) => ['srv', server, 'engine'] as const,
  engineCompletion: (ns: ObjectRef) => ['srv', ns.server, 'engine', 'completion', refKey(ns)] as const,
  // what the application keeps about a server without a configuration storage (lib/engine/store.ts);
  // below engineAll: a change through the pages reloads them with the rest
  storeCentralColumns: (db: ObjectRef, q: object) =>
    ['srv', db.server, 'engine', 'store', 'central', db.path[0]?.name ?? '', q] as const,
  storeCentralColumnsAll: (db: ObjectRef) =>
    ['srv', db.server, 'engine', 'store', 'central', db.path[0]?.name ?? ''] as const,
  storeTransformations: (container: ObjectRef) =>
    ['srv', container.server, 'engine', 'store', 'transformations', refKey(container)] as const,
  storeTracking: (container: ObjectRef) =>
    ['srv', container.server, 'engine', 'store', 'tracking', refKey(container)] as const,
  storeTrackingReport: (container: ObjectRef, req: object) =>
    ['srv', container.server, 'engine', 'store', 'tracking', refKey(container), 'report', req] as const,
  storeTrackedTables: (db: ObjectRef) =>
    ['srv', db.server, 'engine', 'store', 'tracked', db.path[0]?.name ?? ''] as const,
  storeSqlHistory: (server: number) => ['srv', server, 'engine', 'sql-history'] as const,
  sqlForm: (s: number, db: string, table: string, q: string) =>
    ['srv', s, 'db', db, 't', table, 'sqlForm', q] as const,
  autocomplete: (s: number, db: string) => ['srv', s, 'db', db, 'autocomplete'] as const,
  consoleConfig: (s: number) => ['srv', s, 'console', 'config'] as const,
  config: ['config-public'] as const,
  versionCheck: ['version-check'] as const,
  /** the running build (version, Git revision) */
  build: ['build'] as const,
  /** server scope payload: identity, capabilities, server tabs */
  scope: (s: number) => ['srv', s, 'scope'] as const,
  home: (s: number) => ['srv', s, 'home'] as const,
  passwordForm: (s: number) => ['srv', s, 'account', 'password-form'] as const,
  /** export page view-model of a scope (db/table empty above their scope) */
  exportPage: (s: number, db: string, t: string, q: string) =>
    ['srv', s, 'db', db, 'tbl', t, 'export', q] as const,
  exportAliasNames: (s: number, db: string) => ['srv', s, 'db', db, 'aliasNames'] as const,
  // the pickers' name lists (pma: /tables, /columns)
  tableNames: (s: number, db: string) => ['srv', s, 'db', db, 'tableNames'] as const,
  columnNames: (s: number, db: string, t: string) => ['srv', s, 'db', db, 'tbl', t, 'columnNames'] as const,
  importPage: (s: number, db: string, t: string, q: string) =>
    ['srv', s, 'db', db, 'tbl', t, 'import', q] as const,
  db: (r: DbRef) => ['srv', r.server, ...dbKey(r)] as const,
  /** suggested relations of a database, or of one of its tables (X66) */
  relationSuggestions: (r: DbRef, table: string | null) =>
    ['srv', r.server, ...dbKey(r), 'relation-suggestions', table] as const,
  /** "a database was opened" (X66): outside qk.db, so invalidating the database does not repeat it */
  suggestTouch: (r: DbRef) => ['srv', r.server, 'suggest-touch', r.db] as const,
  dbScope: (r: DbRef) => ['srv', r.server, ...dbKey(r), 'scope'] as const,
  /** a database page (structure, operations, routines, …) with its query */
  dbPage: (r: DbRef, page: string, q: object = {}) => ['srv', r.server, ...dbKey(r), page, q] as const,
  tbl: (r: TableRef) => ['srv', r.server, ...dbKey(r), 'tbl', r.table] as const,
  tableScope: (r: TableRef) => ['srv', r.server, ...dbKey(r), 'tbl', r.table, 'scope'] as const,
  // SQL tab, bookmarks
  defaultFkCheck: (s: number) => ['srv', s, 'defaultFkCheck'] as const,
  bookmarks: (s: number, db: string | null) => ['srv', s, 'bookmarks', db] as const,
  // server administration
  allDatabases: (s: number) => ['srv', s, 'databases'] as const,
  databases: (s: number, q: object) => ['srv', s, 'databases', q] as const,
  status: (s: number, page: string, q: object = {}) => ['srv', s, 'status', page, q] as const,
  serverVariables: (s: number) => ['srv', s, 'variables'] as const,
  collations: (s: number) => ['srv', s, 'collations'] as const,
  engines: (s: number, engine = '', page = '') => ['srv', s, 'engines', engine, page] as const,
  plugins: (s: number) => ['srv', s, 'plugins'] as const,
  binlog: (s: number, q: object) => ['srv', s, 'binlog', q] as const,
  replication: (s: number, q: object = {}) => ['srv', s, 'replication', q] as const,
  monitor: (s: number) => ['srv', s, 'status', 'monitor'] as const,
  monitorLogVars: (s: number) => ['srv', s, 'status', 'monitor', 'log-vars'] as const,
  // user accounts and user groups (every privileges write invalidates qk.privileges)
  privileges: (s: number) => ['srv', s, 'privileges'] as const,
  usersOverview: (s: number, q: object) => ['srv', s, 'privileges', 'users', q] as const,
  addUserForm: (s: number, q: object) => ['srv', s, 'privileges', 'add-user', q] as const,
  userProperties: (s: number, q: object) => ['srv', s, 'privileges', 'user', q] as const,
  /** the configuration storage status (check-relations) */
  storageStatus: (s: number, db: string) => ['srv', s, 'metadata-storage', db] as const,
  userGroups: (s: number) => ['srv', s, 'privileges', 'user-groups'] as const,
  userGroupUsers: (s: number, g: string) => ['srv', s, 'privileges', 'user-groups', 'users', g] as const,
  userGroupForm: (s: number, g: string | null) => ['srv', s, 'privileges', 'user-groups', 'form', g] as const,
  chooseUserGroup: (s: number, u: string) => ['srv', s, 'privileges', 'user-groups', 'choose', u] as const,
  // table structure (all below qk.tbl: DDL invalidates the table)
  tableStructure: (r: TableRef) => [...qk.tbl(r), 'structure'] as const,
  dbPrivileges: (r: DbRef) => [...qk.db(r), 'privileges'] as const,
  tablePrivileges: (r: TableRef) => [...qk.tbl(r), 'privileges'] as const,
  changeColumnsForm: (r: TableRef, fields: string[]) => [...qk.tbl(r), 'change-form', fields] as const,
  addColumnsForm: (r: TableRef) => [...qk.tbl(r), 'add-form'] as const,
  indexForm: (r: TableRef, q: object | null) => [...qk.tbl(r), 'index-form', q] as const,
  partitionForm: (r: TableRef) => [...qk.tbl(r), 'partition-form'] as const,
  createTableForm: (r: DbRef) => [...qk.db(r), 'create-form'] as const,
  // Insert/Edit, FK browser, transformations
  /** Insert/Edit form for one request (where clauses, toggles, row count) */
  insertForm: (r: TableRef, req: object) => [...qk.tbl(r), 'insertForm', req] as const,
  /** a page of the Browse foreign values popup */
  browseForeigners: (r: TableRef, req: object) => [...qk.tbl(r), 'browseForeigners', req] as const,
  /** stored MIME types / transformations of a table's columns (Browse grid, Insert form) */
  transformations: (r: TableRef) => [...qk.tbl(r), 'transformations'] as const,
  // user preferences: everything below qk.prefs(s) is refreshed after a save
  prefs: (s: number) => ['srv', s, 'prefs'] as const,
  preferencesForm: (s: number, tab: string) => ['srv', s, 'prefs', 'form', tab] as const,
  pageSettings: (s: number, group: string) => ['srv', s, 'prefs', 'page', group] as const,
  preferencesManage: (s: number) => ['srv', s, 'prefs', 'manage'] as const,
  preferencesAutoload: (s: number) => ['srv', s, 'prefs', 'autoload'] as const,
  twoFactor: (s: number) => ['srv', s, 'prefs', 'two-factor'] as const,
  /** the login challenge (no server scope: the login is pending) */
  twoFactorChallenge: ['auth', 'two-factor'] as const,
  /** the Browse tab's /sql run (signed sql + pos from the URL) */
  browse: (r: TableRef, q: object) => [...qk.tbl(r), 'browse', q] as const,
  /** a table-level page payload (operations, relation, search, tracking…) */
  tblPage: (r: TableRef, page: string) => [...qk.tbl(r), page] as const,
  /** a step payload of the normalization wizard */
  normalizationStep: (r: TableRef, step: string, q: object) =>
    [...qk.tbl(r), 'normalization', step, q] as const,
  /** a visualization of a query result (chart form / rows, GIS) for one request */
  /** the static pages: List of changes, License, runtime information */
  about: (server: number, page: 'changelog' | 'license' | 'runtime') =>
    ['srv', server, 'about', page] as const,
  /** the navigation's Recent / Favorites lists */
  recentFavorite: (server: number) => ['srv', server, 'recentFavorite'] as const,
  /** the hidden navigation items of a database (the Show hidden items dialog) */
  navHidden: (server: number, db: string) => ['srv', server, 'navHidden', db] as const,
  visualization: (
    r: { server: number; db?: string | undefined; table?: string | undefined },
    kind: 'chart' | 'chartData' | 'gis',
    req: object,
  ) => ['srv', r.server, 'visualization', r.db ?? '', r.table ?? '', kind, req] as const,
}
