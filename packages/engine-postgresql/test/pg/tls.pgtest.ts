import { afterAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { HOST, SUPER, collect, request, rowsOf, shared, sql } from './support.ts'

const MD5 = shared('md5')
const SCRAM = shared('scram')

/**
 * Needs a second server with TLS on (a self-signed certificate) and `md5` as its host
 * authentication method, at BMA_PG_TLS_PORT; skipped without it.
 *   docker run -e POSTGRES_PASSWORD=postgres -e POSTGRES_HOST_AUTH_METHOD=md5 postgres:18 \
 *     -c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem \
 *     -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key
 */
const TLS_PORT = Number(process.env.BMA_PG_TLS_PORT ?? 0)
const engine = createPostgresqlEngine()
const { connector } = engine
const tls = (ssl_mode: string) => ({ index: 2, engine: 'postgresql', host: HOST, port: TLS_PORT, ssl_mode })

async function encrypted(mode: string): Promise<string> {
  const s = await connector.open(request({ level: 'server' }, { server: tls(mode) }))
  try {
    const rows = rowsOf(
      await collect(
        s.execute(sql('SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()')),
      ),
    )
    return rows[0]?.[0] as string
  } finally {
    s.release()
  }
}

afterAll(() => connector.closeAll())

describe.skipIf(TLS_PORT === 0)('TLS and password methods', () => {
  it('encrypts with require and prefer, not with disable, and tries plain first with allow', async () => {
    expect(await encrypted('require')).toBe('t')
    expect(await encrypted('prefer')).toBe('t')
    expect(await encrypted('disable')).toBe('f')
    expect(await encrypted('allow')).toBe('f')
  })

  it('refuses a certificate it cannot verify with verify-ca and verify-full', async () => {
    for (const mode of ['verify-ca', 'verify-full']) {
      const e = await connector.probe(tls(mode), SUPER).then(
        () => null,
        (err) => connector.normaliseError(err),
      )
      expect(e?.kind, mode).toBe('connection')
      expect(e?.message).toMatch(/certificate/i)
    }
  })

  it('signs in with a SCRAM and with an MD5 password', async () => {
    const s = await connector.open(request({ level: 'server' }, { server: tls('require') }))
    const items = await collect(
      s.execute(
        sql(`DROP ROLE IF EXISTS ${MD5}; DROP ROLE IF EXISTS ${SCRAM};
             SET password_encryption = 'md5'; CREATE ROLE ${MD5} LOGIN PASSWORD 'md5-secret';
             SET password_encryption = 'scram-sha-256'; CREATE ROLE ${SCRAM} LOGIN PASSWORD 'scram-secret';
             SELECT rolname, substr(rolpassword, 1, 3) FROM pg_catalog.pg_authid WHERE rolname IN ('${MD5}', '${SCRAM}') ORDER BY 1`),
      ),
    )
    s.release()
    expect(rowsOf(items)).toEqual([
      [MD5, 'md5'],
      [SCRAM, 'SCR'],
    ])
    expect((await connector.probe(tls('require'), { user: MD5, password: 'md5-secret' })).flavor).toBe(
      'postgresql',
    )
    expect((await connector.probe(tls('require'), { user: SCRAM, password: 'scram-secret' })).flavor).toBe(
      'postgresql',
    )
    for (const user of [MD5, SCRAM]) {
      const e = await connector.probe(tls('require'), { user, password: 'wrong' }).then(
        () => null,
        (err) => connector.normaliseError(err),
      )
      expect(e).toMatchObject({ kind: 'auth', sqlState: '28P01' })
    }
  })
})
