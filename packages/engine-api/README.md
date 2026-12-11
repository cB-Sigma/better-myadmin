# @bettermyadmin/engine-api

The boundary between BetterMyAdmin and a database engine: interfaces and pure helpers, no engine
implementation and no runtime dependency. The design is
[docs/architecture/18-multi-engine.md](../../docs/architecture/18-multi-engine.md); the interfaces
are **version 0** and change together with that document until three engines have been written
against them.

Three entry points:

| Import | Contents | Safe in the web bundle |
|---|---|---|
| `@bettermyadmin/engine-api` | `EngineDescriptor`, the capability vocabulary, `ObjectRef`, `Cell`, `Filter`, `ChangeSet`, `EngineError`, the data model of the ports (`TreeNode`, `ContainerDescription`, `BrowseRequest`, `ResultItem`, …) and their helpers | yes |
| `@bettermyadmin/engine-api/server` | everything above, plus `Engine`, the core ports (`Connector`, `Session`, `Catalog`, `DataPort`, `TypeCatalog`), the optional feature ports (`FeaturePorts`), the sign-on types (`LoginProvisioner`, `IdentitySource`, `LoginPolicy`), `defineEngine` and `createEngineRegistry` | types only reach it; it is meant for server code |
| `@bettermyadmin/engine-api/conformance` | `engineConformance`, the neutral fixture (`CONFORMANCE_FIXTURE`) and the harness contract an engine's test support implements (`ConformanceTarget`) | no: it imports `vitest` and is for test files only |

## Rules the package keeps

- **The mandatory core names no query language.** `Connector`, `Catalog`, `DataPort` and
  `TypeCatalog` are enough to define an engine; a document engine implements them and nothing else.
  SQL is the optional `sqlLanguage` port. A test checks the core files for it.
- **Optional means absent.** `engine.feature('accounts')` is the port or `null`. No port has a
  method that throws "not supported".
- **Capabilities are closed and positive.** `CAPABILITIES` is the whole vocabulary; a key that is
  not declared is off, and `has()` throws for a key that is not in the list, so a typo cannot read
  as "off". A dotted key implies the prefixes of it that are keys.
- **No predicate text crosses the boundary.** A record is addressed by the opaque `RecordId` its
  engine issued, an edit is a `ChangeSet`, a filter is a `Filter` tree. The only exception is the
  `raw` filter node, which `filterIssues` refuses unless the caller allows it.
- **Everything that crosses a port is plain JSON**, and a value is never a JavaScript number,
  boolean or `Date`: `isCell` checks that at any depth.

## Helpers

| Area | Functions |
|---|---|
| Capabilities | `capabilitySet`, `parseCapabilities`, `impliedCapabilities`, `isCapabilityKey`, `NO_CAPABILITIES` |
| Object references | `ref`, `serverRef`, `refChild`, `refParent`, `refLeaf`, `refName`, `refDatabase`, `refSchema`, `refNamespace`, `refContainer`, `refEquals`, `refWithin`, `refKey`, `parseRefKey`, `isObjectRef`, `refShapeError` |
| Cells | `binaryCell`, `cellBytes`, `listCell`, `mapCell`, `taggedCell`, `cellText`, `cellAt`, `isCell`, `isCellMap` and the variant guards |
| Filters | `filterIssues`, `normaliseFilter`, `filterFields`, `filterHasRaw`, `isFieldPath` |
| Change sets | `changeSetIssues`, `changeSetRequires` |
| Errors | `engineError`, `isEngineError` |
| Engines | `descriptorIssues`, `defineEngine`, `createEngineRegistry`, `identify` |

```ts
import { capabilitySet, ref, refKey } from '@bettermyadmin/engine-api'

const caps = capabilitySet(['schemas', 'query.explain.visual'])
caps.has('query.explain') // true: implied
caps.has('edit.rows') // false: not declared

refKey(ref(1, ['database', 'shop'], ['schema', 'public'], ['table', 'orders']))
// '1/database:shop/schema:public/table:orders'
```

## The conformance suite

`engineConformance(name, setup, options?)` declares one vitest suite that checks the port contracts
on a live server. It names no engine: what it expects of a connection comes from the capabilities
the engine declares for it, so a declared capability cannot be skipped and an absent one is tested
as a clean refusal. An engine package calls it from one file of its database-backed tests:

```ts
import { engineConformance } from '@bettermyadmin/engine-api/conformance'

engineConformance('my-engine', async () => target) // target: ConformanceTarget
```

`ConformanceTarget` is the engine, a login that owns the fixture, credentials the server refuses,
and a loader: `load(fixture)` turns the neutral definition (containers, fields with a
representation, records, references, names and values no statement could carry unquoted) into the
engine's own definitions, and `loadTyped(listed)` creates one field per type the engine's
`TypeCatalog` lists, with sample values and the exact text the server stores for each. A listed
type without samples goes on the skip-list with its reason; the run prints the coverage.

What the suite checks: the descriptor and feature keys; capabilities against the feature ports
behind them (`CAPABILITY_PORT`) and the optional members of a port; that every result is plain
JSON; the catalogue (tree paging, kinds, name filters, `exists`, `describe`, references both ways,
search, completion, `ObjectRef` keys); browsing (pages that fit together, sort, filter operators,
raw filters, projection, truncation and `get`), counting and its quality; change sets (preview,
update, key change, insert, delete, atomicity as declared, a record that is gone, a forged
identity, keyless containers); every sample of every listed type written and read back, and every
operator a type declares; native queries, error kinds and cancel.

`options.violations` names tests an engine is known to fail, each with what it does instead. Such a
test must fail, so the entry cannot outlive the fault.
