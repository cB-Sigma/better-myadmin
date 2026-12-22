import type { ServerConfig } from '@bettermyadmin/config'
import type { Executed } from '@bettermyadmin/contracts'
import mysql from 'mysql2/promise'
import { Conn } from './connection.ts'
import type { MysqlHost } from './host.ts'
import { type Credentials, connectionOptions } from './pool-manager.ts'
import { connecting } from './public-key.ts'

/** A connection outside the login's pools, and what closes it. */
export interface StandaloneConn {
  conn: Conn
  /** Ends the connection's pool, after the caller released the connection. */
  end(): Promise<void>
}

/**
 * One connection of its own, like PHP's per-request link: for statements whose meaning depends on
 * a new session (the profile of "query 1") and for a server other than the login's (the primary of
 * the change-primary form). No post-connect set-up runs: the caller does what it needs.
 * A connection failure rejects with the driver's error.
 */
export async function openStandalone(
  server: ServerConfig,
  creds: Credentials,
  log: Executed[],
  host: MysqlHost,
): Promise<StandaloneConn> {
  const pool = mysql.createPool({ ...connectionOptions(server, creds), connectionLimit: 1 })
  let conn: Conn
  try {
    conn = new Conn(await connecting(pool.getConnection()), log, host)
  } catch (e) {
    await pool.end().catch(() => {})
    throw e
  }
  return { conn, end: () => pool.end() }
}

/**
 * Connects and disconnects (the setup page's connection test, mysqli_connect with only user,
 * password and host or socket). Rejects with the driver's error.
 */
export async function testConnection(o: {
  user: string
  password: string
  host: string
  port: string
  socket: string
}): Promise<void> {
  const conn = await mysql.createConnection({
    user: o.user,
    password: o.password,
    connectTimeout: 10_000,
    // mysqli asks a server for its RSA public key when the login needs it (caching_sha2_password
    // without TLS); the form has no setting that could say otherwise
    allowPublicKeyRetrieval: true,
    ...(o.socket !== '' && (o.host === '' || o.host === 'localhost')
      ? { socketPath: o.socket }
      : { host: o.host === '' ? 'localhost' : o.host, port: o.port === '' ? 3306 : Number(o.port) }),
  })
  await conn.end().catch(() => {})
}
