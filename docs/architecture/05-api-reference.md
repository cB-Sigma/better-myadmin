# API reference

All endpoints live under `/api`. JSON in, JSON out, except where noted (streams, SSE, uploads). Request and response schemas are Zod objects in `packages/contracts/src/<resource>.ts`; this document is the human index. The phpMyAdmin route each endpoint replaces is listed so a feature can be traced back to its source behaviour (full table: [pMA route map](../reference/pma-route-map.md)).

Conventions:

- `:s` server index (1-based), `:db` database, `:t` table. Names are URL-encoded; the server validates them against the actual catalog before use and never interpolates them without quoting.
- Mutations are `POST` (we do not use `PUT/DELETE` verbs, because many phpMyAdmin actions are not idempotent resource replacements and because `DELETE` with a body is awkward). GETs are side-effect free.
- Every mutating request carries `X-BMA-Token`.
- Every response that executed SQL includes `executed: Array<{sql: string, ms: number, affectedRows?: number, warnings?: Warning[]}>` so the UI can render phpMyAdmin's green message with the SQL.
- Pagination: `pos` (offset) + `limit`, mirroring `pos`/`session_max_rows`. Lists that phpMyAdmin pages with `MaxTableList`/`MaxNavigationItems` use the same names.
- Errors: see [Backend: error model](04-backend-architecture.md#error-model).

## Auth and session

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/auth/state` | `{authenticated, server, user, twoFactorPending, servers:[{index,label,authType}], recalledUser, allowArbitraryServer, csrfToken, sessionExpired, authType, failure, captcha}`; a `config` server logs in here (its failure page data in `failure: {kind:'config', notice, noConfigFile, errors}`); `http`/`signon` without a login: `failure.kind` `http` (the 401 page), `error` (error/generic) or `reload` (the page load authenticates) | login page / `Authentication` middleware, `AuthenticationConfig::showFailure` |
| POST | `/api/auth/login` | `{server, username, password, arbitraryServer?, captchaToken?}` → `{ok, server, twoFactorRequired, csrfToken}`; the captcha is verified against `CaptchaSiteVerifyURL`, failures count towards `LoginRateLimit` (X2) | cookie auth `readCredentials()` / `authenticate()` |
| GET | `/api/auth/two-factor` | the pending login's challenge `{form, showSubmit, error}` (`form.kind`: application, simple, webauthn_request, invalid) | `login/twofactor.twig` |
| POST | `/api/auth/two-factor` | `{fields: {2fa_code \| 2fa_confirm \| webauthn_request_response}}` → `{ok, challenge?}`; `ok` marks the login's `twoFactorOk` | `TwoFactor::check` |
| POST | `/api/auth/logout` | clears the session (cookie auth with `LoginCookieDeleteAll` off keeps the other cookie logins: `{server}`) → `{logoutUrl}`: `LogoutURL`, else `/?old_usr=<user>` (http) or `SignonURL` (signon) | `/logout` |
| POST | `/api/auth/switch-server` | `{server}` for `config`/`signon` types | `?server=` |
| GET | `/api/servers/:s/account/password` | the change-password form: `{origAuthPlugin, showHashing, showSslNotice, authPlugins[], allowNoPassword}` (refused for `config` auth) | `GET /user-password` |
| POST | `/api/servers/:s/account/password` | `{nopass, pma_pw, pma_pw2, authentication_plugin?}` → `ALTER USER` / `UPDATE mysql.user` / `SET password` + `FLUSH PRIVILEGES`; `{message, sql}` with the password masked; the session keeps working with the new password | `POST /user-password` |
| POST | `/api/servers/:s/session/collation` | `{collation_connection}` → stored as this login's `DefaultConnectionCollation`; new pooled connections run `SET collation_connection` (skipped for `''` and the `SET NAMES` collation) | `/collation-connection` |
| POST | `/api/servers/:s/themes/set` | `{theme}` → `ThemeDefault` in the user preferences (load, set, save); the theme itself lives in the client-side store (X31) | `/themes/set` |

Page loads (`GET` of an SPA path) authenticate `http` and `signon` servers before the SPA is served (`auth/page-gate.ts`): a missing or rejected Basic login answers 401 with `WWW-Authenticate: Basic realm="…"`, a signon server without credentials redirects to `SignonURL` (X45, X43).

## Setup

The setup script; no login, every endpoint answers 404 "Configuration already exists, setup is disabled!" while a configuration file exists (X44).

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/setup` | overview: `{pages, messages, servers, languages, eol, canSave}` (`?version_check=1` adds the version message) | `HomeController` |
| GET/POST | `/api/setup/form/:formset` | a form set (`PrefsFormSet` with `userprefsAllow`) / submit → `{saved}` or the form again or `{errors}` | `FormController` |
| POST | `/api/setup/form/:formset/revert` | erroneous fields back to their defaults | `mode=revert` |
| GET/POST | `/api/setup/servers/:id` | the server tabs (0 adds) / submit (as above, `serverId` of a new server with errors) | `ServersController` |
| POST | `/api/setup/servers/:id/revert`, `/delete` | `mode=revert`, `ServerDestroyController` | |
| POST | `/api/setup/config` | `{DefaultLang, ServerDefault, eol, action: display\|download\|clear\|save}` | `ShowConfigController` |
| GET | `/api/setup/config` | `{php, bma, eol, canSave, saved}`: ConfigGenerator's file and the same as bettermyadmin.config.json | `ConfigController` |
| GET | `/api/setup/config/download` | `?eol&format=php\|bma` the file as an attachment | `submit_download` |
| POST | `/api/setup/validate` | `{id, values}` AJAX validation: errors by field id (empty lists clear them) | `ValidateController` |

## Meta

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/meta/build` | version, git commit/branch, build date | `/git-revision` |
| GET | `/api/meta/version-check` | `{}` or `{version, date}` of the latest compatible release (respects `VersionCheck`; feed from `BMA_VERSION_FEED_URL`, cached 6 h) | `/version-check` |
| GET | `/api/meta/health` | liveness | — |
| GET | `/api/i18n[?lang=xx]` | `{key, code, dir, languages: [{key, name}] \| null, warning}`: the request language (`Lang` → `lang` param → `bma_lang` cookie → Accept-Language → User-Agent → `DefaultLang`), the selector options when phpMyAdmin shows the selector, "Ignoring unsupported language code." when applicable; `lang` sets the cookie. Every API response uses the request language for its messages | `LanguageManager::selectLanguage`, `?lang=` |
| GET | `/api/meta/config-public` | the subset of config the client needs (directives flagged client-visible in `packages/config`), with the logged-in user's preferences of the current server applied | inlined JS globals |
| POST | `/api/telemetry/error` | `{exception_type, get_settings?}` → `{report_setting}`; without `send_error_report` → `{report}` (modal preview); with it → sends to `BMA_ERROR_REPORT_URL` or the server log, `{message}`; `always_send` persists `SendErrorReports=always` | `/error-report` |

## Preferences and page settings

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/prefs` | `{storage: db|local|session, mtime, configData, values}`: every user-preference path with effective value, phpMyAdmin default, config value, source (`default|config|user`) and `disallowed` (`UserprefsDisallow`) | `UserPreferences::load` + `apply` |
| POST | `/api/servers/:s/prefs` | `{configData}` replaces the stored flat map (`2fa` kept when absent); pmadb `userconfig`, else local store, else session. Form validation arrives with the Settings UI | `UserPreferences::save` |
| POST | `/api/servers/:s/prefs/option` | `{path, value, default?}` one value, removed when equal to the default (phpMyAdmin's when omitted) | `UserPreferencesHandler::setUserValue` (`/console/update-config`, theme, lang, nav width...) |
| POST | `/api/servers/:s/prefs/reset` | wipe all preferences (`save([])`, which keeps `2fa`) | `/preferences/manage` Reset (`submit_clear`) |
| GET/POST | `/api/servers/:s/preferences/forms/:tab` | a Settings tab (`features`, `sql`, `navigation`, `main-panel`, `export`, `import`): `{storage, hasConfigStorage, formSet}` (forms → groups/fields with type, value, JS default, options, validators, disabled, errors); `POST {values (browser-style), revert?}` → `{saved}` or `{saved:false, formSet}` with the errors | `/preferences/<tab>` (FormDisplay) |
| GET/POST | `/api/servers/:s/preferences/page/:group` | the page-related settings form (`Browse`, `DbStructure`, `Edit`, `Export`, `Import`, `Navi`, `Sql`, `TableStructure`); `POST {values}` like a tab | `PageSettings::init` |
| GET | `/api/servers/:s/preferences/manage` | `{storage, hasConfigStorage, moreSettings, host}` | `/preferences/manage` |
| GET | `/api/servers/:s/preferences/manage/export?type=json\|php` | download `phpMyAdmin-config-<host>.json\|php` | `submit_export` |
| GET | `/api/servers/:s/preferences/manage/json` | `{prefs, mtime}` for the browser's storage | `submit_get_json` |
| POST | `/api/servers/:s/preferences/manage/import` | `{json, merge?, fixErrors?, returnUrl?}` → `saved \| errors (errorList) \| failed` | `submit_import` |
| POST | `/api/servers/:s/preferences/manage/reset` | `save([])` (keeps `2fa`) | `submit_clear` |
| GET/POST | `/api/servers/:s/preferences/autoload[/hide]` | the localStorage import offer (session storage, once per session) | `prefs_autoload` |
| GET | `/api/servers/:s/preferences/two-factor` | `{enabled, hasBackends, backendId, backendName, backendDescription, backends, missing}` | `/preferences/two-factor` |
| POST | `/api/servers/:s/preferences/two-factor/configure` | `{backend, fields?}` → `done \| setup (form, error)` | `2fa_configure` |
| POST | `/api/servers/:s/preferences/two-factor/remove` | `{fields?}` → `done \| confirm (form, error)` | `2fa_remove` |
| POST | `/api/servers/:s/navigation/width` | `{width}` | `/navigation/update-width` |

## Navigation tree

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/navigation/tree?pos=&searchClause=&db=` | the whole tree (`NavTreeResponse`): panel settings, root list (database fast filter, `dbselector` page selector, `New` + database and group nodes, already grouped and sorted), user errors. Without `pos`, `db` selects the page holding that database (`getNavigationDbPos`) | `/navigation` `full=1` (`renderState`) |
| POST | `/api/servers/:s/navigation/tree` | `{pos?, searchClause?, db?, paths: [{aPath, vPath, pos2Name?, pos2Value?, pos3Name?, pos3Value?}], reload}`: the tree with the listed branches expanded (state restore); `reload: true` is "Reload navigation panel" and also sets the session's `dbs_to_test` to false (#14252) | `/navigation` `reload=1` + `n{i}_aPath`… |
| GET | `/api/servers/:s/navigation/branch?path=…&pos=&pos2Name=&pos2Value=&pos3Name=&pos3Value=&searchClause=&searchClause2=` | one branch (`NavBranchResponse`: `{list, error, searchResults, results}`); `path` repeats per aPath component after `root` (`db`, `db/tables`, `db/tables/t`, `db/tables/t/columns`); no `path` is the root list (database search). `results` is "%s result(s) found" when a search clause is given | `/navigation` `aPath`/`vPath` (`renderPath`) |
| GET | `/api/servers/:s/navigation/hidden?db=` | `{available, hidden: {item_type: names[]}, counts: {db: n}}` | `Navigation::getHiddenItems`, `Node::getNavigationHidingData` |
| POST | `/api/servers/:s/navigation/hide` / `unhide` | `{dbName, itemType, itemName}` | `/navigation` `hideNavItem` / `unhideNavItem` |
| GET | `/api/servers/:s/recent-favorite` | `{recent, favorite, numRecentTables, numFavoriteTables, syncFavorites}` (lists loaded once per session) | navigation recent/favorite lists |
| POST | `/api/servers/:s/recent` | `{db, table}` adds a recently used table (trimmed to `NumRecentTables`); `POST /query` with a `table` does the same | `RecentTableHandling` middleware |
| POST | `/api/servers/:s/favorites` | `{action:'add'|'remove', db, table, favoriteTables}` → `{changes, message?, user (sha1), favoriteTables (localStorage JSON), favorite}`; *Favorite List is full!* at `NumFavoriteTables` | `/database/structure/favorite-table` |
| POST | `/api/servers/:s/favorites/sync` | `{favoriteTables}` localStorage → storage when the stored list is empty | `/sync-favorite-tables` |

## Server scope

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/metadata-storage/status?db=` | `RelationParameters::toArray()`, the home and DB-operations notices, the one create action offered, the check page's table and feature lines, the store serving each per-user feature, the control-link error | `/check-relations`, `HomeController` notice |
| POST | `/api/servers/:s/metadata-storage/create` | `{action: create_pmadb|fixall_pmadb|fix_pmadb, db?}` → `{message, status}` | `/check-relations` (`createPmaDatabase`, `fixPmaTables`) |
| GET | `/api/servers/:s` | server scope for the shell: breadcrumb name, host/verbose, version, capabilities (`isSuperUser`, `isGrantUser`, `isCreateUser`, binary logs, tracker, central columns, column comments, configurable menus, `CURRENT_USER()`), the visible server tab keys | `Menu::getServerTabs` |
| GET | `/api/servers/:s/home` | home page blocks: server selection, change-password link, connection collations, Database server, Web server, version/git info, warnings, configuration-storage notice, partial-logout flag | `HomeController` |
| GET | `/api/servers/:s/databases?pos=&sortBy=&sortOrder=&withStats=` | db list with collation and (optional) stats | `/server/databases` |
| POST | `/api/servers/:s/databases` | `{name, collation}` create | `/server/databases/create` |
| POST | `/api/servers/:s/databases/drop` | `{names[]}` | `/server/databases/destroy` |
| GET | `/api/servers/:s/variables?filter=` | name, global, session, isEditable, doc | `/server/variables` |
| GET/POST | `/api/servers/:s/variables/:name` | get / `{value}` set (`SET GLOBAL`) | `/server/variables/get|set/{name}` |
| GET | `/api/servers/:s` | server info block for home page (version, type, host, user, charset, SSL status; master shows no protocol version) + web server block + capabilities + metadata-storage status + warnings list | `HomeController` |
| GET | `/api/servers/:s/metadata-storage/status` | per-table existence and `*work` flags | `/check-relations` |
| POST | `/api/servers/:s/metadata-storage/create` | create missing pmadb tables (`fixUpMissing`) | `/check-relations` create |
| GET | `/api/servers/:s/databases?statistics=&pos=&sort_by=&sort_order=` | db list with collation and (optional) stats, create-form data, pager (`DatabasesResponse`) | `/server/databases` |
| POST | `/api/servers/:s/databases` | `{new_db, db_collation}` create → `{message, sqlQuery, db, route}` | `/server/databases/create` |
| POST | `/api/servers/:s/databases/drop` | `{selected_dbs[]}` → `{success, message}` | `/server/databases/destroy` |
| GET | `/api/servers/:s/variables` | name, formatted global and differing session value, isEditable, doc (the `?filter=` is client-side) | `/server/variables` |
| GET/POST | `/api/servers/:s/variables/:name` | get `{message}` / `{varValue}` set (`SET GLOBAL`) → `{success, variable|error}` | `/server/variables/get|set/{name}` |
| GET | `/api/servers/:s/collations` | charsets with collations, defaults, descriptions | `/server/collations` |
| GET | `/api/servers/:s/engines` | list | `/server/engines` |
| GET | `/api/servers/:s/engines/:engine[/:page]` | engine details/pages (`Bufferpool`, `Status`, PBXT `Documentation`) | `/server/engines/{engine}[/{page}]` |
| GET | `/api/servers/:s/plugins` | grouped plugin list | `/server/plugins` |
| GET | `/api/servers/:s/status` | overview counters (traffic, connections, uptime, replication summary) | `/server/status` |
| GET/POST | `/api/servers/:s/status/variables` | all status vars with sections, alerts, descriptions, doc and related links; POST `{flush: STATUS|TABLES|QUERY CACHE, filterText…}` runs `FLUSH …;` first (the related links' actions) | `/server/status/variables` |
| GET | `/api/servers/:s/status/queries` | per-command stats | `/server/status/queries` |
| GET | `/api/servers/:s/status/processes?showExecuting=&full=&order_by_field=&sort_order=` | process list (also the auto-refresh, sent with `full`) | `/server/status/processes`, `/refresh` |
| POST | `/api/servers/:s/status/processes/:id/kill` | `KILL <id>;` (`CALL mysql.rds_kill` on RDS) → `{success, message}` | `/server/status/processes/kill/{id}` |
| GET | `/api/servers/:s/status/monitor/stream` (SSE) | live samples | `/server/status/monitor/chart` polling |
| POST | `/api/servers/:s/status/monitor/log-vars` | `{changes}` set `log_output`, `general_log`, `slow_query_log`, `long_query_time` | `/server/status/monitor/log-vars` |
| POST | `/api/servers/:s/status/monitor/slow-log` / `general-log` | `{from, to, groupSame, removeVariables}` → grouped rows | `/server/status/monitor/slow-log|general-log` |
| POST | `/api/servers/:s/status/monitor/query` | `{sql}` → EXPLAIN + profiling for log analysis | `/server/status/monitor/query` |
| GET | `/api/servers/:s/status/advisor` | `{fired, notfired, unchecked, errors}` | `/server/status/advisor` |
| GET | `/api/servers/:s/replication` | primary/replica status | `/server/replication` |
| POST | `/api/servers/:s/replication/*` | `primary/add-user`, `replica/configure`, `replica/control {action: start|stop|reset, thread?: io|sql|both}`, `replica/skip-errors {count}` | `/server/replication` actions |
| GET | `/api/servers/:s/binlog?log=&pos=&is_full_query=` | logs list + events page (MaxRows per page) | `/server/binlog` |
| GET | `/api/servers/:s/privileges/users?initial=` | `UsersOverviewResponse`: gate (superuser / grant / create user, menus feature), initials, accounts with global privileges, password, group, grant and lock state, notices | `/server/privileges` |
| GET | `/api/servers/:s/privileges/add-user?dbname=&tablename=` | `AddUserForm`: login information fields (auth plugins, this host), privileges table, "Database for user account" options | `/server/privileges?adduser=1` |
| GET | `/api/servers/:s/privileges/user?username=&hostname=&dbname=&tablename=&routinename=` | `UserProperties`: the editor at global, database (also several / wildcard), table, column or routine level — privileges table, specific rights, change password, login information / copy | `/server/privileges` edit |
| GET | `/api/servers/:s/privileges/validate-username?username=` | `{userExists}` | `/server/privileges?validate_username=1` |
| POST | `/api/servers/:s/privileges?flush_privileges=` | phpMyAdmin's form fields (`PrivForm`): `adduser_submit`, `update_privs`, `revokeall`, `change_pw`, `change_copy` (mode 1–4), `delete` (`selected_usr[]`, `drop_users_db`, `mode`), `changeUserGroup`; or `?flush_privileges=1`. `PrivActionResponse {success, message, sql, account, addUserError, reload}`; the statements are phpMyAdmin's (X40 aside) | `POST /server/privileges` |
| POST | `/api/servers/:s/privileges/export` | `{username, hostname}` or `{selected_usr[]}` → `{title, grants}` (SHOW GRANTS text) | `/server/privileges?export=1` |
| POST | `/api/servers/:s/privileges/account-lock`, `/account-unlock` | `{username, hostname}` → `ALTER USER … ACCOUNT LOCK|UNLOCK` | `/server/privileges/account-lock|unlock` |
| GET/POST | `/api/servers/:s/user-groups` | list (`UserGroupsResponse`) / add, edit (`addUserGroupSubmit`, `editUserGroupSubmit`), delete (`deleteUserGroup`) through the control user | `/server/user-groups` |
| GET | `/api/servers/:s/user-groups/users?userGroup=` / `/user-groups/form?userGroup=` | users of a group / add-edit form | `/server/user-groups?viewUsers=1`, `?addUserGroup=1`, `?editUserGroup=1` |
| GET | `/api/servers/:s/user-groups/edit-form?username=` | the overview's "Edit user group" choice | `/server/user-groups/edit-form` |

## Database scope

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/databases/:db` | database scope: visible db tab keys (with the empty-database warning), `isSystemSchema`, table count, pmadb database comment | `Menu::getDbTabs` |
| GET | `/api/servers/:s/databases/:db/tables/:t/capabilities` | table scope: visible table tab keys, `isView`, `isUpdatableView`, table comment (without `; InnoDB free`) | `Menu::getTableTabs` |
| GET | `/api/servers/:s/databases/:db/structure?pos=&sortBy=&sortOrder=` | table list with rows (exact/approx), engine, collation, size, overhead, comments, timestamps, favorites | `/database/structure` |
| GET | `/api/servers/:s/databases/:db/structure/real-row-count?table=` | exact count on demand | `/database/structure/real-row-count` |
| POST | `/api/servers/:s/databases/:db/tables/bulk` | `{tables[], action: empty|drop|analyze|check|checksum|optimize|repair|print|show-create|export|add-prefix|replace-prefix|copy-with-prefix|copy, params}` | `/database/structure/*` |
| POST | `/api/servers/:s/databases/:db/tables/show-create` | `{tables[]}` → SQL | `/database/structure/show-create` |
| GET | `/api/servers/:s/databases/:db/data-dictionary` | printable structure | `/database/data-dictionary` |
| POST | `/api/servers/:s/databases/:db/operations/*` | `rename {name, adjustPrivileges}`, `copy {target, what, createDb, addAutoIncrement, addConstraints, switch, adjustPrivileges}`, `drop`, `collation {collation, changeTables, changeColumns}`, `comment` | `/database/operations*` |
| POST | `/api/servers/:s/databases/:db/search` | `{words, mode: any|all|exact|regex, tables[], column?}` → per-table matches | `/database/search` |
| GET | `/api/servers/:s/databases/:db/search/matches?table=&...` | browse/delete URLs for a match | search results |
| GET | `/api/servers/:s/databases/:db/qbe?savedSearch=` / POST `.../qbe/generate` / `.../qbe/saved-searches` | QBE builder state, generated SQL, saved searches CRUD | `/database/qbe`, `savedsearches` |
| GET | `/api/servers/:s/databases/:db/multi-table-query/tables` / POST `.../query` | new multi-table query UI | `/database/multi-table-query*` |
| GET/POST | `/api/servers/:s/databases/:db/routines[/:name]` | list; create/edit `{type, params[], returns, definition, deterministic, definer, security, dataAccess, comment}`; drop; export; `execute {args}` | `/database/routines` |
| GET/POST | `/api/servers/:s/databases/:db/events[/:name]` | list, CRUD, `scheduler {on|off}` | `/events`, `/events/export` |
| GET/POST | `/api/servers/:s/databases/:db/triggers[/:name]?table=` | list (db or table), CRUD, export | `/triggers` |
| GET/POST | `/api/servers/:s/databases/:db/tracking` | tracked/untracked tables; create versions; activate/deactivate/drop | `/database/tracking` |
| GET | `/api/servers/:s/databases/:db/designer?page=` | tables, columns, fks, internal relations, coordinates, settings | `/database/designer` |
| POST | `/api/servers/:s/databases/:db/designer/*` | `pages (new/save/save-as/delete/open)`, `coords`, `relation (create/delete)`, `display-field`, `settings`, `tables/add` | designer actions |
| POST | `/api/servers/:s/databases/:db/schema-export` | `{format: pdf|svg|dia|eps, page?, options}` → file stream | `/schema-export` |
| GET/POST | `/api/servers/:s/databases/:db/central-columns` | list (paged); add/edit/delete; `populate {table}`; `from-table-columns` | `/database/central-columns*` |
| GET | `/api/servers/:s/databases/:db/privileges` | `DbPrivilegesResponse {gate, db, accounts}`: the users of the database (global, database / wildcard, routine rows), from the user accounts module | `/database/privileges` |
| GET | `/api/servers/:s/databases/:db/tables?names=1` | names only (pickers) | `/tables` |

## Table scope

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/databases/:db/tables/:t/meta` | columns (full definition), indexes, FKs + internal relations, display field, comments, MIME, uiprefs, engine, is view, row estimate, capabilities | `Table`, `Relation` |
| GET | `/api/servers/:s/databases/:db/tables/:t/structure` | `StructureResponse`: columns (print type, collation + description, attribute, default, comment, extra, primary/index icons, row-action availability, distinct-values and drop SQL), indexes + duplicate notices, partitions card, Information card (sizes formatted), links, config flags | `/table/structure` |
| GET | `/api/servers/:s/databases/:db/tables/:t/columns/form?fields=a&fields=b` | change form of the selected columns in table order: option lists (type catalog, attributes, default types, virtuality, charsets/collations, engines, privileges) + per column the values the form shows and the `_orig` snapshot | `/table/structure/change` |
| GET | `/api/servers/:s/databases/:db/tables/:t/columns/add-form` | option lists of the add-columns form | `/table/add-field` (form) |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/add` | `{columns[], indexes[], where: last|first|after, afterField, onlineTransaction, dryRun}` | `/table/add-field` |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/change` | `{columns[] (values + orig + moveTo + adjustPrivileges), onlineTransaction, dryRun}` | `/table/structure/save` |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/drop` | `{columns[], source: row|bulk}` (row = the /sql link, bulk = the Yes/No page) | `/sql`, `/table/structure/drop` |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/key` | `{type: PRIMARY|UNIQUE|INDEX|SPATIAL|FULLTEXT, columns[], source: row|bulk, confirmed}` → `confirm` for a bulk Primary on a table with a PK | `/table/structure/add-key`, `/primary`, `/unique`, `/index`, `/spatial`, `/fulltext` |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/move` | `{order[], dryRun}` | `/table/structure/move-columns` |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/preview` | `{op: add|change|move, body}` → `{preview}` (always a dry run of the same builders) | "Preview SQL" |
| POST | `/api/servers/:s/databases/:db/tables/:t/columns/reserved-word-check` | `{names[], table?}` → `{reserved, message}` | `/table/structure/reserved-word-check` |
| GET | `/api/servers/:s/databases/:db/tables/:t/indexes/form?index=…|create=N` | the index editor as phpMyAdmin pre-fills it | `/table/indexes` (form), `/table/indexes/rename` (form) |
| POST | `/api/servers/:s/databases/:db/tables/:t/indexes` | `{oldIndex, index: {name, choice, keyBlockSize, type, parser, comment, columns:[{name, subPart, collation}]}, dryRun}` (phpMyAdmin has no index visibility control) | `/table/indexes` |
| POST | `/api/servers/:s/databases/:db/tables/:t/indexes/rename` / `drop` | `{oldIndex, name, dryRun}` / `{name}` (drop = the /sql link) | `/table/indexes/rename`, `/sql` |
| GET | `/api/servers/:s/databases/:db/tables/:t/partitions/form` | partition editor pre-filled from SHOW CREATE TABLE | `/table/structure/partitioning` |
| POST | `/api/servers/:s/databases/:db/tables/:t/partitions/partitioning` / `maintenance` / `remove-partitioning` | `{partitioning, dryRun}` / `{operation, partition}` / — | `/table/structure/partitioning`, `/table/partition/*`, `/sql` |
| GET | `/api/servers/:s/databases/:db/create-table/form` | option lists, 4 default rows | `/table/create` (form) |
| POST | `/api/servers/:s/databases/:db/tables` | create table `{table, columns[], indexes[], comment, collation, engine, connection, partitioning, dryRun}` | `/table/create` |
| GET/POST | `/api/servers/:s/databases/:db/tables/:t/relations` | relation view payload; save `{internal:[{col, refDb, refTable, refCol}], foreign:[{name, cols[], refDb, refTable, refCols[], onDelete, onUpdate}], displayField}` | `/table/relation` |
| POST | `/api/servers/:s/databases/:db/tables/:t/operations/*` | `order {column, dir}`, `move {targetDb, targetTable, what, ...}`, `options {name, comment, engine, collation, autoIncrement, packKeys, checksum, delayKeyWrite, transactional, pageChecksum, rowFormat}`, `copy {...}`, `maintenance {action}`, `empty`, `drop`, `referential-check` | `/table/operations`, `/table/maintenance/*` |
| POST | `/api/servers/:s/databases/:db/tables/:t/search` | criteria → signed SQL + redirect to browse | `/table/search` |
| POST | `/api/servers/:s/databases/:db/tables/:t/zoom-search` | criteria → points payload; `row` fetch by PK | `/table/zoom-search` |
| POST | `/api/servers/:s/databases/:db/tables/:t/find-replace` | `{column, find, replace, regex, preview}` → preview rows or affected | `/table/find-replace`, `/table/replace` |
| GET/POST | `/api/servers/:s/databases/:db/tables/:t/tracking` | report, versions, create, activate/deactivate, delete, export SQL, snapshot | `/table/tracking` |
| GET/POST | `/api/servers/:s/databases/:db/tables/:t/chart` | data for chart from query | `/table/chart` |
| GET | `/api/servers/:s/databases/:db/tables/:t/gis?sql=&labelColumn=&spatialColumn=&format=png|svg|pdf` | visualization data / files | `/table/gis-visualization` |
| GET | `/api/servers/:s/databases/:db/tables/:t/privileges` | `DbPrivilegesResponse {gate, db, table, accounts}`: the users of the table (plus table-specific rows) | `/table/privileges` |
| GET | `/api/servers/:s/databases/:db/tables/:t/insert-form?rows=&where=&clone=` | per-column widget descriptors, functions, defaults, enum/set values, FK info | `/table/change` |
| POST | `/api/servers/:s/databases/:db/tables/:t/rows` | insert/update: `{rows:[{values, functions, nulls, where?}], afterInsert, ignore[], fkChecks}` | `/table/replace` |
| POST | `/api/servers/:s/databases/:db/tables/:t/rows/delete` | `{where[]}` | `/table/delete/rows` |
| POST | `/api/servers/:s/databases/:db/tables/:t/rows/preview` | dry run of insert/update SQL | "Preview SQL" |
| GET | `/api/servers/:s/databases/:db/tables/:t/cell?where=&column=&transform=` | raw cell bytes (BLOB download, image inline, transformation wrapper) | `/table/get-field`, `/transformation/wrapper` |
| GET | `/api/servers/:s/databases/:db/tables/:t/foreign-values?column=&search=&pos=` | FK browse popup / dropdown data (`ForeignKeyMaxLimit`, ordering) | `/browse-foreigners`, `/sql/get-relational-values` |
| GET | `/api/servers/:s/databases/:db/tables/:t/enum-values?column=` / `set-values` | option lists for grid editors | `/sql/get-enum-values`, `/sql/get-set-values` |
| GET | `/api/servers/:s/databases/:db/tables/:t/uiprefs` | validated `{sorted_col, col_order, col_visib, createTime}` (stale values removed) | `Table::getUiProp` |
| POST | `/api/servers/:s/databases/:db/tables/:t/uiprefs` | `{col_order?, col_visib?, table_create_time}` (comma lists) | `/sql/set-column-preferences` |
| GET/POST | `/api/servers/:s/databases/:db/tables/:t/normalization/*` | wizard steps (1NF 1-4, 2NF, 3NF, partial-dependencies, create tables, move repeating group, add primary) | `/normalization/*` |
| GET | `/api/servers/:s/databases/:db/tables/:t/columns?names=1` | names (pickers) | `/columns` |

## Views

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/databases/:db/views/:v` | definition (algorithm, definer, security, check option, SQL) | `/view/create` (edit) |
| POST | `/api/servers/:s/databases/:db/views` | create/alter `{orReplace, algorithm, definer, security, name, columns, as, checkOption}` | `/view/create` |
| POST | `/api/servers/:s/databases/:db/views/:v/operations/*` | `rename`, `drop`, `options` | `/view/operations` |

## SQL execution

| Method | Path | Purpose | pMA |
|---|---|---|---|
| POST | `/api/servers/:s/query` | `{sql, db?, table?, pos, maxRows?, delimiter, fromQueryBox, sig?, fkChecks?, rollback?, params? ({':name': value}), showAsPhp?, profiling? (true = on, false = off, omitted = unchanged), queryId?, noHistory?, bookmark? {label, shared, replace}}` → `{statements[], executed, db, table, ajaxReload?, reloadNavigation, sqlQuery}`; each statement has `kind` (`resultset`/`affected`/`empty`/`error`/`php`/`import`), `message`, `card` (SQL shown + `links` {editInline, edit, explain, php, refresh, profiling}), `error` (mysqlDie: static analysis, SQL, server message), `result`, `moreResults` (CALL), `profiling`, `warnings`. A `sig` that does not verify → 400 "Missing parameter: sql_query". Afterwards the request records `Current::$sqlQuery` in the SQL history (StatementHistory; `noHistory` skips it), adds the posted db/table to the recent tables (RecentTableHandling) and, with `bookmark`, stores the posted SQL once as a bookmark in the final database when the run completed | `/import` (SQL tab, console), `/sql` |
| POST | `/api/servers/:s/query/cancel` | `{queryId}` → `{killed}` (`KILL QUERY` on the connection running that request) | — (new, X14) |
| POST | `/api/servers/:s/query/simulate` | `{sql, db?, delimiter}` → `{sqlData: [{sqlQuery, matchedRows, matchedRowsSql, matchedRowsSig}] \| null, message?}` | `/import/simulate-dml` |
| POST | `/api/servers/:s/sql/format` | `{sql, singleLine}` → `{sql}` (ported Formatter) | `/database/sql/format` |
| POST | `/api/servers/:s/sql/lint` | `{sql, editorType?: event\|routine\|trigger}` → `{lints}` (fallback; the editor lints in a worker) | `/lint` |
| GET | `/api/servers/:s/sql/autocomplete?db=` | `{tables: {table: [{field, columnHint}]}}` | `/database/sql/autocomplete` |
| GET | `/api/servers/:s/sql/default-fk-check` | `{defaultFkCheckValue}` from `DefaultForeignKeyChecks` + server var | `/sql/get-default-fk-check-value` |
| GET | `/api/servers/:s/sql/form?db=&table=&sqlQuery=` | what the SQL tab renders server-side: scope, legend name, prefilled query (`DefaultQuery*` expanded), columns, FK default, profiling support, server parser context, SQL-box settings; 404 "No database selected." / "No table selected." | `/server/sql`, `/database/sql`, `/table/sql` |
| GET | `/api/servers/:s/sql/history` | `{history: rows newest first, or false, queryHistoryDB}`; `POST /query` records the last statement like `StatementHistory` (`noHistory` skips it) | `Console\History::getHistory` |
| GET | `/api/servers/:s/console/config` | `{settings (Console/* with the user preferences applied), debugSql, maxCharactersInDisplayedSql, confirm, server {versionInt, isMariaDb, sqlMode} (the lint context of the console inputs)}` | `console/display.twig` data |
| POST | `/api/servers/:s/console/config` | `{key, value}` validated like `parseValueParam` (400 "Unexpected parameter value."), stored as `Console/<key>` in the user preferences (configuration storage or session) → `{message}` | `/console/update-config` |
| GET/POST | `/api/servers/:s/bookmarks` | `?db=` list (own + shared); create `{db, label, query, shared, replace}`; `GET /:id` show; `POST /:id/delete`; `POST /:id/run {db, variables, allUsers, noHistory}` runs it through the SQL-box pipeline | bookmark forms, `/import` `id_bookmark` / `action_bookmark` |
| GET/POST | `/api/servers/:s/console/bookmarks` | console list with *Showing N bookmarks (both private and shared)*; add `{db, label, bookmark_query, shared}` → *Succeeded* / *Failed* | `/console/bookmark/refresh`, `/console/bookmark/add` |
| POST | `/api/servers/:s/query/sign` | `{sql}` → `{sig}` for building browse links (FK traversal, search redirects) | `Core::signSqlQuery` |

| POST | `/api/servers/:s/tables` | `{db}` → `{success, tables}` (`SHOW TABLES FROM`, NaturalOrder); no `db`: `{success: false, message: 'Error'}` | `/tables` (TableController) |
| POST | `/api/servers/:s/columns` | `{db, table}` → `{success, columns}` (the information_schema column query, ORDINAL_POSITION) | `/columns` (ColumnController) |

## Export

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/export/options?scope=server|database|table&format=` | plugin list and option descriptors (labels, defaults from `Export[*]`) | `/export` page |
| POST | `/api/export/jobs` | full option payload (scope, objects, structure/data per table, rows range, aliases, output, compression, format options) → `{jobId, downloadUrl}` | `/export` submit |
| GET | `/api/export/jobs/:id/download` | the stream (`Content-Disposition` from template) | output |
| GET | `/api/export/jobs/:id/text` | inline text output when "View output as text" | output as text |
| GET/POST | `/api/export/templates?type=` | list; create/update/delete/load | `/export/template/*` |
| GET | `/api/export/check-time-out` | always healthy (kept for UI parity) | `/export/check-time-out` |
| POST | `/api/export/rows` | selected rows export (`where[]`) | `/table/export/rows` |

## Import

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/servers/:s/import/page?db=&table=` | the import page view-model of the scope: plugins with their options (`Import[*]` defaults), compressions, `MaxUploadSize` label, UploadDir files, encodings, partial-import state, foreign key checks default | `/server/import`, `/database/import`, `/table/import` |
| POST | `/api/servers/:s/import/uploads` / PATCH `/api/servers/:s/import/uploads/:id?offset=n` | chunked upload (raw chunk bodies at the expected offset, capped by `MaxUploadSize`) → `{id}` / `{size}` | `$_FILES` |
| POST | `/api/servers/:s/import/jobs` | `{params: [[name, value]…] (the import form's fields), upload?: {id, name}}` → `{id}` | `/import` submit |
| GET | `/api/servers/:s/import/jobs/:id/events` (SSE) | runs the job: `progress` `{offset, total, executed}`, then `result` `{message?, echoed?, error?, statements?, reloadNavigation, db, table}` (or `failure`) | `/import`, `/import-status` |

## Transformations

| Method | Path | Purpose | pMA |
|---|---|---|---|
| GET | `/api/transformations` | overview: all output/input plugins with descriptions and MIME types | `/transformation/overview` |

## GIS

| Method | Path | Purpose | pMA |
|---|---|---|---|
| POST | `/api/gis/preview` | `{wkt | gisData}` → SVG + WKT (editor preview) | `/gis-data-editor` |

## Engine-neutral API (experimental)

Served for a server whose `Servers[i].engine` is not a MySQL-family engine (today: `postgresql`), from `apps/server/src/routes/engine.ts`; the request and response types are `packages/contracts/src/engine.ts`, and the data model of the answers (`TreeNode`, `ContainerDescription`, `BrowsePage`, `TypeInfo`, `InsertForm`, `Count`, `EngineError`) is the one of `packages/engine-api`. The design is [18 — Multi-engine](./18-multi-engine.md#contracts-paths-and-pages). phpMyAdmin has no counterpart of any of these routes.

On such a server the MySQL page routes of this document (everything else below `/api/servers/:s/`, and the agent API) answer `404 UNSUPPORTED`; on a MySQL server the routes of this section do not exist and their paths fall through to the MySQL routers. `GET /api/auth/state` lists the server with `engine: {id, label}`, and `GET /api/servers/:s` answers the same `ServerScope` with `engine`, `flavor`, `caps`, `namespaceLevels` and a `neutral` block: `{label, containers, languages, ports, definitions, user}`.

`:ns` stands for `databases/:db` or `databases/:db/schemas/:schema`; `:c` for a record container, `<innermost namespace>/<kind>s/:name` (below the schema in an engine that has schemas, below the database in one that has not) (`tables/orders`, `views/v`, `matviews/m`, `foreign-tables/f`). A reference in a query string is the JSON of an `ObjectRef` path: `[{"kind":"database","name":"shop"},{"kind":"schema","name":"public"}]`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/servers/:s/tree?parent=&kinds=&search=&pos=&limit=&grouped=&facts=` | `{nodes: TreeNode[]}`: the children of `parent` (without it, of the server), `kinds` a comma list, `limit` ≤ 1000 (default 250); each node carries `page {pos, total}` |
| GET | `/api/servers/:s/search?scope=&text=&kinds=&limit=&pos=&parts=&comments=` | `{nodes, more}`: objects of any kind whose name contains `text` below `scope`; `parts=1` answers columns as nodes of their own, `comments=1` also objects whose comment contains it (`TreeNode.match: 'comment'`); `pos` skips matches |
| GET | `/api/servers/:s/scope?ref=`, `/:ns/scope`, `/:ns/<kind>s/:name/scope` | `EngineScope {ref, level (namespace, container, object), kind, label, tabs: [{key}], features, facts, caps}` (`caps`: the capability keys of the connection that serves the scope, which are the server's except where a database is open with fewer rights, such as a SQLite file the person may read and not change): what a page of that object shows around its content |
| GET, POST, PUT, DELETE | `/api/servers/:s/marks`, `/marks/recent`, `/marks/favorites` | `EngineMarks {recent, favorites, limits, persistent}`: recently opened and favourite objects (`EngineMark {path, kind, label, icon?}`). `POST marks/recent` moves an object to the head, `DELETE` empties the list; `POST marks/favorites {…, on}` marks or unmarks one, `PUT {favorites}` replaces the list. Kept per server and login in the local store, else in the session |
| GET | `/api/servers/:s/:ns/completion` | `CompletionSchema` for the editor: containers with their fields, routines, keywords |
| GET | `/api/servers/:s/:ns/types` | `{groups: TypeGroup[]}`: the type catalogue |
| GET | `/api/servers/:s/:ns/types/describe?type=` | `TypeInfo`: representation, editor, filter operators (`{op, label, operands}`), insert functions, enum values |
| POST | `/api/servers/:s/databases/:db/spatial/display` | Capability `types.spatial`. Body `{values: (string \| null)[]}` (at most 2000 spatial values as the cells hold them). `{items: {wkt, srid, storedSrid, type, notes}[]}`: each value prepared for a map (transformed to EPSG:4326 when its reference system is not 0, 4326 or 3857, curves as segments, two dimensions) with notes saying what was done. Reads only |
| GET | `/api/servers/:s/:ns/containers/:name` | `{ref, kind}`: the container of that name in the innermost namespace, whatever its kind (a table, a view, …); `404` when there is none. For a client whose page address does not carry the kind |
| GET | `/api/servers/:s/:c` | `ContainerDescription`: fields, keys, indexes, relations, checks, row estimate, `features` |
| POST | `/api/servers/:s/:c/browse` | `{filter?, sort?, page? ({offset, limit} or {after, limit}), projection?, truncate?, count? (none, auto, exact, estimate)}` → `{columns, records: [{id, values, truncated?}], next, count}`; `id` is a record token or null |
| POST | `/api/servers/:s/:c/count` | `{filter?, mode? (auto, exact, estimate)}` → `Count {value, quality}` |
| POST | `/api/servers/:s/:c/record` | `{id}` → `{record}` whole (no truncation); `null` when the record is gone or, for a record addressed by place and content, has changed |
| GET | `/api/servers/:s/:c/insert-form` | `InsertForm`: per field its default, identity, whether it takes input and what the form starts with |
| POST | `/api/servers/:s/:c/changes/preview` | `{changes}` → `{statements: NativeQuery[]}`; nothing is run |
| POST | `/api/servers/:s/:c/changes` | `{changes, returning?}` → `{atomicity, ok, results: [{affected, id, record?, error?}], executed}`. A refusal of the server is a `200` with `ok: false` and the `EngineError` in the result; with `atomicity: 'all'` nothing is kept |
| POST | `/api/servers/:s/:c/replace/preview` | Capability `edit.findReplace`. `{field: string[], find, replaceWith?, regex?}` → `{rows: [{original, replaced, count}]}`: each distinct value of a text field that holds `find` (case-sensitive; with `regex`, which needs the capability `edit.findReplaceRegex`, the engine's own regular expression and back references), what it becomes and how many records hold it |
| POST | `/api/servers/:s/:c/replace` | Same → `{affected, executed}`: one statement replaces in every record that holds `find`. A field that does not hold text, or an empty `find`, is refused |
| GET | `/api/servers/:s/:c/definition`, `/:ns/definition`, `/definition?ref=` | `?owner=&privileges=&comments=&ifNotExists=&drop=` → `{query: NativeQuery, warnings}`: the statements that recreate a relation, a schema, a database, or any object named by `ref` (a sequence) |
| POST | `/api/servers/:s/execute`, `/:ns/execute` | `{query: {language, text}, limit? (1000), offset?, orderBy?, onError? (stop, continue), tab?, runId?, count?}` → `{statements: EngineStatementResult[], skipped, transaction, tab}`. The schema of the path is first in the search path |
| POST | `/api/servers/:s/execute/cancel` | `{tab?, runId?}` → `{cancelled}` |
| POST | `/api/servers/:s/execute/close` | `{tab}` → `{ok: true}`: ends the tab's session, an open transaction is rolled back |

**Tree.** With `grouped=1` the children of a namespace that groups its objects are group nodes (`kind: 'group'`, `group: {kinds, count}`); `tree?parent=&kinds=` then pages one group. With `facts=1` a node carries `facts` (`owner`, `comment`, `rows`, `bytes`, and of a database `encoding` and `collation`, as far as the engine has them). `icon` is a key of `TREE_ICONS`.

**Descriptions.** `ContainerDescription` has, where the engine knows them, `triggers`, `partitioning` (strategy, key, partitions with their bounds, the parent of a partition), `inheritance`, `storage`; a field its `identity`, `generatedKind`, `generationExpression` and `typeRef` (the schema and name of a type that is not built in; `nativeType` is then qualified). `definition?ref=` answers for routines and types too; a kind without a definition is `UNSUPPORTED` (`structure.definitions`). `objects/kinds` lists the kinds that can only be read (no actions) and `objects/properties` answers their facts.

**An idle tab.** `execute` with a `tab` answers `idleExpiresAt`: when the tab's session ends if it stays unused (`ConsoleIdleTimeout`, or `ConsoleTransactionIdleTimeout` while a transaction is open). `POST /api/servers/:s/execute/keep-alive {tab}` → `{alive, transaction, idleExpiresAt, expired}` counts as use. After a session was ended with a transaction open, the tab's next `execute` is `409 CONSOLE_EXPIRED` (`transactionRolledBack: true`), once. A `Count` that chose between exact and estimated carries `exactLimit` (`ExactCountLimit`). `GET /api/servers/:s` has both in `neutral`: `console {idleTimeout, transactionIdleTimeout}` and `exactCountLimit`.

**Bounds of a result.** `execute` takes `truncate` (default 1048576): the most characters (bytes, for binary data) a cell holds. A cut cell is listed in the statement's `truncated` as `[row, column]`. A result whose cells pass 32 MiB together ends there with `hasMore`. `ExecTimeLimit` cancels a statement that runs longer (`57014`). A login runs at most eight console sessions (`409` when all are busy) and four exports and imports at once (`409`).

**Counting a result.** `execute` with `count: true` adds `total` to every statement that was paged (the rows of the whole result), or `totalError` when counting failed; the statement's own result stands either way.

**Filters.** A tree of `{and}`, `{or}`, `{not}`, `{field, op, value? | values?}` and `{raw: NativeQuery}` (capability `filter.raw`). `op` is one the field's type declares (`types/describe`); an operator with two operands or a list takes `values`.

**Record tokens.** The `id` of a record is `<signature>.<engine identity>`: the engine's `RecordId` signed (HMAC-SHA-256 with the session's secret and `blowfish_secret`, over the login's user, the container and the identity). It is valid for the login and the container it was issued for and is sent back unchanged in `record` and `changes`; any other token is a `400 VALIDATION` before the engine sees it. No predicate in a query language crosses the API.

**The console.** A script is split by the engine and run statement by statement; each result has the statement's `text`, `start` and `end` in the script, `type`, `effect`, `reloads`, `columns`, `rows`, `documents` (the result of an engine without fixed columns; null for rows), `hasMore`, `affected`, `message`, `notices` and `error`. An error's `position` is the zero-based offset in the statement and `scriptPosition` the same in the script. A statement that can be limited is run with `limit` and `offset` (`paged: true`). `editable` is set when the rows are records of one container and its key is among the columns: its `ids` are record tokens for that container's `changes`. With `tab` (capability `query.session`) the statements run on one session that is kept between requests (temporary tables, settings and an open transaction stay; `transaction` reports `idle`, `open` or `failed`) until `execute/close`, the logout or ten idle minutes; a tab runs one request at a time (`409`). `execute/cancel` stops what a tab, or a run named by `runId`, is executing.

**Signing on.** A failed `POST /api/auth/login` on such a server carries, next to `message`, the parts the server gave: `engine`, `kind`, `serverMessage`, `sqlstate`, `detail`, `hint` (none under `hide_connection_errors`). The `401 AUTH_REQUIRED` of a `signon` server without a session, of any engine, carries `signon: {url, returnParam}`: where the browser signs on for that server, and the query parameter that takes the address to come back to (`null` for another application's page). [18 — One sign-on, several servers](./18-multi-engine.md#one-sign-on-several-servers).

**Errors.** An error of the engine is `ENGINE_ERROR` with `engine`, `kind` (the `ErrorKind` of `packages/engine-api`), `message`, and when the server gave them `detail`, `hint`, `sqlstate`, `position` and `docUrl`. The status follows the kind: `auth` 401, `permission` 403, `not-found` 404, `conflict` 409, `connection` 502, `timeout` 504, anything else 400 (`syntax`, `constraint`, `invalid-value` for a value that cannot be one of its type, `other`). `UNSUPPORTED` (404) is a request for something the server's engine, or this connection, does not have; `capability` names the missing capability key or port.

### The configuration store

For the servers of this section the things phpMyAdmin keeps in its configuration storage are kept in BetterMyAdmin's own store ([doc 22](22-configuration-store.md)); types in `packages/contracts/src/engine-store.ts`. The routes of a person's own data are the ones the MySQL pages use, served for every engine: `bookmarks`, `bookmarks/:id`, `bookmarks/:id/delete`, `console/bookmarks`, `sql/history`, `prefs`, `prefs/option`, `prefs/reset`, `preferences/…` (with `preferences/two-factor`) and `console/config` (see [SQL execution](#sql-execution) and [Preferences and page settings](#preferences-and-page-settings)). `bookmarks/:id/run` stays a MySQL page route.

Every answer of the shared features has `available`: false without a `DataDir`, where a write is `404 UNSUPPORTED` (`capability: 'store'`).

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/servers/:s/bookmarks/:id/resolve` | `{variables?}` → `{bookmark, query}`: the statement with its variables filled in, for a page that runs it itself. Every engine. |
| POST | `/api/servers/:s/execute`, `/:ns/execute` | `history: true` adds the script, once it ran without an error and with secrets redacted, to the person's query history (`GET sql/history`). |
| GET | `/api/servers/:s/databases/:db/central-columns?pos=&limit=&filter=` | `EngineCentralColumns {available, columns, total, pos, limit}` |
| POST | `/api/servers/:s/databases/:db/central-columns` | `{column: {name, type, nullable?, default?, collation?, extra?}}` → `EngineCentralColumnsResult {ok, changed, skipped, message}`; a name that is on the list is `ok: false` |
| POST | `/api/servers/:s/databases/:db/central-columns/update` | `{original, column}`; `404` for a name that is not on the list |
| POST | `/api/servers/:s/databases/:db/central-columns/delete` | `{names}` |
| POST | `/api/servers/:s/:c/central-columns` | `{action: 'add' \| 'remove', columns}`: columns of the container, as the catalog describes them |
| GET | `/api/servers/:s/:c/transformations` | `EngineTransformations {available, editable, enabled (BrowseMIME), columns, fields, mimeTypes, display, input}`: what is stored per column and the plugins this server offers |
| POST | `/api/servers/:s/:c/transformations` | `{column, mimetype?, transformation?, transformationOptions?, inputTransformation?, inputTransformationOptions?}`; everything empty removes it. `400` for a plugin that is not offered, `404` for an unknown column, `403` for a login that may not alter the container (where the engine has no form to alter it: may not write its records) |
| GET | `/api/servers/:s/:c/tracking` | `EngineTrackingPage {available, tracked, versions, console}`; `403` for a login that may not read the container |
| POST | `/api/servers/:s/:c/tracking/versions` | `{structure?, data?}`: a new version with a snapshot of the container |
| POST | `/api/servers/:s/:c/tracking/toggle` | `{version, active}` |
| POST | `/api/servers/:s/:c/tracking/versions/delete` | `{version}`: the version and its log |
| POST | `/api/servers/:s/:c/tracking/report` | `{version, kind? (structure, data, both), from?, to?, users?}` → `EngineTrackingReport {version, entries, snapshot, definition}` |
| POST | `/api/servers/:s/:c/tracking/entries/delete` | `{version, id}`: one line of the log |
| GET | `/api/servers/:s/databases/:db/tracking` | `EngineTrackedTables {available, tables}`: the containers of the database that have a version, with their newest |

`POST :c/changes` and `:c/changes/preview` apply the input transformations of the container's columns to the typed values first; a value one refuses is `400 VALIDATION` and nothing is written. The scope of a database carries the tab keys `central_columns` and `tracking`, that of a container `tracking` (for a login that may read it), when the store exists.

### Administration

`apps/server/src/routes/engine-admin.ts` and `engine-compare.ts` (compare, replication actions), contracts `packages/contracts/src/engine-admin.ts` and `engine-compare.ts`. A route exists for a connection when the engine has the port and the connection the capability (the port's key, or the one named); otherwise `404 UNSUPPORTED`. `[db]` is an optional `databases/:db/` prefix that chooses the database the statements run in. Whatever changes something has a preview that returns `{statements: NativeQuery[]}` and runs nothing; the route that applies answers the statements it ran. A password is masked in both, in the query log and in errors. Changes of an engine's own shape (`change`, `target`, option values) are checked by the engine: a `400 VALIDATION` names the member.

| Method | Path | Capability | Purpose |
|---|---|---|---|
| GET | `/accounts` | `accounts` | `{accounts: AccountSummary[], changeKinds, current}`: roles or users with their attributes under `native` |
| GET | `/accounts/one?name=` | `accounts` | `{account}` or `404` |
| POST | `/accounts/changes/preview`, `/accounts/changes` | `accounts` | `{change: {kind, …}}` → `{statements}`. PostgreSQL kinds: `create-role`, `alter-role`, `drop-roles`, `membership`, `setting`, `privilege`, `default-privilege`, `reassign-owned`, `drop-owned` |
| POST | `/accounts/own-password` | `accounts.changeOwnPassword` | `{password}` → `{ok}`; the server receives a SCRAM verifier, never the password |
| GET | `[db]/accounts/grants?account=` | `accounts` | `ResultTable`: what an account (default: the session's) was granted in the database |
| GET | `[db]/accounts/default-privileges` | `accounts` | `{entries, objects}` |
| POST | `[db]/privileges` | `accounts` | `{target: {kind, …}}` → `PrivilegeReport {owner, explicit, entries, available}` of one object |
| GET | `/activity` | `activity` | `{columns, rows, idColumn, can: {cancel, terminate, locks}}` |
| GET | `/activity/locks` | `activity` | `ResultTable` |
| POST | `/activity/cancel`, `/activity/terminate` | `activity.cancel`, `activity.terminate` | `{id}` → `{ok}` |
| GET | `[db]/settings` | `settings` | `{settings: SettingRow[], scopes, canReload}` |
| GET | `/settings/stored` | `settings` | `{stored: [{database, account, name, value}]}`: per-database and per-role settings |
| POST | `[db]/settings/preview`, `[db]/settings/apply` | `settings.write` (scope `system`) | `{name, value \| null, scope?}` → `{statements}`; `value: null` resets. Scopes: `{level: 'system'}` (ALTER SYSTEM), `{level: 'stored', database, account}` (ALTER DATABASE / ROLE … SET). A session-level change is not offered: a pooled connection would keep nothing |
| POST | `/settings/reload` | `settings.write` | `{ok}` |
| GET | `/status` | `status` | `StatusSnapshot` |
| GET | `/status/databases` | `status` | `ResultTable`: counters per database |
| GET | `/status/charts` | `status` | `{charts: [{id, label, unit, series: [{key, label, kind, of?}]}]}`: the monitor's lines over keys of the snapshot; `kind` is `value`, `rate` (change per second) or `ratio` (percentage of `key` in `key` + `of`) |
| GET | `/status/advisor` | `status.advisor` | `{findings: [{id, label, severity, value, justification, recommendation, settings?}]}`: the rules that hold, most severe first (PostgreSQL: docs/reference/postgresql-advisor.md) |
| GET | `[db]/status/statements?orderBy=&limit=` | `status.statements` | `{orders, table \| null}`; `null` when the server does not collect statement statistics in that database |
| GET | `/databases/:db/maintenance`, `/databases/:db/schemas/:schema/maintenance` | `maintenance` | `ResultTable`: per relation dead rows, last vacuum and analyze, age |
| POST | `/databases/:db/maintenance/operations` | `maintenance` | `{ref}` → `{operations: [{id, label, options?: PropertySpec[]}]}` for that object |
| POST | `/databases/:db/maintenance/preview` | `maintenance` | `{ref, operation, options?}` → `{statements}` |
| POST | `/databases/:db/maintenance/run` | `maintenance` | same → `{statement, ok, notices, table, message, ms, error}`; a refusal of the server is a `200` with `ok: false` |
| GET | `[db]/explain/options` | `query.explain` | `{options: PropertySpec[]}` for this server version |
| POST | `/explain`, `/:ns/explain` | `query.explain` | `{query, analyze?, options?, preview?}` → `{statement, result}`; `result` is `ExplainResult` (`tree`, `table` or `json`). With `analyze` a statement that changes data is rolled back |
| GET | `[db]/replication` | `replication` | `ReplicationReport {state, sections: [{id, label, table}]}` |
| GET | `[db]/replication/actions` | `replication` | `{kinds: [{kind, label, actions: [{id, label, properties}]}]}`. PostgreSQL: `publication` (create, alter, drop), `subscription` (create, enable, disable, refresh, alter, drop), `slot` (create, drop) |
| POST | `[db]/replication/actions/preview`, `[db]/replication/actions/apply` | `replication` | `{kind, action, name?, values}` → `{statements}`; a subscription's connection string is masked in the answer and the log. Each statement runs alone (several cannot run in a transaction) |
| GET | `/transfer/globals/options` | `export.globals` | `{options: PropertySpec[]}` (PostgreSQL: `roles`, `tablespaces`, `passwords`, `databaseSettings`, `privileges`, `comments`). Server level |
| POST | `/transfer/globals` | `export.globals` | `{options?}` → `{script, warnings, filename}`: what belongs to the server and not to one database (PostgreSQL: roles, memberships, role settings, tablespaces), as one script. `warnings` says what was left out, such as password hashes the role may not read |
| GET | `/compare/options` | `structure.compare` | `{options: PropertySpec[]}` (PostgreSQL: `drop`, `owner`, `comments`, `lowLock`, `concurrently`) |
| POST | `/compare` | `structure.compare` | `{source: {server?, path}, target: {path}, options?}` → `{differences: [{change, kind, name}], statements: [{query, safety, note, object}], warnings, refused}`: what makes the target like the source, and nothing is run. `path` is `[database]` or `[database, schema]`, the same depth on both sides. The target is the route's server; `source.server` names another configured server of the same engine the session is signed in to (`401` otherwise) |
| GET | `/databases/:db/designer?page=&schema=` | — | The Designer of a database or of one schema (`EngineDesignerResponse`, `packages/contracts/src/engine-designer.ts`; route file `engine-designer.ts`): tables with columns and keys, references per column pair, the page asked for or the first saved one. `relationsEditable`, `relationRules`, `pageStore` (`local` or `session`), `truncated` |
| GET | `/databases/:db/designer/pages`, `/designer/table?db=&table=`, `/designer/names?owner=` | — | The saved pages of the login on this database; one table (`db` is its schema); the schemas of the database, or the tables of one |
| POST | `/databases/:db/designer/save-page`, `/designer/delete-page`, `/designer/setting` | — | As the MySQL Designer's routes of the same names; pages are kept in the local store (`saved_pages`), in the session without a `DataDir` |
| POST | `/databases/:db/designer/relation` | `objects.foreignKey`, `ddl.preview` or `structure.alter` | `{action: 'add', apply, source: {owner, table, field}, target: {…}, onDelete?, onUpdate?}` or `{action: 'drop', apply, owner, table, constraint}` → `{statements}`; `apply: false` runs nothing |
| GET | `[db]/objects/kinds` | `ddl` | `{kinds: ObjectKindSpec[]}`: per kind its properties, create and drop options. Each kind's `actions` are the ones the connection has the capability for (`structure.create`, `structure.alter`, `structure.rename`): a database that is open read-only lists its kinds without actions. PostgreSQL: database, schema, extension, sequence, table, index, constraint, view, routine, trigger, policy, rule, type, event trigger, the foreign-data kinds (`foreign-data-wrapper`, `foreign-server`, `user-mapping`, `foreign-table`; secrets in options are masked) and kinds that are read, scripted and dropped only (collation, cast, language, operator, operator class and family, aggregate, text search objects, statistics, access method, conversion, transform, publication) |
| POST | `[db]/objects/list` | same | `{parent, kind}` → `{objects}` |
| POST | `[db]/objects/properties`, `/definition`, `/dependencies` | same | `{ref}` → `ObjectProperties`, `{statements}`, `{dependsOn, dependents}` |
| POST | `[db]/objects/changes/preview` | `ddl.preview` | `{ref, before, after, options?}` → `{statements}`; `before: null` creates, `after: null` drops |
| POST | `[db]/objects/changes` | `structure.create` (a create), `structure.alter` | same → `{statements}` as run. A drop that other objects depend on is `409` unless the drop option says cascade |
| POST | `[db]/objects/copy/options` | `structure.duplicate` | `{ref}` → `{options: PropertySpec[], contents}`: the switches of a copy of a table or a database (PostgreSQL, a table: `dropTarget`, `ownSequences`, `foreignKeys`, `privileges`) and the contents it is copied with (`structure_and_data`, `structure`, `data`) |
| POST | `[db]/objects/copy/preview` | `structure.duplicate` | `{source, target, content, options?}` → `{statements, byDump}`; runs nothing. `byDump`: the copy goes through the dump of the source loaded into the target (a database's structure only, a database another connection is using, a table into another database under the same schema and name) |
| POST | `[db]/objects/copy` | `structure.duplicate` | same → `{statements, byDump}` as run. An engine whose port has `copiesBetweenDatabases` (SQLite) copies a table into another database itself, under any name: `byDump` is false and the statements are the whole copy; a target database the person may not change is `403`, one the server does not offer them is `404`. A database is copied on the server's route (no `db`); a target that exists is `409`; a database created for a dump that then fails is dropped |
| POST | `[db]/objects/empty/preview`, `[db]/objects/empty` | `structure.empty` | `{ref}` → `{statements}`: every record of a table is removed and the table stays (`DdlPort.empty`; SQLite: `DELETE FROM`). The preview runs nothing |
| POST | `[db]/objects/normalize/facts` | `structure.normalize` | `{ref}` → `{primaryKey}` of a table |
| POST | `[db]/objects/normalize/dependencies` | `structure.normalize` | `{ref}` → `{dependencies: [{determinant, dependents}]}`: 2NF, the fields a part of a composite primary key decides in every record (empty for a key of one field or a table without records) |
| POST | `[db]/objects/normalize/preview`, `[db]/objects/normalize` | `structure.normalize` | `{ref, step}` → `{statements}`; `step` is `{kind: 'move-group', key, group, target, field}` (1NF: the non-null values of the group become the records of `target`) or `{kind: 'split', key, dependents, target}` (2NF/3NF: `target` keyed by `key`, the dependents leave the table). A step runs in one transaction |

### Export and import

`apps/server/src/routes/engine-transfer.ts`, contracts `packages/contracts/src/engine-transfer.ts`. Nothing is held in memory: an export is a stream from the server's cursor to the response, an import reads the request body as it arrives.

| Method | Path | Capability | Purpose |
|---|---|---|---|
| GET | `/databases/:db/transfer/options` | any of the four | `{dump, import, bulk, compressions, filenameTemplates, maxUploadSize}`: the `PropertySpec[]` of the dump and of a script import, the bulk formats with theirs; `compressions` follows `GZipDump` and `ZipDump` |
| POST | `/databases/:db/export` | `export.nativeDump` (`kind: 'dump'`), `export.bulk` (`kind: 'bulk'`) | `{kind: 'dump', objects?, options?, compression?, filename?}` or `{kind: 'bulk', source: {container, fields?} \| {query}, format, options?, compression?, filename?}` → `{id, filename, mimeType}`. `objects` are schemas or relations of the database; empty is the whole database. `filename` is a template (`@SERVER@`, `@DATABASE@`, `@TABLE@`, strftime), default `Export.file_template_database` / `file_template_table` |
| POST | `/databases/:db/export` with `source: {query}` | `export.bulk` | The whole result of one statement, not the page a grid shows: `format: 'csv'` or `'json'` (an array of objects by column name; `transfer/options.resultFormats` lists them). Same ticket and download |
| GET | `/transfer/download/:id` | | The file as an attachment, once, within ten minutes, for the login that asked. An error before the first byte is the usual JSON error; `ExecTimeLimit` or closing the request cancels the statement on the server |
| POST | `/databases/:db/import?onError=&options=` | `import.nativeDump` | Body: the script (plain or gzip, any content type but a form), up to `MaxUploadSize`, decompressed up to `Import.MaxDecompressedSize`. Answer: `application/x-ndjson`, one `EngineImportEvent` per line (`progress`, `issue` with the line of the statement, `notice`, and last `done {ok, statements, records, errors}` or `failed {error}`). COPY blocks are streamed to the server. `options` (JSON): `singleTransaction`, `ignoreConnect`, `ignoreOtherCommands` |
| POST | `/:c/import?format=&fields=&options=` | `import.bulk` | Body: the file (`csv` or `text`, plain or gzip) → `{records}`; one COPY, all or nothing |
| POST | `/:c/import?format=ods\|xml\|mediawiki&fields=&options=` | `edit.rows` | Body: an OpenDocument spreadsheet (`options.columns`: the first row names the columns), phpMyAdmin XML or a MediaWiki table → `{records}`. The server reads the first table of the file with phpMyAdmin's import plugins and inserts its rows through the data port, 500 per change set; the file's column names pick the fields when all of them are fields, else its columns go in field order. The text `NULL` (or `options.null`) is NULL |

A zip holds one entry and is written without ZIP64: an export of more than 4 GiB as zip is refused when it gets there (gzip has no limit).

## Response envelope for `POST /query` (abridged)

```ts
type QueryResponse = {
  scope: { server: number; db?: string; table?: string }           // may change after USE
  statements: Array<{
    sql: string; signed: string; sig: string; kind: StatementKind;  // see features/09 flags table
    executed: Executed[];                                            // the actual SQL incl. LIMIT/COUNT
    message: { type: 'success'|'notice'|'error'; text: string; affectedRows?: number; errno?: number; docUrl?: string };
    result?: {
      fields: Field[];                                               // name, orgName, table, orgTable, type, flags, length, renderer, editable, isKey, fk?, transformation?, comment?, truncated?
      rows: Array<Array<null | string | number | { b64: string; bytes: number }>>;
      rowCount: number; totalRows: number | null; approximate: boolean; pos: number; maxRows: number | 'all';
      uniqueKey: { table: string; columns: string[] } | null;        // for WHERE building
      editable: boolean; reason?: string;                            // e.g. view / no single table / information_schema
      sort: Array<{ col: string; dir: 'ASC'|'DESC' }>; rememberedSort?: boolean;
      operations: { print: boolean; export: boolean; chart: boolean; createView: boolean; bookmark: boolean; copyClipboard: boolean };
      profiling?: ProfilingRow[]; explain?: Row[]; warnings?: Warning[];
      timing: { ms: number };
    };
  }>;
  historyId?: number;
};
```
