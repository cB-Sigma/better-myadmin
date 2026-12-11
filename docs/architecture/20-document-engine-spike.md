# Document engine spike

The [multi-engine design](18-multi-engine.md) names a document database as the test of whether its interfaces are engine-neutral or only "SQL with two dialects", and asks for a throwaway implementation before the interfaces are frozen. This is the report of that spike: a MongoDB engine written against `@bettermyadmin/engine-api` revision 1, run through the shared conformance suite against a real server, and the list of what in the interfaces, the suite, the server routes and the web groundwork had to be bent, or could not be bent, to make it fit.

The code is in `spikes/engine-document/`. It is not a product and does not ship: see [what the spike is not](#what-the-spike-is-not).

## Summary

- The **core data model fits**. `ObjectRef` with engine-defined segment kinds, the `Cell` envelope (`map`, `list`, tagged scalars), field paths, the filter tree, change sets with `unset` and `replace`, opaque record identities, the error kinds, the tree node model, `provenance`, the capability set and the serialisable session all carried a document database without a change.
- The engine passes **45 of the 49** conformance tests. The other 4 fail on an assumption of the suite, not on a defect of the engine, and are declared as known violations with the reason.
- To pass those 45 the engine had to be run in a mode nobody would use it in (collections with closed validators, records flattened to columns, `_id` hidden). The suite cannot test a document engine in its natural mode; 18 further tests of the spike's own do.
- **Three things block** a document engine today: the only query-language port is `sqlLanguage`, whose members are SQL; the neutral HTTP routes have a record container only below a schema; the console's result contract has columns and rows only. All three are small changes to revision 2 and none touches the MySQL or PostgreSQL engines' behaviour.
- The out-of-process bridge works and costs about 0.06 ms per round trip on a pipe, 0.6 ms on a page of 50 documents. The licence position of the bridge needs a lawyer before anything is distributed; the questions are [listed](#licence-analysis-of-the-bridge-boundary).

## What was built

| Part | Path | Licence | Depends on |
|---|---|---|---|
| Bridge | `spikes/engine-document/bridge/bridge.mjs` | Apache-2.0 (its own program) | `mongodb` 7.9.0 and its `bson` (Apache-2.0), installed with `npm` in that directory |
| Engine | `spikes/engine-document/engine/src/` | GPL-2.0-only | `@bettermyadmin/engine-api` only; Node built-ins |
| Tests | `spikes/engine-document/engine/test/` | GPL-2.0-only | the conformance suite, vitest of the workspace |

The engine implements `Connector` and `Session`, the capability set, `Catalog`, `TypeCatalog`, `DataPort`, and a query-language port for database commands written as Extended JSON. It has no BSON library: it reads and writes canonical Extended JSON (plain JSON) with its own code, under 300 lines, in `engine/src/ejson.ts`.

Neither directory is a package of the pnpm workspace (`pnpm-workspace.yaml` lists `apps/*`, `packages/*`, `tools/*`). That is deliberate. As a workspace package the bridge would put an Apache-2.0 dependency into the one lockfile and into `pnpm licenses list`, and keeping it out of the production scope would rest on a flag. Outside the workspace it cannot reach a shipped dependency tree by any path: the engine resolves `@bettermyadmin/engine-api` through `tsconfig.json` `paths` and a vitest alias, and the bridge has its own `package.json`, `package-lock.json` and `node_modules`.

Design choices that matter for the findings:

- **Records.** `createDocumentEngine({ shape })` chooses what `browse` answers: `'documents'` (the default: `columns: null`, each record a `CellMap`) or `'table'` (columns from the described fields, each record a row). `hideSystemKey` leaves `_id` out of descriptions and records.
- **Cells.** A value whose type is the one the reader expects is bare text; any other is a tagged cell with its BSON type: `{ t: 'int', v: '36' }`, `{ t: 'objectId', v: '507f…' }`. The expected type is the declared or inferred type of the field, or string where nothing describes the field. Documents are `map` cells, arrays `list` cells, binary data binary cells.
- **Description.** Declared from a `$jsonSchema` validator when the collection has one (`provenance: 'declared'`), otherwise inferred from a sample of 100 documents (`'inferred'`, nested paths to depth 3, a field of several types is `mixed`), `'none'` for an empty collection.
- **Identity.** `d1.<base64url of the canonical Extended JSON of _id>.<digest>`: the type of the key is part of the identity, so `5` and `"5"` are different records.
- **Changes.** Each change is one `insert`, `update` or `delete` database command; `preview` returns the same command text `apply` runs. Atomicity is `'each'` (a standalone server has no transactions).
- **Cancel.** Every operation carries the session's tag as its `comment`; `Connector.cancel` finds operations with that comment in `$currentOp` and kills them.

## Conformance results

MongoDB 8.3.18 in Docker (`mirror.gcr.io/library/mongo:8`, standalone, authentication on, host port 27117). Run with `pnpm exec vitest run --config spikes/engine-document/engine/vitest.config.ts`.

| Suite | Tests | Passed | Known violations | Failed |
|---|---|---|---|---|
| Shared conformance suite (`engine/test/conformance.dbtest.ts`) | 49 | 45 | 4 | 0 |
| Document mode against the server (`engine/test/document.dbtest.ts`) | 9 | 9 | | 0 |
| Cells, filters, identities, command language (`engine/test/unit.test.ts`) | 9 | 9 | | 0 |

By section of the shared suite:

| Section | Tests | Passed | Known violations |
|---|---|---|---|
| Engine object and capabilities | 6 | 6 | |
| Catalogue | 9 | 8 | 1 |
| Browsing and counting | 10 | 10 | |
| Change sets | 11 | 9 | 2 |
| Type catalogue and cell fidelity | 6 | 6 | |
| Native queries and errors | 6 | 5 | 1 |
| The violations list itself | 1 | 1 | |

The four violations, each an assumption of the suite (`packages/engine-api/src/conformance/suite.ts`):

| Test | Line | Why it cannot pass |
|---|---|---|
| describes a container: fields in order, representations, keys | 406 | Expects the primary key to be the fixture's field `id` (line 420) and the container `tags` to have no key (422). Every collection has the key `_id`; a field of the fixture can be a unique key, never the primary one, and no collection is keyless. |
| follows a record whose key changes | 824 | Expects the identity to change when the key field changes and the old identity to stop working. The identity is the immutable `_id`: it addresses the record whatever changes. |
| edits records of a container without a key, one record at a time | 1006 | Without `edit.keyless` it expects records of `tags` to have no identity; with it, identities that change with the values. Neither is true: every record has a stable identity. |
| runs a native query and yields columns, rows and an end | 1380 | Expects `['columns', 'rows', 'done']` (line 1387). A command yields `documents`, which `ResultItem` has but the suite does not accept. |

What the 45 needed that a real document engine would not do:

1. **Table shape.** Line 526 requires `BrowsePage.columns` to be the fixture's fields and values in column order. The suite never accepts `columns: null`.
2. **`_id` hidden.** The suite compares the field lists and records with the fixture exactly; a system field the engine adds fails every such comparison.
3. **Closed validators.** Line 589 and 944 require a filter, sort or change on a field the container "does not have" to be refused. In a collection any field may exist; the engine only has grounds to refuse when the validator says `additionalProperties: false`, so the loader creates every fixture collection that way.
4. **A database must exist.** Line 1425 requires opening a session in a missing namespace to fail with `not-found`. A MongoDB database exists as soon as something is written to it; the engine asks `listDatabases` on every `open` to satisfy the test.
5. **Absent is null.** In table shape a field a document lacks is the cell `null`: the row has no way to say "absent".
6. **References.** The fixture's reference (`fixture.ts:106`) is not loaded; the tests of it pass because they are conditional on the engine describing relations.

## What fitted unchanged

| Part of revision 1 | How the document engine used it |
|---|---|
| `ObjectRef`, engine-defined kinds, `NAMESPACE_KINDS` | `[database, collection]` and `[database, collection, index]`; `namespaces: ['database']` |
| `Cell`: `MapCell`, `ListCell`, `TaggedCell`, `BinaryCell` | Every BSON value round-trips with its type; the suite's fidelity tests pass for 17 types |
| `FieldPath` | `['address', 'city']` in descriptions, filters, sorts, projections, `set`, `unset`, `truncated` |
| `Filter` tree, operators from the type catalogue | Compiles to a query document; `hasField`, `sizeIs`, `regex` are just operator names |
| `ChangeSet`: `set`, `unset`, `replace`, `FieldValue.fn` | `$set`, `$unset`, replacement update; `fn: 'now()'` supplies the server's clock |
| `RecordId` as an opaque string | Carries the typed `_id`; the server's signature over it (`apps/server/src/engines/http.ts:251`) needs nothing from the engine |
| `BrowsePage.columns: null`, `RecordData.values: CellMap` | The documents shape |
| `ContainerDescription.provenance` | `declared`, `inferred`, `none` are exactly the three cases |
| `atomicity: 'each'`, per-change results | Standalone server |
| `EngineError` kinds | 25 server error codes map onto the existing kinds; one gap ([I13](#interface-findings)) |
| `TreeNode` with `features` and `icon` | Databases, collections, views, indexes; nothing in the model is relational |
| `Session`, `SessionTarget`, `OpenRequest` as plain data | The session's target is `{ conn, tag }`; nothing held in the GPL process is a driver object |
| `capabilities()` and `staticCapabilities` | 11 keys of the existing vocabulary describe the engine |
| `ResultItem` `documents` | What a command yields |
| `QueryLanguage.editor: 'json'` | Already in `EDITOR_LANGUAGES` |

## Interface findings

Severity: **blocks** (a document engine cannot be served without the change), **awkward** (it works by pretending or by losing something), **cosmetic** (a name or a comment). "Rev 2" says whether the change should go into revision 2 before the freeze.

Paths are below `packages/engine-api/src/` unless they start with `apps/` or `packages/`.

| # | Finding | Where | Severity | Rev 2 |
|---|---|---|---|---|
| I1 | The only query-language port is `sqlLanguage`; its required members are SQL | `features.ts:17`, `features.ts:123-158` | blocks | yes |
| I2 | "Has a console" is spelled `query.sql` | `capabilities.ts:19`, `capability-ports.ts:16` | blocks | yes |
| I3 | `EngineDescriptor.quoteIdentifier` is required | `descriptor.ts:25` | awkward | yes |
| I4 | A browse request cannot ask for a shape | `model.ts:121` | awkward | yes |
| I5 | `ColumnMeta.source.field` is a name, not a path | `query.ts:42` | awkward | yes |
| I6 | A key that every container has and no one declared; `edit.keyless` mixes two facts | `model.ts:81`, `capabilities.ts:31`, `suite.ts:1011` | awkward | yes |
| I7 | A row cannot say a field is absent | `cell.ts`, `model.ts` (`RecordData`) | awkward | yes |
| I8 | A bare-text filter value has no type on a field nothing describes | `filter.ts:23-28` | awkward | yes (document it) |
| I9 | "A field the container does not have" is an error | `suite.ts:589`, `suite.ts:944` | awkward | yes (suite) |
| I10 | The suite accepts a native result only as columns and rows | `suite.ts:1387` | awkward | yes (suite) |
| I11 | The suite cannot hold a document engine's natural mode | `conformance/fixture.ts`, `suite.ts:526` | awkward | yes (suite) |
| I12 | A field name containing `.` or starting with `$` | `filter.ts:10`, `model.ts:87` | awkward | no |
| I13 | No error kind for a value the engine refuses before sending | `errors.ts:2-14` | awkward | yes |
| I14 | `openDedicated` and `query.session` assume a server-side session | `ports.ts:137` | cosmetic | no |
| I15 | `StatementInfo.type` is "upper case, one word" | `features.ts:58` | cosmetic | yes (comment) |
| I16 | `EngineError.sqlState` | `errors.ts:30` | cosmetic | no |
| I17 | `InsertFormField` and `FieldValue.useDefault` assume declared defaults | `model.ts:185-196`, `change.ts:46` | cosmetic | no |
| I18 | No representation for an identifier value | `query.ts:15` | cosmetic | optional |
| I19 | An opening session in a namespace that does not exist must fail | `suite.ts:1425` | cosmetic | yes (suite) |
| I20 | `TypeCatalog.describe` takes a type name; a field of several types has none | `ports.ts:186` | cosmetic | no |

### I1. One language port, and it is SQL (blocks)

`FeaturePorts` has `sqlLanguage: SqlLanguagePort` and no other language port, and `defineEngine` refuses a feature key outside the list. `SqlLanguagePort` requires `quoteIdentifier`, `quoteLiteral`, `qualify` and `compileFilter(): Promise<string>`; none has a meaning for a language that is not text with identifiers in it. The spike implements `split`, `classify`, `rewrite` and `compileFilter` in `engine/src/language.ts` and has nowhere to register them: `engine.feature('sqlLanguage')` is `null`, and `apps/server/src/engines/execute.ts:49` and `:219` then run the whole text as one statement, unclassified and unpaged.

Split the port: what the console needs of any language, and what only SQL has.

```ts
/** What the console needs of an engine's query language, whatever the language is. */
export interface QueryLanguagePort {
  /** The language this port reads: a `QueryLanguage.id` of the descriptor. */
  readonly language: string
  split(text: string, s: Session): StatementPart[]
  classify(text: string, s: Session): StatementInfo
  rewrite(text: string, opts: RewriteOptions, s: Session): string | null
  /** The filter as text of this language: a WHERE clause, a query document. */
  compileFilter(filter: Filter, container: ContainerDescription, s: Session): Promise<string>
  format?(text: string): string
  lint?(text: string, s: Session): Promise<LintIssue[]>
}

/** SQL on top of it: names and literals as text, and results that are rows of a table. */
export interface SqlLanguagePort extends QueryLanguagePort {
  quoteIdentifier(name: string): string
  quoteLiteral(value: string, s: Session): string
  qualify(ref: ObjectRef): string
  editableSource(text: string, columns: readonly ColumnMeta[], s: Session, catalog: Catalog): Promise<ObjectRef | null>
}

export interface FeaturePorts {
  queryLanguage: QueryLanguagePort   // new
  sqlLanguage: SqlLanguagePort       // stays; an engine that has it answers `queryLanguage` with the same object
  // …
}
```

`execute.ts` reads `queryLanguage` for `split`, `classify` and `rewrite`, and `sqlLanguage` only for `editableSource`. The SQL engines add one line each.

### I2. The console's capability is named after SQL (blocks)

`apps/server/src/routes/engine.ts:119` offers the console tab when the connection has `query.sql`, and `CAPABILITY_PORT` ties `query.sql`, `query.format` and `query.lint` to `sqlLanguage`. A document engine either claims `query.sql` (false) or has no console.

```ts
// capabilities.ts: a console exists; `query.sql` keeps its meaning (the language is SQL)
'query.native',
// capability-ports.ts
'query.native': 'queryLanguage',
'query.sql': 'sqlLanguage',
'query.format': 'queryLanguage',
'query.lint': 'queryLanguage',
```

The SQL engines declare both keys. The tab is offered on `query.native`.

### I3. `quoteIdentifier` in the descriptor (awkward)

`EngineDescriptor.quoteIdentifier(name: string): string` is required. The spike returns `JSON.stringify(name)`, which is the right answer to no question. Nothing outside the SQL engines' own code should need it, since `SqlLanguagePort` has the same member.

```ts
// descriptor.ts: remove the member; callers use engine.feature('sqlLanguage')?.quoteIdentifier
```

If a caller needs it before a session exists, make it optional instead (`quoteIdentifier?(name: string): string`).

### I4. The shape of a page is the engine's choice, not the request's (awkward)

A document database is browsed both ways: as documents (what they are) and as a table of the top-level fields (what a grid draws). `BrowseRequest` has no way to ask, so the spike decides when the engine is constructed and the conformance suite is run in the mode real use would not default to. A relational engine has one shape and declares only that.

```ts
// model.ts
export interface BrowseRequest {
  // …
  /** How records are answered; absent: the engine's first declared shape. */
  shape?: RecordShape
}
export type RecordShape = 'rows' | 'documents'

// descriptor.ts
export interface EngineDescriptor {
  /** The shapes `browse` can answer, the default first. */
  readonly recordShapes: readonly RecordShape[]
}
```

`'rows'` answers `columns` and `Cell[]`; `'documents'` answers `columns: null` and `CellMap`. The suite then browses in `recordShapes[0]` for the fixture tests and checks every other declared shape against it.

### I5. A column's source is a name (awkward)

`ColumnMeta.source` is `{ container: ObjectRef; field: string }`. A column of a flattened document (`address.city`) comes from a path. The spike puts the dotted text there, which is ambiguous ([I12](#i12-field-names-a-path-cannot-carry-awkward)) and which the web grid would send back as a one-segment path.

```ts
// query.ts
source: { container: ObjectRef; field: FieldPath } | null
```

The SQL engines write `[name]`. `apps/web/src/lib/engine/grid.ts:229` compares `RecordData.truncated` paths with `ColumnMeta.name` and has the same problem; with the change it compares with `source.field`.

### I6. Keys nobody declared (awkward)

Three places assume a key is a declared set of user fields and that a container without one is keyless:

- `KeyDescription.primary` is the only word for "the key records are addressed by". The spike reports the `_id_` index as primary. Correct, but the suite expects the fixture's key there (`suite.ts:420`).
- `edit.keyless` (`capabilities.ts:31`) means "a record without a declared key can still be edited" and the suite adds "its identity is its values" (`suite.ts:1011` onwards). For a document engine every record has an identity and none is its values.
- The suite's `follows a record whose key changes` (`suite.ts:824`) assumes identities are derived from key values.

Say which of the two an engine does, once, in the descriptor, and let the suite branch on it:

```ts
// descriptor.ts
export interface EngineDescriptor {
  /**
   * 'key': a record's identity is the values of a declared key (or, with `edit.keyless`, of all its
   * fields); it changes when they change. 'intrinsic': every record has an identity of its own that
   * no change alters.
   */
  readonly recordIdentity: 'key' | 'intrinsic'
}

// model.ts
export interface KeyDescription {
  name: string | null
  primary: boolean
  fields: FieldPath[]
  /** The engine's own key of every container, not a declaration of this one (`_id`, a row id). */
  system?: boolean
}
```

With `'intrinsic'` the suite expects one `system` key on every container beside the fixture's (which is then unique, not primary), an identity that survives a change of the fixture's key, and identities on the keyless container.

### I7. Absent is not null (awkward)

In the documents shape a missing field is a missing key, which is right, and `apps/web/src/lib/engine/grid.ts:260` already draws it differently from null. In the rows shape there is no cell for it: the spike answers `null`, so a document read as a row and written back whole (`replace`) gains explicit nulls. `ChangeSet` has the distinction (`unset`), `Cell` does not.

```ts
// model.ts
export interface RecordData {
  // …
  /** Rows shape: the fields this record does not have (their cells are null). */
  absent?: FieldPath[]
}
```

Same pattern as `truncated`. A new cell value was considered and rejected: every reader of `Cell` would have to learn it, for one engine family.

### I8. What a bare filter value means where nothing declares a type (awkward)

`FilterTest.value` is a `Cell`. On a described field bare text is read as the field's type (`'36'` on an `int` field is the number). On a field nothing describes, the spike reads bare text as a string and requires a tagged cell for anything else; on an array field, bare text would be read as an array, so matching an element needs `{ t: 'string', v: 'a' }`. This works and is tested (`engine/test/document.dbtest.ts`), and needs no type change, but it is a rule the contract does not state, and a filter form has to know it.

Add to the comment of `FilterTest` in `filter.ts`:

```ts
/**
 * A bare text value is read as the type the field is described with. Where the description gives
 * no single type (provenance 'inferred' with several types, or no description), bare text is text
 * and a value of another type is a tagged cell of that type.
 */
```

A form that offers the choice of type needs the tags an engine accepts; proposed optional member of `TypeInfo`: `valueTags?: readonly string[]` (the spike's `mixed` type would list the BSON type names).

### I9, I10, I11, I19. The suite (awkward)

- **I9.** Refusing an unknown field is right for `provenance: 'declared'` and wrong otherwise: asking for documents where a field nobody has yet equals 5 is a legal question with an empty answer. The tests at `suite.ts:589` and `:944` should expect the refusal only when the described container is `declared` and (new) `closed`:

  ```ts
  // model.ts, ContainerDescription
  /** No field beyond `fields` can exist. False for a container that takes any field. */
  closed: boolean
  ```

- **I10.** `suite.ts:1387` should accept `['documents', 'done']` with the value in the first field of the first document when the target says so:

  ```ts
  // conformance/index.ts, ConformanceTarget.native
  /** What `selectOne` yields: rows of one column, or documents of one field. Default 'rows'. */
  yields?: 'rows' | 'documents'
  ```

- **I11.** The fixture is tabular by construction. A document engine needs a second, small fixture the suite runs when `recordShapes` includes `'documents'`: a container without a declared schema, a nested field, a field of two types, a field some records lack, an array. `engine/test/document.dbtest.ts` is the list of what to assert (inferred description, typed equality, null against absent, nested set and unset, replace, identity across key types).
- **I19.** `suite.ts:1425` should be conditional on a new capability or simply on the engine: a namespace that exists by being named cannot be "not there". Proposed: skip unless the fixture loader says namespaces are created explicitly (`ConformanceTarget.namespacesExplicit?: boolean`, default true).

### I12. Field names a path cannot carry (awkward)

`FieldPath` segments are arbitrary strings and that is enough to *name* any field. MongoDB cannot *address* a field whose name contains `.` or starts with `$` in a query or an update document without `$getField`/`$setField` expressions. The spike refuses such a path with a clear error. `IndexDescription.fields` has the reverse problem: the server reports index keys as dotted text and `a.b` may be the path `['a', 'b']` or the field `'a.b'`; the spike splits on dots. No interface change: this is an engine limitation to document. Not for revision 2.

### I13. No kind for a refused value (awkward)

A cell that cannot be a value of its type (`'five'` for an `int`, a malformed ObjectId) is refused by the engine before anything is sent. The SQL engines send the text and the server answers with a constraint or syntax error. The spike reports `kind: 'other'` (`engine/src/errors.ts:65`), which loses the fact that the input is at fault; `'constraint'` would claim a rule of the server's that does not exist. The HTTP layer maps kinds to statuses (`apps/server/src/engines/http.ts:40`).

```ts
// errors.ts
export const ERROR_KINDS = [/* … */, 'invalid-value'] as const
```

Status 400. PostgreSQL's class 22 (data exception) belongs there too, so this is not a document-only kind.

### I14 to I18, I20. Cosmetic

- **I14.** `openDedicated` returns what `open` returns: there is no server-side session state without a replica set. The engine does not declare `query.session` and the console (`execute.ts:184`) then uses pooled sessions. Fits; the comment at `ports.ts:137` could say an engine without session state may return a pooled session.
- **I15.** `StatementInfo.type`: command names are case-sensitive (`find`, `listCollections`). The spike returns the name as written. Change the comment to "the command's name as the engine spells it; SQL engines use the first keyword in upper case". `packages/contracts/src/engine.ts:274` repeats the wording.
- **I16.** `sqlState` is null for every error; the member is harmless. `code` carries the server's number.
- **I17.** No field has a declared default, identity or generation; `InsertFormField` answers `default: null`, `identity: null`, `generated: false`, `initial: 'null'` for all and the form works. `_id` wants "leave empty and the engine supplies one", which `initial: 'default'` expresses.
- **I18.** An ObjectId is `rep: 'opaque'`, which the grid edits as text. Right in effect. A UUID in PostgreSQL has the same representation today, so a `'identifier'` representation would have two users; optional.
- **I20.** `TypeCatalog.describe(s, scope, nativeType)` with `'mixed'` answers the union of operators. Works.

## Server and web walkthrough

Nothing was wired into `apps/server` or `apps/web`. This is what registering the engine would need, from reading the code.

### Neutral HTTP routes

| # | Finding | Where | Severity |
|---|---|---|---|
| S1 | A record container has routes only below a schema | `apps/server/src/routes/engine.ts:297`; documented at `packages/contracts/src/engine.ts:43` | blocks |
| S2 | The console drops `documents` items, and its result has no place for them | `apps/server/src/engines/execute.ts:82-96`; `packages/contracts/src/engine.ts:282-283` | blocks |
| S3 | The console's language port is `sqlLanguage` | `apps/server/src/engines/execute.ts:49`, `:219` | blocks (I1) |
| S4 | The console tab depends on `query.sql` | `apps/server/src/routes/engine.ts:119` | blocks (I2) |
| S5 | The list of optional ports is written out | `apps/server/src/routes/engine.ts:126-138` | cosmetic |
| S6 | `EngineExtras.definition` answers `{ sql }` | `apps/server/src/engines/registry.ts:53-57`, `routes/engine.ts:258` | cosmetic |
| S7 | The statement log entry is `{ sql }` | `apps/server/src/engines/http.ts:109` | cosmetic |
| S8 | The error envelope has `sqlstate` | `apps/server/src/engines/http.ts:56` | cosmetic |
| S9 | The registry constructs engines in process | `apps/server/src/engines/registry.ts:104-125` | awkward |

**S1.** `const CONTAINER = '/databases/:db/schemas/:schema/:kinds/:name'`. `containerOf` (`http.ts:239`) already checks the namespace depth against the descriptor, so the routes only need registering for both depths, as the namespace routes are (`routes/engine.ts:191`):

```ts
for (const CONTAINER of ['/databases/:db/:kinds/:name', '/databases/:db/schemas/:schema/:kinds/:name']) { /* the same handlers */ }
```

The one-level pattern must not capture `/databases/:db/schemas/:schema` itself or the MySQL page services' `tables/:table` routes: `containerOf` answers null when the kind is not one of the engine's, and the `neutral()` wrapper already passes MySQL servers on.

**S2.** `runStatement` reads `columns`, `rows`, `done`, `notice` and `error`. A `documents` item is ignored, so a `find` shows nothing. `EngineStatementResult` needs the third result form:

```ts
// packages/contracts/src/engine.ts, EngineStatementResult
/** null when the statement returned no rows, and for a result of documents. */
columns: ColumnMeta[] | null
rows: EngineCell[][]
/** The result as documents (an engine without fixed columns); null for a result of rows. */
documents: EngineCellMap[] | null
```

and `execute.ts` collects them under the same `limit + 1` rule. `orderBy` (`contracts/engine.ts:244`) names "a column of the result"; for documents it is a top-level field, which the spike's `rewrite` accepts.

**S9.** `EngineRegistry` builds each engine with `new`/`create…()` and keeps it for the life of the process. An out-of-process engine also has a child process to start lazily, restart and stop; `Connector.closeAll()` is the only lifecycle call the registry makes, and it is enough if the engine starts its bridge on first use (the spike does). What is missing is configuration: where the bridge program is. Proposed: `Servers[i].engine = 'mongodb'` is known to the registry only when `EngineBridges.mongodb` (a path) is set; an engine whose bridge is not installed is reported as not available rather than failing at connect.

What needed nothing: `refOf` and `scopeOfRef` (`routes/engine.ts:71`, `http.ts:225`) follow the descriptor's namespaces; record tokens sign the engine's identity as opaque text; `changeSetRequires` and `ctx.need` gate `unset` and `replace` on the capabilities the spike declares; browse, count, record, insert-form, preview and changes pass the engine-api values through untouched; the capability cache per database (`http.ts:133`) is right for per-database roles.

### Web groundwork

| # | Finding | Where | Severity |
|---|---|---|---|
| W1 | Only `database`, `schema` and `table` have an address; every container is addressed as a table | `apps/web/src/lib/engine/ref.ts:17-24`, `:38-50`; `apps/web/src/features/navigation/engine/model.ts:67-75` | blocks |
| W2 | The documents grid is read-only and top-level only | `apps/web/src/lib/engine/grid.ts:233-253` | awkward |
| W3 | A truncated nested value is not marked | `apps/web/src/lib/engine/grid.ts:229`, `:261` | awkward |
| W4 | A tagged cell prints as `{"$objectId": …}` | `apps/web/src/lib/engine/grid.ts:131` | cosmetic |
| W5 | The language of an engine is looked up by engine name | `apps/web/src/lib/engine/language.ts:25-28` | cosmetic |
| W6 | `pmaPages` is `engine === 'mysql'` | `apps/web/src/lib/engine/caps.ts:66` | none |

**W1.** `refPath` throws `UnaddressableRefError` for a segment kind other than the three, and `nodeAddress` rewrites the last segment of any browsable node to `{ kind: 'table' }` so that the page route `/s/1/db/shop/t/orders` serves it. The page then no longer knows the container's kind, and the API path needs it (`collections/orders`, `views/orders`). PostgreSQL's views and materialized views have the same gap, so this is not a document finding alone. Either the page address carries the kind (`/s/1/db/shop/c/collection/orders`), or the API accepts a kind-less container path and the engine resolves the kind (`Catalog.exists` on each declared container kind). The second keeps addresses stable:

```ts
// routes: /databases/:db[/schemas/:schema]/containers/:name  → the same handlers, kind resolved by the engine
// engine-api, Catalog
/** The container of this name in a namespace, whatever its kind; null when there is none. */
resolveContainer(s: Session, namespace: ObjectRef, name: string): Promise<ObjectRef | null>
```

**W2.** `neutralGrid` builds columns for documents from the top-level keys in order of first appearance, with `editor: null` and `editable: false`. That is a sound read-only view. Editing needs the description (`ContainerDescription.fields`, to choose editors and to read bare text correctly, [I8](#i8-what-a-bare-filter-value-means-where-nothing-declares-a-type-awkward)), an editor for a whole document (the `json` editor over `cellToJson`'s output with types kept), and a change set of `set`/`unset` paths computed from the difference. None of it needs an interface change beyond I5 and I7.

**W3.** The cut set is compared with the column name; `truncated: [['address', 'note']]` marks nothing. With I5 the comparison is by path prefix.

**W4.** `cellToJson` writes a tagged cell as `{ ['$' + t]: v }`. For MongoDB that is close to, but not, Extended JSON (`$objectId` for `$oid`). If the JSON view is to be pasted into a console the engine should supply the text; proposed optional member `TypeCatalog.literal?(cell: Cell): string`. Not for revision 2.

**W5.** The interim table maps engine names to languages; the server already sends `neutral.languages` (`routes/engine.ts:124`), and `'json'` is a known editor language. The table goes away as its comment says.

The tree (`EngineTree.tsx`, `model.ts`) needs nothing: it draws `TreeNode`s by `features` and `icon` and loads children by ref. `capsOf` and `engineInfoOf` need nothing.

## Changes proposed for revision 2

Ordered by severity. Every item is additive for the SQL engines except I3 and I5, which are mechanical.

| Order | Change | Findings |
|---|---|---|
| 1 | `QueryLanguagePort` and the feature key `queryLanguage`; `SqlLanguagePort` extends it | I1, S3 |
| 2 | Capability `query.native`; console tab and `query.format`/`query.lint` tied to it | I2, S4 |
| 3 | Container routes at both namespace depths | S1 |
| 4 | `EngineStatementResult.documents`; `execute.ts` collects `documents` items | S2 |
| 5 | A page address or a resolver for containers that are not tables | W1 |
| 6 | `EngineDescriptor.recordShapes`, `BrowseRequest.shape` | I4, I11 |
| 7 | `EngineDescriptor.recordIdentity`, `KeyDescription.system`; the suite branches on them | I6 |
| 8 | `ContainerDescription.closed`; the suite's unknown-field refusals conditional on it | I9 |
| 9 | `ColumnMeta.source.field: FieldPath` | I5, W3 |
| 10 | `RecordData.absent` | I7 |
| 11 | Error kind `invalid-value` | I13 |
| 12 | Suite: `native.yields`, the documents fixture, `namespacesExplicit` | I10, I11, I19 |
| 13 | `EngineDescriptor.quoteIdentifier` removed or optional | I3 |
| 14 | Comments: `FilterTest` value typing, `StatementInfo.type`, `openDedicated` | I8, I14, I15 |

Not for revision 2: I12, I16, I17, I18, I20, S5 to S8, W4.

## The bridge

### Protocol

Newline-delimited JSON over the child's stdin and stdout; stderr is the bridge's log. One request per line, answered by one line with the same `id`; answers may come in any order, so one bridge serves concurrent sessions.

```
→ {"id": 7, "method": "find", "params": {"conn": "c1", "db": "shop", "coll": "orders", "filter": {"qty": {"$gt": {"$numberInt": "5"}}}, "limit": 25, "comment": "bma-3f2a…"}}
← {"id": 7, "result": {"docs": [{"_id": {"$oid": "65e1…"}, "qty": {"$numberInt": "9"}}]}}
← {"id": 8, "error": {"name": "MongoServerError", "code": 11000, "codeName": "DuplicateKey", "message": "E11000 …"}}
```

| Method | Params | Result |
|---|---|---|
| `hello` | | `{ protocol, pid }` |
| `ping` | | `{}`: no database round trip |
| `connect` | host, port or socket, user, password, authSource, tls options | `{ conn, version, versionArray }` |
| `close` | conn | `{}` |
| `listDatabases`, `listCollections`, `listIndexes` | conn, db, coll, name? | names, kinds, options |
| `find` | conn, db, coll, filter, sort as `[field, dir]` pairs, skip, limit, projection, comment, sample | `{ docs }` |
| `count` | conn, db, coll, filter, estimate | `{ n }` |
| `command` | conn, db, command, comment, maxDocs | `{ result }`, or `{ docs, more }` when the command opens a cursor (followed with `getMore` up to `maxDocs`) |
| `cancel` | conn, comment | `{ killed }` |

Every document on the wire is **canonical Extended JSON**: `{"$numberInt": "5"}`, never `5`. The driver is told to promote nothing (`promoteValues`, `promoteLongs`, `promoteBuffers` false, `bsonRegExp` true), so a 64-bit integer, a double that is a whole number and a Decimal128 arrive as what they are. Sort keys are a list of pairs because the order of a JSON object's keys must not decide the order of a compound sort. The protocol is this document's interface and nothing in it is a driver type: any program that speaks it can replace the bridge.

The protocol is deliberately below the engine ports, not the ports themselves as doc 18 sketches ("speaks the engine ports as JSON"). The bridge is then a thin, stable program with no application logic (206 lines), everything that decides behaviour (cells, filters, identities, descriptions, capabilities) stays in GPL code under the conformance suite, and a second document database would need another bridge of the same size rather than another engine. It also keeps the bridge further from being a part of the application ([licence](#licence-analysis-of-the-bridge-boundary)).

### Process lifecycle

- **Start.** Lazily, on the first call: `spawn(process.execPath, [script])` with no shell, fixed arguments and an environment of two variables (`PATH`, `NODE_EXTRA_CA_CERTS`). `hello` answers the protocol number; the spike's client does not check it, a product client must refuse a number it does not know.
- **One per server process.** The bridge holds one driver client (with the driver's own pool) per `connect`. The engine connects once per login and server and shares it between that login's sessions.
- **Stop.** `Connector.closeAll()` ends stdin; the bridge closes its clients and exits; the client kills it after 3 seconds. The bridge also exits when its stdin ends for any reason, so it cannot outlive a crashed parent.
- **Crash.** Every waiting call is rejected with a `connection` error and the next call starts a new bridge. Logins reconnect on demand because the engine keeps what it needs to (in the spike, the credentials of the open request; in the product, the same credential source the other engines read per request).
- **Not done in the spike:** a restart limit, a health check, a call timeout other than the caller's abort signal, back-pressure on large answers, more than one bridge process.

### Security

- **Credentials** travel only in `connect` requests on the pipe: not in argv, not in the environment, not in a file. The bridge keeps them inside the driver client for the life of the connection. A product bridge should take one login per process or at least key clients by an unguessable handle; the spike's handles are `c1`, `c2`, …, which is safe only because the one client of the pipe is the server process.
- **The transport is a pipe**, not a socket: nothing else on the host can connect to it. If a socket is ever needed (a bridge shared by several server processes) it must be a Unix socket in a directory only the service account can enter, and requests need authentication.
- **What the bridge will run.** Anything the logged-in database account may run, by design: it is a driver. The restrictions are in the engine: raw filters refuse `$where`, `$function` and `$accumulator` (server-side JavaScript), and the grid never produces them. The console runs what the user writes, as the SQL consoles do.
- **Sandboxing.** The bridge needs outbound TCP to the database hosts, its own files read-only, and nothing else: no filesystem writes, no child processes, no inbound network. Node's permission model (`--permission`, `--experimental-permission` in Node 22, without `--allow-fs-write`, `--allow-child-process` or `--allow-worker`) expresses that except for the network; in a container the bridge can run as a separate user. Not tried in the spike.
- **Input from the bridge is data.** The engine parses each line as JSON and reads Extended JSON with its own code; nothing from the bridge is evaluated. A line that is not JSON is dropped.
- **Statement log.** The engine records each command in the request's statement log with the text it previews. Passwords never appear in a command the engine builds.

### Performance

Measured on the development container (4 shared cores, MongoDB in Docker on the same host, Node 22), mean of 200 to 500 calls after a warm-up. "Direct" is the driver called in process, as a linked engine would.

| Operation | Direct | Through the bridge | Added |
|---|---|---|---|
| Bridge `ping` (no database) | | 0.06 ms | 0.06 ms |
| `{ ping: 1 }` command | 0.85 ms | 0.92 ms | 0.07 ms |
| `find`, 1 document | 0.85 ms | 1.54 ms | 0.7 ms |
| `find`, 50 documents (10 kB of Extended JSON) | 1.45 ms | 2.04 ms | 0.6 ms |
| `find`, 1,000 documents (199 kB) | 4.6 ms | 14.4 ms | 9.8 ms |

The pipe costs about 0.06 ms a round trip. The cost that grows is the encoding: canonical Extended JSON is three to four times the size of the BSON, is serialised in the bridge and parsed in the server, and the driver's direct path skips both. About 10 µs a document; for a page of a grid (25 to 250 records) it is under 3 ms. A streamed export of millions of documents would pay it in full and is where a binary frame (length-prefixed BSON, decoded by GPL code) would be worth having; not needed for the grid.

The engine makes more round trips than it has to: `browse` in the spike is a description (two calls: collection options and a sample or indexes), a `find` and a count, about 4 calls and 4 to 6 ms a page. Caching the description per request, as the SQL engines do, halves that.

## Licence analysis of the bridge boundary

This is an engineer's reading, written so a lawyer can check it. It is not legal advice, and **nothing here should be relied on to distribute a bridge without one**.

**Facts.**

- BetterMyAdmin is GPL-2.0-only. The MongoDB Node.js driver and its BSON library are Apache-2.0. The FSF's position is that Apache-2.0 is incompatible with GPL version 2 (the patent termination and indemnity terms are restrictions GPLv2 does not have), so a single work combining both cannot be distributed under GPL-2.0-only.
- In the spike the two never share a process or a dependency tree. The GPL side (`spikes/engine-document/engine`) imports only `@bettermyadmin/engine-api` and Node built-ins; it contains no driver code and no BSON library. It reads and writes Extended JSON, a published data format, with its own code.
- The bridge is a separate program started with `spawn`, spoken to over a pipe in a line protocol whose values are JSON. It contains no BetterMyAdmin code: it imports only `mongodb`. Its own source is marked Apache-2.0 so that the bridge as a whole (program plus driver) is under one licence that its dependency allows.
- The protocol exposes database operations (find, count, command), not BetterMyAdmin's internal interfaces. No data structure of either program is shared with the other.
- The repository's own gates agree with the separation: `pnpm licenses:check` lists the workspace's production dependencies and the bridge is not in the workspace; the Docker image copies `apps`, `packages` and `tools` only, and `spikes` is in `.dockerignore`.

**The argument.** The FSF's GPL FAQ distinguishes programs combined into one (linking, shared address space) from separate programs that communicate at arm's length: "pipes, sockets and command-line arguments are communication mechanisms normally used between two separate programs", with the caveat that "if the semantics of the communication are intimate enough, exchanging complex internal data structures, that too could be a basis to consider the two parts as combined into a larger program". The design aims squarely at the first case: separate processes, a pipe, a protocol at the level of the database's own operations, and the same relation a GPL program has to a database server or to `curl` when it runs them.

**What needs a lawyer.**

1. **Is the pair one work?** The bridge exists only to serve BetterMyAdmin and the engine cannot work without it (or another program speaking the protocol). The FAQ's test is about the intimacy of the communication, but a court or a licensor could weigh purpose and dependence. Keeping the protocol documented, generic and replaceable is the mitigation; whether it is sufficient is a legal judgement.
2. **Distribution together.** If the bridge ships in the same Docker image or the same repository as the GPL server, is that "mere aggregation" under GPLv2 section 2, or distribution of a combined work? The cautious forms are, in order: a separate repository and a separate image started as a sidecar; a separate package the administrator installs; the same image. Which of these is needed is the question.
3. **The bridge's own licence.** Apache-2.0 was chosen so the bridge and its driver are one consistent work. Would a permissive licence (MIT) for the bridge source be better for the project, and does the choice affect question 1?
4. **Who may write the bridge.** The bridge is written by the BetterMyAdmin authors, for BetterMyAdmin. Does common authorship of both sides weaken the "separate programs" reading? (It does not change what the code is, but it is the fact most unlike the `curl` case.)
5. **Extended JSON and the wire format.** The GPL side implements a format specified by MongoDB, from its public specification, with no code taken from `bson`. Confirm that implementing the format raises no issue. (No code was copied; the implementation was written from the specification's examples.)
6. **A binary frame.** If performance later asks for BSON on the pipe, the GPL side would need a BSON decoder of its own, written from the specification. Same question as 5.
7. **The server's licence.** MongoDB Server is SSPL. Doc 18 says connecting to it does not affect the tool's licence; the spike changes nothing there, but the development and CI use of the server image (pulled, never redistributed) should be confirmed in the same review.

**What does not need a lawyer:** the spike as committed. It is not distributed in any build, image or package, and the Apache-2.0 code it uses is not in the repository at all (`node_modules` is ignored; only `package.json` and the lockfile name it).

## What the spike is not

- **Not shipped.** `spikes/` is outside the pnpm workspace, the root test projects, the conventions check, the production licence scope, the Docker image (`.dockerignore`) and every release build. Lint and formatting do cover it.
- **Not a product engine.** Left out on purpose: replica sets and transactions (`atomicity: 'all'`), cursor paging (`paging.cursor` on `_id`), streamed results and exports, capability probing from the account's roles (`connectionStatus`), accounts and provisioning (`createUser`, sign-on), `explain`, index and collection management (a `ddl` port), views' definitions, change streams, GridFS, time-series and capped collection options, collation, TLS and SRV connection options beyond pass-through, a Unix socket transport, a bridge restart policy.
- **Not measured:** memory of the bridge under large results, behaviour with many concurrent logins, anything against a replica set or Atlas.
- **Not reviewed for security** beyond the notes above.

## Running it

```
docker run -d --name bma-spike-mongo -p 127.0.0.1:27117:27017 \
  -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=spike mongo:8
(cd spikes/engine-document/bridge && npm install)
pnpm exec tsc -p spikes/engine-document/engine/tsconfig.json
pnpm exec vitest run --config spikes/engine-document/engine/vitest.config.ts
```

`BMA_MONGO_HOST`, `BMA_MONGO_PORT`, `BMA_MONGO_USER` and `BMA_MONGO_PASSWORD` override the defaults. `BMA_SPIKE_VIOLATIONS='{}'` runs the conformance suite with no declared violations, to see the four failures.
