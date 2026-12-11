# @bettermyadmin/engine-api

The boundary between BetterMyAdmin and a database engine: interfaces and pure helpers, no engine
implementation and no runtime dependency. The design is
[docs/architecture/18-multi-engine.md](../../docs/architecture/18-multi-engine.md); the interfaces
are **version 0** and change together with that document until three engines have been written
against them.

Two entry points:

| Import | Contents | Safe in the web bundle |
|---|---|---|
| `@bettermyadmin/engine-api` | `EngineDescriptor`, the capability vocabulary, `ObjectRef`, `Cell`, `Filter`, `ChangeSet`, `EngineError`, the data model of the ports (`TreeNode`, `ContainerDescription`, `BrowseRequest`, `ResultItem`, …) and their helpers | yes |
| `@bettermyadmin/engine-api/server` | everything above, plus `Engine`, the core ports (`Connector`, `Session`, `Catalog`, `DataPort`, `TypeCatalog`), the optional feature ports (`FeaturePorts`), the sign-on types (`LoginProvisioner`, `IdentitySource`, `LoginPolicy`), `defineEngine` and `createEngineRegistry` | types only reach it; it is meant for server code |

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
