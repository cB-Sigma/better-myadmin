#!/usr/bin/env node
/**
 * Spike: the bridge of a document engine. A separate program that embeds the MongoDB driver and
 * speaks JSON lines on stdin and stdout, so the driver (Apache-2.0) is never loaded into the
 * BetterMyAdmin server (GPL-2.0-only). See docs/architecture/20-document-engine-spike.md.
 *
 * One request per line: {"id": 1, "method": "find", "params": {...}}
 * One answer per line:  {"id": 1, "result": ...} or {"id": 1, "error": {name, code, codeName, message}}
 *
 * Every database value crosses in canonical Extended JSON, in both directions, so no BSON type is
 * lost or guessed. The bridge decides nothing: it has no knowledge of the engine ports.
 */
import { createInterface } from 'node:readline'
import { BSON, MongoClient } from 'mongodb'

const { EJSON } = BSON
const PROTOCOL = 1

/** Read every value as its BSON type, never as the closest JavaScript one. */
const RAW = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true }

const out = (doc) => EJSON.serialize(doc, { relaxed: false })
const into = (value) => (value === undefined ? undefined : EJSON.deserialize(value, { relaxed: false }))
/** A number the server sent, whatever numeric type it chose. */
const num = (v) => {
  if (v === null || v === undefined) return 0
  if (typeof v !== 'object') return Number(v)
  return typeof v.toNumber === 'function' ? v.toNumber() : Number(v.valueOf())
}

const clients = new Map()
let nextConn = 1

function client(conn) {
  const c = clients.get(conn)
  if (c === undefined) throw Object.assign(new Error(`No connection "${conn}"`), { name: 'BridgeError' })
  return c
}

const handlers = {
  async hello() {
    return { protocol: PROTOCOL, pid: process.pid }
  },

  async ping() {
    return {}
  },

  async connect({ host, port, user, password, authSource, appName, timeoutMs }) {
    const c = new MongoClient(`mongodb://${host}:${port}/`, {
      ...(user ? { auth: { username: user, password: password ?? '' } } : {}),
      authSource: authSource ?? 'admin',
      appName: appName ?? 'BetterMyAdmin',
      directConnection: true,
      serverSelectionTimeoutMS: timeoutMs ?? 5000,
    })
    try {
      await c.connect()
      const info = await c.db('admin').command({ buildInfo: 1 })
      const conn = `c${nextConn++}`
      clients.set(conn, c)
      return { conn, version: String(info.version), versionArray: info.versionArray.map(num) }
    } catch (e) {
      await c.close().catch(() => {})
      throw e
    }
  },

  async close({ conn }) {
    const c = clients.get(conn)
    clients.delete(conn)
    if (c !== undefined) await c.close()
    return {}
  },

  async listDatabases({ conn, name }) {
    const res = await client(conn)
      .db('admin')
      .command({ listDatabases: 1, ...(name === undefined ? {} : { filter: { name } }) })
    return {
      databases: res.databases.map((d) => ({
        name: d.name,
        sizeOnDisk: num(d.sizeOnDisk),
        empty: !!d.empty,
      })),
    }
  },

  async listCollections({ conn, db, name }) {
    const list = await client(conn)
      .db(db)
      .listCollections(name === undefined ? {} : { name }, { nameOnly: false, ...RAW })
      .toArray()
    return { collections: list.map((c) => out({ name: c.name, type: c.type, options: c.options ?? {} })) }
  },

  async listIndexes({ conn, db, coll }) {
    const list = await client(conn).db(db).collection(coll).listIndexes(RAW).toArray()
    return { indexes: list.map(out) }
  },

  async find({ conn, db, coll, filter, sort, skip, limit, projection, comment, sample }) {
    const collection = client(conn).db(db).collection(coll)
    if (sample !== undefined) {
      const docs = await collection.aggregate([{ $sample: { size: sample } }], { ...RAW, comment }).toArray()
      return { docs: docs.map(out) }
    }
    const docs = await collection
      .find(into(filter) ?? {}, {
        ...RAW,
        // a list of pairs: the order of sort keys must not depend on a JSON object's key order
        ...(sort?.length ? { sort: sort.map(([field, dir]) => [field, dir]) } : {}),
        ...(skip ? { skip } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(projection ? { projection } : {}),
        comment,
      })
      .toArray()
    return { docs: docs.map(out) }
  },

  async count({ conn, db, coll, filter, estimate, comment }) {
    const collection = client(conn).db(db).collection(coll)
    if (estimate) return { value: await collection.estimatedDocumentCount({ comment }) }
    return { value: await collection.countDocuments(into(filter) ?? {}, { comment }) }
  },

  /**
   * Any database command. A command that opens a cursor is followed to its end, or to `maxDocs`.
   * Nothing is thrown for write errors the server reports inside an ok answer: they are in `result`.
   */
  async command({ conn, db, command, maxDocs }) {
    const database = client(conn).db(db)
    const res = await database.command(into(command), RAW)
    if (res.cursor === undefined || res.cursor === null) return { result: out(res) }
    const docs = [...(res.cursor.firstBatch ?? [])]
    let id = res.cursor.id
    const collection = String(res.cursor.ns).split('.').slice(1).join('.')
    const cap = maxDocs ?? 10_000
    let more = false
    while (num(id) !== 0) {
      if (docs.length >= cap) {
        more = true
        await database.command({ killCursors: collection, cursors: [id] }).catch(() => {})
        break
      }
      const next = await database.command(
        {
          getMore: id,
          collection,
          ...(command.comment === undefined ? {} : { comment: into(command.comment) }),
        },
        RAW,
      )
      docs.push(...(next.cursor.nextBatch ?? []))
      id = next.cursor.id
    }
    return { docs: docs.slice(0, cap).map(out), more: more || docs.length > cap }
  },

  /** Stops the operations that carry this comment, from another connection of the pool. */
  async cancel({ conn, comment }) {
    const admin = client(conn).db('admin')
    const ops = await admin
      .aggregate([
        { $currentOp: { allUsers: false, idleConnections: false } },
        { $match: { 'command.comment': comment } },
      ])
      .toArray()
    let killed = 0
    for (const op of ops) {
      await admin.command({ killOp: 1, op: op.opid })
      killed++
    }
    return { killed }
  },
}

function errorOf(e) {
  const err = e ?? {}
  return {
    name: typeof err.name === 'string' ? err.name : 'Error',
    // with raw reads the driver hands the code over as a BSON number
    code: err.code === undefined || err.code === null || Number.isNaN(num(err.code)) ? null : num(err.code),
    codeName: typeof err.codeName === 'string' ? err.codeName : null,
    message: typeof err.message === 'string' ? err.message : String(e),
  }
}

const send = (line) => process.stdout.write(`${JSON.stringify(line)}\n`)

createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
  if (line.trim() === '') return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return send({ id: null, error: { name: 'BridgeError', code: null, codeName: null, message: 'Not JSON' } })
  }
  const handler = Object.hasOwn(handlers, msg.method) ? handlers[msg.method] : undefined
  if (handler === undefined) {
    return send({
      id: msg.id,
      error: { name: 'BridgeError', code: null, codeName: null, message: `No method "${msg.method}"` },
    })
  }
  handler(msg.params ?? {}).then(
    (result) => send({ id: msg.id, result }),
    (e) => send({ id: msg.id, error: errorOf(e) }),
  )
})

// the parent closing our stdin is the order to stop
process.stdin.on('end', async () => {
  await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})))
  process.exit(0)
})
