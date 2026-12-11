import type { EngineError, NativeQuery, ResultItem } from '@bettermyadmin/engine-api'
import type {
  Connector,
  Credentials,
  ExecuteOptions,
  OpenRequest,
  Scope,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionTarget,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import { type BridgeClient, BridgeError } from './bridge-client.ts'
import { MONGO_JSON } from './descriptor.ts'
import { type Ejson, canonical, numberOf, toCellMap } from './ejson.ts'
import { DocumentEngineError, normaliseError, writeError } from './errors.ts'

interface Login {
  conn: string
  identity: ServerIdentity
  user: string
  /** Databases this login has been seen to have. */
  databases: Set<string>
}

const address = (server: ServerConfig) => ({
  host: typeof server.host === 'string' && server.host !== '' ? server.host : '127.0.0.1',
  port: typeof server.port === 'number' ? server.port : 27017,
  authSource: typeof server.auth_source === 'string' ? server.auth_source : 'admin',
})

function identityOf(info: { version: string; versionArray: number[] }): ServerIdentity {
  const [major = 0, minor = 0, patch = 0] = info.versionArray
  return {
    flavor: 'mongodb',
    version: info.version,
    versionInt: major * 10000 + minor * 100 + patch,
    comment: '',
  }
}

/** The database a session works in: its scope's, or `admin` for server-wide pages. */
export function sessionDb(scope: Scope): string {
  return scope.level === 'namespace' ? (scope.path[0]?.name ?? 'admin') : 'admin'
}

let nextTag = 1

export class DocumentSession implements Session {
  readonly settings: Readonly<Record<string, string>> = {}
  readonly transaction = null
  readonly target: SessionTarget

  constructor(
    readonly server: ServerConfig,
    readonly identity: ServerIdentity,
    readonly scope: Scope,
    conn: string,
    private readonly bridge: BridgeClient,
    readonly log: StatementLog,
  ) {
    this.target = { conn, tag: `bma-${process.pid}-${nextTag++}` }
  }

  /** One request to the bridge on this session's connection, recorded in the statement log. */
  async call<T>(method: string, params: Record<string, unknown>, shown: Record<string, unknown>): Promise<T> {
    const query: NativeQuery = { language: MONGO_JSON, text: JSON.stringify(shown) }
    const started = performance.now()
    try {
      const result = await this.bridge.call<T>(method, {
        ...params,
        conn: this.target.conn,
        comment: this.target.tag,
      })
      this.log.record({ query, ms: performance.now() - started, rows: null })
      return result
    } catch (e) {
      if (e instanceof BridgeError) e.statement = query.text
      const error = normaliseError(e)
      this.log.record({ query, ms: performance.now() - started, rows: null, ...(error ? { error } : {}) })
      throw e
    }
  }

  /** A database command, with this session's tag as its comment so `cancel` finds it. */
  command(db: string, command: Record<string, Ejson>, maxDocs?: number) {
    const tagged = { ...command, comment: this.target.tag as string }
    return this.call<{ result?: Record<string, Ejson>; docs?: Record<string, Ejson>[]; more?: boolean }>(
      'command',
      { db, command: tagged, ...(maxDocs === undefined ? {} : { maxDocs }) },
      command,
    )
  }

  async *execute(query: NativeQuery, opts: ExecuteOptions = {}): AsyncIterable<ResultItem> {
    if (query.language !== MONGO_JSON) throw new Error(`No query language "${query.language}"`)
    if (query.params !== undefined && query.params.length > 0)
      throw new Error('A command takes no parameters')
    const started = performance.now()
    const fail = (error: EngineError | null, fallback: string): ResultItem => ({
      kind: 'error',
      error: error ?? { ...writeError(0, fallback, query.text), kind: 'other', code: null },
    })
    let command: Record<string, Ejson>
    try {
      command = parseCommand(query.text)
    } catch (e) {
      yield fail(normaliseError(e), String(e))
      return
    }
    try {
      const res = await this.command(sessionDb(this.scope), command, opts.maxRows)
      const ms = () => performance.now() - started
      if (res.docs !== undefined) {
        if (res.docs.length > 0) yield { kind: 'documents', documents: res.docs.map(toCellMap) }
        yield {
          kind: 'done',
          affected: null,
          insertId: null,
          message: res.more === true ? 'The result has more documents than were fetched.' : null,
          ms: ms(),
        }
        return
      }
      const result = res.result ?? {}
      const errors = result.writeErrors
      if (Array.isArray(errors) && errors.length > 0) {
        const first = errors[0] as Record<string, Ejson>
        yield { kind: 'error', error: writeError(numberOf(first.code), String(first.errmsg), query.text) }
        return
      }
      const { ok: _ok, $clusterTime: _c, operationTime: _o, ...rest } = result
      const isWrite =
        'n' in result &&
        Object.keys(rest).every((k) => ['n', 'nModified', 'upserted', 'electionId', 'opTime'].includes(k))
      if (!isWrite) yield { kind: 'documents', documents: [toCellMap(rest)] }
      yield {
        kind: 'done',
        affected: isWrite ? numberOf(result.n) : null,
        insertId: null,
        message: null,
        ms: ms(),
      }
    } catch (e) {
      const error = normaliseError(e)
      if (error === null) throw e
      yield { kind: 'error', error }
    }
  }

  release(): void {}
  destroy(): void {}
}

/** The command of a console text: one JSON object whose first key is the command's name. */
export function parseCommand(text: string): Record<string, Ejson> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    const at = /position (\d+)/.exec(String((e as Error).message))
    throw new DocumentEngineError(
      'syntax',
      `Not a JSON document: ${(e as Error).message}`,
      text,
      at ? Number(at[1]) : null,
    )
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length === 0
  ) {
    throw new DocumentEngineError(
      'syntax',
      'A command is a JSON object whose first key names the command',
      text,
      0,
    )
  }
  return canonical(parsed as Ejson) as Record<string, Ejson>
}

