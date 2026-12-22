import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ServerConfig, resolveConfig } from '@bettermyadmin/config'
import { descriptorIssues } from '@bettermyadmin/engine-api'
import { afterAll, describe, expect, it } from 'vitest'
import { mysqlDescriptor } from '../src/descriptor/index.ts'
import { controlServer } from '../src/server/connection/control.ts'
import { connectionOptions } from '../src/server/connection/pool-manager.ts'
import {
  PublicKeyError,
  connectError,
  connecting,
  readPublicKey,
} from '../src/server/connection/public-key.ts'
import { mysqlErrorKind, normaliseMysqlError } from '../src/server/errors.ts'

const tmp = mkdtempSync(join(tmpdir(), 'bma-public-key-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const pem = (type: 'rsa' | 'ec') =>
  (type === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: 2048 })
    : generateKeyPairSync('ec', { namedCurve: 'P-256' })
  ).publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString()
const RSA = pem('rsa')

const server = (o: Record<string, unknown> = {}): ServerConfig =>
  resolveConfig({ Servers: [{ host: 'db', ...o }] } as never).Servers[1] as ServerConfig
const CREDS = { user: 'u', password: 'p' }

describe('Servers[i].server_public_key and allow_public_key_retrieval', () => {
  it('the engine declares them, with the defaults of the configuration', () => {
    expect(descriptorIssues(mysqlDescriptor)).toEqual([])
    expect(mysqlDescriptor.connectionSettings.map((s) => [s.name, s.type, s.default])).toEqual([
      ['server_public_key', 'string', ''],
      ['allow_public_key_retrieval', 'boolean', true],
    ])
    expect(server()).toMatchObject({ server_public_key: null, allow_public_key_retrieval: true })
  })

  it('by default the server is asked for its key (mysqlnd, and the driver before 3.26)', () => {
    const o = connectionOptions(server(), CREDS)
    expect(o.allowPublicKeyRetrieval).toBe(true)
    expect(o.serverPublicKey).toBeUndefined()
  })

  it('allow_public_key_retrieval: false forbids it', () => {
    expect(
      connectionOptions(server({ allow_public_key_retrieval: false }), CREDS).allowPublicKeyRetrieval,
    ).toBe(false)
  })

  it('a named key is given to the driver and nothing is asked: the PEM itself, or its file', () => {
    const file = join(tmp, 'key.pem')
    writeFileSync(file, RSA)
    for (const value of [RSA, file]) {
      const o = connectionOptions(server({ server_public_key: value }), CREDS)
      expect(o.serverPublicKey).toBe(RSA)
      expect(o.allowPublicKeyRetrieval).toBe(false)
    }
  })

  it('TLS and a socket need neither: the key file is not even read', () => {
    const missing = join(tmp, 'missing.pem')
    const tls = connectionOptions(server({ ssl: true, server_public_key: missing }), CREDS)
    expect(tls.ssl).toBeDefined()
    expect('allowPublicKeyRetrieval' in tls || 'serverPublicKey' in tls).toBe(false)
    const socket = connectionOptions(
      server({ host: 'localhost', socket: '/run/mysqld.sock', server_public_key: missing }),
      CREDS,
    )
    expect(socket.socketPath).toBe('/run/mysqld.sock')
    expect('allowPublicKeyRetrieval' in socket || 'serverPublicKey' in socket).toBe(false)
  })

  it("the key is the configured host's: a host typed at the login (AllowArbitraryServer) does not get it", () => {
    const s = server({ server_public_key: RSA, allow_public_key_retrieval: false })
    const other = connectionOptions(s, { ...CREDS, host: 'elsewhere' })
    expect(other.serverPublicKey).toBeUndefined()
    expect(other.allowPublicKeyRetrieval).toBe(false)
    expect(connectionOptions(s, { ...CREDS, host: 'db' }).serverPublicKey).toBe(RSA)
  })

  it('a sign-on can set them for its login (PMA_single_signon_cfgupdate)', () => {
    const o = connectionOptions(server(), { ...CREDS, overrides: { allow_public_key_retrieval: false } })
    expect(o.allowPublicKeyRetrieval).toBe(false)
  })

  it('a key that cannot be read or is not an RSA key fails the connection, without its content', () => {
    const missing = join(tmp, 'nope.pem')
    expect(() => connectionOptions(server({ server_public_key: missing }), CREDS)).toThrow(PublicKeyError)
    expect(() => readPublicKey(missing)).toThrow(/cannot be read: ENOENT/)
    const junk = join(tmp, 'junk.pem')
    writeFileSync(junk, 'not a key: s3cret')
    expect(() => readPublicKey(junk)).toThrow(/cannot be used: it is not a key in PEM format$/)
    expect(() => readPublicKey(pem('ec'))).toThrow(/cannot be used: it is not an RSA key$/)
    try {
      readPublicKey(junk)
    } catch (e) {
      expect((e as Error).message).not.toContain('s3cret')
      expect(e).toMatchObject({ errno: 2061, sqlState: 'HY000', code: 'CR_AUTH_PLUGIN_ERR' })
    }
  })

  it("the control link has the server's on the same host and its own overrides", () => {
    const same = controlServer(server({ server_public_key: RSA, allow_public_key_retrieval: false })).server
    expect(same).toMatchObject({ server_public_key: RSA, allow_public_key_retrieval: false })
    const other = controlServer(
      server({ server_public_key: RSA, allow_public_key_retrieval: false, controlhost: 'db2' }),
    ).server
    expect(other).toMatchObject({ server_public_key: null, allow_public_key_retrieval: true })
    const own = controlServer(
      server({
        controlhost: 'db2',
        control_server_public_key: '/keys/db2.pem',
        control_allow_public_key_retrieval: false,
      }),
    ).server
    expect(own).toMatchObject({ server_public_key: '/keys/db2.pem', allow_public_key_retrieval: false })
  })
})

