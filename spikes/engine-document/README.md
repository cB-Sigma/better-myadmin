# Document engine spike

A throwaway MongoDB engine written against `@bettermyadmin/engine-api` to find out whether the engine
interfaces fit a database that is not relational. The findings, the conformance results, the bridge
protocol and the licence analysis are in
[docs/architecture/20-document-engine-spike.md](../../docs/architecture/20-document-engine-spike.md).

**Nothing here ships.** This directory is outside the pnpm workspace, the Docker image, the release
builds and the production licence scope.

| Directory | What | Licence |
|---|---|---|
| `bridge/` | A separate program that embeds the MongoDB Node.js driver and answers JSON lines on its standard input and output. Its dependencies are installed with `npm install` in that directory and are never part of the workspace. | Apache-2.0 |
| `engine/` | The engine: connector, catalogue, type catalogue, data port and command language. Depends on `@bettermyadmin/engine-api` only; talks to the bridge through `src/bridge-client.ts`. | GPL-2.0-only |

The two halves share no code and no dependency. Keep it that way: nothing under `engine/` may import
from `bridge/` or from `mongodb` or `bson`.

## Bridge protocol

One JSON object per line. A request is `{"id": 1, "method": "find", "params": {…}}`; its answer is
`{"id": 1, "result": {…}}` or `{"id": 1, "error": {"name", "code", "codeName", "message"}}`, in any
order. Documents are canonical Extended JSON. Methods: `hello`, `ping`, `connect`, `close`,
`listDatabases`, `listCollections`, `listIndexes`, `find`, `count`, `command`, `cancel`. The bridge
exits when its standard input ends.

## Running

```
docker run -d --name bma-spike-mongo -p 127.0.0.1:27117:27017 \
  -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=spike mongo:8
(cd spikes/engine-document/bridge && npm install)
pnpm exec tsc -p spikes/engine-document/engine/tsconfig.json
pnpm exec vitest run --config spikes/engine-document/engine/vitest.config.ts
```