export class DocumentConnector implements Connector {
  private readonly logins = new Map<string, Login>()

  constructor(readonly bridge: BridgeClient) {}

  private connect(server: ServerConfig, creds: Credentials) {
    return this.bridge.call<{ conn: string; version: string; versionArray: number[] }>('connect', {
      ...address(server),
      user: creds.user,
      password: creds.password,
    })
  }

  async probe(server: ServerConfig, creds: Credentials): Promise<ServerIdentity> {
    const c = await this.connect(server, creds)
    await this.bridge.call('close', { conn: c.conn })
    return identityOf(c)
  }

  private async login(req: OpenRequest): Promise<Login> {
    const key = `${req.loginKey}\u0000${req.server.index}`
    const known = this.logins.get(key)
    if (known !== undefined && known.user === req.creds.user) return known
    const c = await this.connect(req.server, req.creds)
    const login: Login = { conn: c.conn, identity: identityOf(c), user: req.creds.user, databases: new Set() }
    this.logins.set(key, login)
    return login
  }

  async open(req: OpenRequest): Promise<Session> {
    const login = await this.login(req)
    if (req.scope.level === 'namespace') {
      // a database exists once it holds a collection: a scope on a name that holds none is refused,
      // as it is by the other engines (see the findings: a new database starts at its first collection)
      const db = sessionDb(req.scope)
      if (!login.databases.has(db)) {
        const found = await this.bridge.call<{ databases: unknown[] }>('listDatabases', {
          conn: login.conn,
          name: db,
        })
        if (found.databases.length === 0) throw new DocumentEngineError('not-found', `No database "${db}"`)
        login.databases.add(db)
      }
    }
    return new DocumentSession(req.server, login.identity, req.scope, login.conn, this.bridge, req.log)
  }

  /** The driver's pool multiplexes operations: there is no connection to dedicate without a server session. */
  openDedicated(req: OpenRequest): Promise<Session> {
    return this.open(req)
  }

  async cancel(_req: OpenRequest, target: SessionTarget): Promise<void> {
    await this.bridge.call('cancel', { conn: target.conn, comment: target.tag })
  }

  async dropLogin(loginKey: string): Promise<void> {
    for (const [key, login] of this.logins) {
      if (!key.startsWith(`${loginKey}\u0000`)) continue
      this.logins.delete(key)
      await this.bridge.call('close', { conn: login.conn }).catch(() => {})
    }
  }

  async closeAll(): Promise<void> {
    this.logins.clear()
    await this.bridge.stop()
  }

  normaliseError = normaliseError
}

/** This engine's own session, from the session a port is handed. */
export function own(s: Session): DocumentSession {
  if (!(s instanceof DocumentSession)) throw new Error('Not a session of the document engine')
  return s
}