describe("the driver's refusal to ask for the key", () => {
  const refusal = Object.assign(
    new Error(
      "Server requested authentication using caching_sha2_password, which needs the server's RSA public key. …",
    ),
    { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', fatal: true },
  )

  it('becomes a client error in the words of the settings (CR_AUTH_PLUGIN_ERR, as libmysqlclient)', async () => {
    const e = connectError(refusal) as PublicKeyError
    expect(e).toBeInstanceOf(PublicKeyError)
    expect(e).toMatchObject({ errno: 2061, sqlState: 'HY000' })
    expect(e.message).toMatch(
      /^Authentication plugin 'caching_sha2_password' reported error: Authentication requires secure connection\./,
    )
    expect(e.message).toContain('allow_public_key_retrieval')
    expect(e.message).toContain('server_public_key')
    expect(e.sqlMessage).toBe(e.message)
    await expect(connecting(Promise.reject(refusal))).rejects.toBeInstanceOf(PublicKeyError)
    expect(
      (connectError(Object.assign(new Error('using sha256_password, …'), { code: refusal.code })) as Error)
        .message,
    ).toMatch(/^Authentication plugin 'sha256_password' /)
  })

  it('any other error passes as it is', async () => {
    const denied = Object.assign(new Error('Access denied'), { errno: 1045, code: 'ER_ACCESS_DENIED_ERROR' })
    expect(connectError(denied)).toBe(denied)
    await expect(connecting(Promise.reject(denied))).rejects.toBe(denied)
    await expect(connecting(Promise.resolve(1))).resolves.toBe(1)
  })

  it('is an authentication error for the engine-neutral API', () => {
    expect(mysqlErrorKind(2061)).toBe('auth')
    expect(normaliseMysqlError(connectError(refusal))).toMatchObject({ kind: 'auth', code: '2061' })
  })
})
