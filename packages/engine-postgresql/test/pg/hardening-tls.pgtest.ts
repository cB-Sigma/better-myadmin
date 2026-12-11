import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type AddressInfo, type Server, type Socket, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TLSSocket, createSecureContext } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { HOST, PORT, SUPER, collect, rowsOf, sql } from './support.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), area 5: what each
 * `ssl_mode` sends to a server, and to something that only claims to be one.
 *
 * The peer here is a listener of the test that speaks the first step of the protocol (the answer
 * to SSLRequest) and records what the connector sends next. With 'N' it is a server without TLS,
 * or an attacker in the path who strips it; with 'S' it presents a certificate made for another
 * name, signed by nobody the connector knows.
 */
const engine = createPostgresqlEngine()
const { connector } = engine

const SSL_REQUEST = 80877103
const dir = mkdtempSync(join(tmpdir(), 'bma-tls-'))
const keyFile = join(dir, 'key.pem')
const certFile = join(dir, 'cert.pem')

interface Peer {
  port: number
  /** What arrived in clear after the answer to SSLRequest, or as the first packet without one. */
  clear: Buffer[]
  /** What arrived inside TLS. */
  secure: Buffer[]
  handshakes: number
  close(): Promise<void>
}

function peer(answer: 'S' | 'N'): Promise<Peer> {
  const state: Omit<Peer, 'port' | 'close'> = { clear: [], secure: [], handshakes: 0 }
  const sockets = new Set<Socket>()
  const context =
    answer === 'S' ? createSecureContext({ key: readFileSync(keyFile), cert: readFileSync(certFile) }) : null
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.once('data', (first) => {
      const isSslRequest = first.length >= 8 && first.readInt32BE(4) === SSL_REQUEST
      if (!isSslRequest) {
        state.clear.push(first)
        socket.destroy()
        return
      }
      socket.write(answer)
      if (context === null) {
        socket.on('data', (d) => state.clear.push(d))
        // a server that has said N waits for the startup packet; give the client time to send it or not
        setTimeout(() => socket.destroy(), 300)
        return
      }
      const tls = new TLSSocket(socket, { isServer: true, secureContext: context })
      tls.on('error', () => {})
      tls.on('secure', () => {
        state.handshakes++
      })
      tls.on('data', (d) => {
        state.secure.push(d)
        tls.destroy()
      })
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        ...state,
        clear: state.clear,
        secure: state.secure,
        get handshakes() {
          return state.handshakes
        },
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

const target = (port: number, ssl_mode: string, extra: Record<string, unknown> = {}) => ({
  index: 7,
  engine: 'postgresql',
  host: '127.0.0.1',
  port,
  ssl_mode,
  connect_timeout: 3,
  ...extra,
})
const creds = { user: 'tls_probe_user', password: 'Tls-Secr3t-Passw0rd' }
const attempt = (port: number, mode: string, extra: Record<string, unknown> = {}) =>
  connector.probe(target(port, mode, extra), creds).then(
    () => null,
    (e: unknown) => connector.normaliseError(e) ?? { kind: 'other', message: String(e) },
  )
const all = (chunks: Buffer[]) => Buffer.concat(chunks).toString('latin1')

beforeAll(() => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '2',
      '-subj',
      '/CN=another-host.example',
      '-addext',
      'subjectAltName=DNS:another-host.example',
    ],
    { stdio: 'ignore' },
  )
})
afterAll(async () => {
  await connector.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

describe('a peer that answers N to the request for TLS', () => {
  it('gets nothing in clear from require, verify-ca and verify-full: no user, no database, no password', async () => {
    for (const mode of ['require', 'verify-ca', 'verify-full']) {
      const p = await peer('N')
      try {
        const e = await attempt(p.port, mode)
        expect([mode, e?.kind]).toEqual([mode, 'connection'])
        await new Promise((r) => setTimeout(r, 100))
        expect([mode, all(p.clear)]).toEqual([mode, ''])
      } finally {
        await p.close()
      }
    }
  })

  it('gets the startup packet from prefer and allow, as libpq sends it, and never the password itself', async () => {
    for (const mode of ['prefer', 'allow', 'disable']) {
      const p = await peer('N')
      try {
        await attempt(p.port, mode)
        await new Promise((r) => setTimeout(r, 100))
        const sent = all(p.clear)
        // the modes that accept a server without TLS name the user to it: that is what they mean
        expect([mode, sent.includes(creds.user)]).toEqual([mode, true])
        expect([mode, sent.includes(creds.password)]).toEqual([mode, false])
      } finally {
        await p.close()
      }
    }
  })
})

describe('a peer with a certificate for another name, signed by nobody known', () => {
  it('is refused by verify-ca and verify-full before anything is sent inside TLS', async () => {
    for (const mode of ['verify-ca', 'verify-full']) {
      const p = await peer('S')
      try {
        const e = await attempt(p.port, mode)
        expect([mode, e?.kind]).toEqual([mode, 'connection'])
        expect(e?.message).toMatch(/certificate|self.signed|verify/i)
        await new Promise((r) => setTimeout(r, 100))
        expect([mode, all(p.secure), all(p.clear)]).toEqual([mode, '', ''])
      } finally {
        await p.close()
      }
    }
  })

  it('with its certificate as the authority: verify-ca accepts it, verify-full refuses the name', async () => {
    const ca = { ssl_ca: certFile }
    const full = await peer('S')
    try {
      const e = await attempt(full.port, 'verify-full', ca)
      expect(e?.kind).toBe('connection')
      expect(e?.message).toMatch(/another-host\.example|altnames|Hostname|IP: 127\.0\.0\.1/i)
      await new Promise((r) => setTimeout(r, 100))
      expect(all(full.secure)).toBe('')
    } finally {
      await full.close()
    }
    const caOnly = await peer('S')
    try {
      await attempt(caOnly.port, 'verify-ca', ca)
      await new Promise((r) => setTimeout(r, 100))
      // the chain is good and the name is not looked at: the startup packet goes out, inside TLS
      expect(caOnly.handshakes).toBeGreaterThan(0)
      expect(all(caOnly.secure)).toContain(creds.user)
      expect(all(caOnly.clear)).toBe('')
    } finally {
      await caOnly.close()
    }
  })

  it('is spoken to by require and prefer, which encrypt without asking who answers', async () => {
    for (const mode of ['require', 'prefer']) {
      const p = await peer('S')
      try {
        await attempt(p.port, mode)
        await new Promise((r) => setTimeout(r, 100))
        expect([mode, all(p.secure).includes(creds.user)]).toEqual([mode, true])
        expect([mode, all(p.secure).includes(creds.password)]).toEqual([mode, false])
        expect([mode, all(p.clear)]).toEqual([mode, ''])
      } finally {
        await p.close()
      }
    }
  })
})

describe('the real server of the run', () => {
  it('a mode that needs TLS never settles for less: against a server without it, the login fails', async () => {
    const plain = await connector.probe(
      { index: 8, engine: 'postgresql', host: HOST, port: PORT, ssl_mode: 'disable' },
      SUPER,
    )
    expect(plain.version).toMatch(/^\d+/)
    const s = await connector.open({
      loginKey: `tls-${process.pid}`,
      server: { index: 8, engine: 'postgresql', host: HOST, port: PORT, ssl_mode: 'disable' },
      creds: SUPER,
      scope: { level: 'server' },
      log: { record: () => {} },
    })
    let tlsOn = false
    try {
      tlsOn = rowsOf(await collect(s.execute(sql('SHOW ssl'))))[0]?.[0] === 'on'
    } finally {
      s.release()
    }
    // the development containers run without TLS; with it, tls.pgtest.ts is the test
    if (tlsOn) return
    for (const mode of ['require', 'verify-ca', 'verify-full']) {
      const e = await connector
        .probe({ index: 9, engine: 'postgresql', host: HOST, port: PORT, ssl_mode: mode }, SUPER)
        .then(
          () => null,
          (err: unknown) => connector.normaliseError(err),
        )
      expect([mode, e?.kind]).toEqual([mode, 'connection'])
    }
    // and the choice made for one mode is not remembered for another mode of the same server
    const prefer = await connector.probe(
      { index: 9, engine: 'postgresql', host: HOST, port: PORT, ssl_mode: 'prefer' },
      SUPER,
    )
    expect(prefer.version).toMatch(/^\d+/)
    const after = await connector
      .probe({ index: 9, engine: 'postgresql', host: HOST, port: PORT, ssl_mode: 'require' }, SUPER)
      .then(
        () => null,
        (err: unknown) => connector.normaliseError(err),
      )
    expect(after?.kind).toBe('connection')
  })
})
