import { type ConfigInput, type ServerInput, resolveConfig } from '@bettermyadmin/config'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { type AppDeps, createApp } from '../../src/app.ts'
import type { AppConfig } from '../../src/config.ts'
import { mysqlHost } from '../../src/engines/mysql-host.ts'
import { ServerEngines } from '../../src/engines/registry.ts'
import { SecretBox } from '../../src/session/crypto.ts'
import { MemorySessionStore, type SessionStore } from '../../src/session/store.ts'

export const MYSQL = {
  host: process.env.BMA_TEST_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_TEST_PORT ?? 3306),
  user: process.env.BMA_TEST_USER ?? 'root',
  password: process.env.BMA_TEST_PASSWORD ?? 'root',
  allowPublicKeyRetrieval: true,
}

/**
 * A resolved config (phpMyAdmin defaults) with one test server; overrides use phpMyAdmin names.
 * No local metadata store unless a test sets `DataDir` (the default ~/.bettermyadmin would be shared
 * between runs): without pmadb the tests see phpMyAdmin's behaviour without configuration storage.
 */
export function testConfig(o: ConfigInput = {}, server: ServerInput = {}): AppConfig {
  return resolveConfig(
    {
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: '',
      Servers: [{ host: MYSQL.host, port: MYSQL.port, ...server }],
    },
    o,
  )
}

/** In-process app + a tiny cookie-jar client. */
export function testApp(cfg = testConfig(), store: SessionStore = new MemorySessionStore()) {
  const pools = new PoolManager(cfg, mysqlHost)
  const deps: AppDeps = {
    cfg,
    store,
    pools,
    engines: new ServerEngines(cfg, pools),
    credBox: new SecretBox(cfg.blowfish_secret, 'credentials'),
    userBox: new SecretBox(cfg.blowfish_secret, 'username'),
  }
  const app = createApp(deps)
  const jar = new Map<string, string>()
  let token = ''
  async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers }
    if (jar.size > 0) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    // a Uint8Array is sent as it is (an upload); anything else as JSON
    const raw = body instanceof Uint8Array
    if (raw) h['content-type'] ??= 'application/octet-stream'
    else if (body !== undefined) h['content-type'] = 'application/json'
    if (method !== 'GET' && token !== '' && !('X-BMA-Token' in headers)) h['X-BMA-Token'] = token
    const res = await app.request(path, {
      method,
      headers: h,
      body: body === undefined ? null : raw ? (body as Uint8Array) : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';')
      const [k, v] = kv!.split('=')
      if (k !== undefined && v !== undefined) jar.set(k, v)
    }
    // pages (auth/page-gate.ts) answer with HTML
    const type = res.headers.get('content-type') ?? ''
    // a stream of JSON lines is read as text
    const isJson = type.includes('json') && !type.includes('ndjson')
    const bytes = isJson ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer())
    const text = isJson ? '' : new TextDecoder().decode(bytes)
    const json = (isJson ? await res.json() : {}) as Record<string, unknown>
    if (typeof json.csrfToken === 'string') token = json.csrfToken
    return { status: res.status, json, res, text, bytes }
  }
  async function login(user = MYSQL.user, password = MYSQL.password) {
    await req('GET', '/api/auth/state')
    return req('POST', '/api/auth/login', { server: 1, username: user, password })
  }
  return {
    app,
    deps,
    jar,
    req,
    login,
    close: async () => {
      await deps.pools.closeAll()
    },
  }
}
