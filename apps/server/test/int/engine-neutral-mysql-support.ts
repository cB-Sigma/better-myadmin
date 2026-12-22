import { randomBytes } from 'node:crypto'
import type { ConfigInput, ServerInput } from '@bettermyadmin/config'
import mysql from 'mysql2/promise'
import { MYSQL, testApp, testConfig } from '../support/app.ts'

/**
 * The in-process application with the one MySQL-family test server answering the engine-neutral
 * API too (`Servers[i].neutral_api`), for the tests of that API on MySQL and MariaDB.
 */
export const SQL = 'sql:mysql'

/** A name no other run uses: databases and accounts are shared by the whole server. */
export const unique = (label: string) => `bma_nz_${label}_${randomBytes(4).toString('hex')}`

// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
export type Json = Record<string, any>

export function neutralApp(server: ServerInput = { neutral_api: true }, o: ConfigInput = {}) {
  const t = testApp(testConfig(o, server))
  const req = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await t.req(method, path, body, headers)
    return { ...r, json: r.json as Json }
  }
  return {
    ...t,
    req,
    get: (path: string, headers?: Record<string, string>) => req('GET', path, undefined, headers),
    post: (path: string, body: unknown = {}) => req('POST', path, body),
    async close() {
      await t.deps.engines.closeAll()
      await t.close()
    },
  }
}
export type NeutralApp = ReturnType<typeof neutralApp>

/** `?name=<json>` for the reference parameters of the neutral API. */
export const q = (params: Record<string, unknown>) =>
  `?${Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`)
    .join('&')}`

/** Statements as root, outside the application; the rows of the last one as the server's text. */
export async function admin(...statements: string[]): Promise<Array<Array<string | null>>> {
  const conn = await mysql.createConnection({
    host: MYSQL.host,
    port: MYSQL.port,
    user: MYSQL.user,
    password: MYSQL.password,
    allowPublicKeyRetrieval: true,
    multipleStatements: false,
  })
  try {
    let rows: Array<Array<string | null>> = []
    for (const sql of statements) {
      const [result] = await conn.query({ sql, rowsAsArray: true, typeCast: false })
      rows = Array.isArray(result)
        ? (result as Array<Array<Buffer | null>>).map((r) =>
            r.map((v) => (v === null ? null : v.toString('utf8'))),
          )
        : []
    }
    return rows
  } finally {
    await conn.end()
  }
}

export async function isMariaDb(): Promise<boolean> {
  return /mariadb/i.test((await admin('SELECT VERSION()'))[0]?.[0] ?? '')
}

/** The connections of an account that are open right now. */
export async function connectionsOf(user: string): Promise<number> {
  const rows = await admin(
    `SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = '${user.replace(/'/g, "''")}'`,
  )
  return Number(rows[0]?.[0] ?? 0)
}

export async function until(check: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return check()
}

/** The tables of the tests in a new database. */
export async function createFixture(db: string): Promise<void> {
  const at = (t: string) => `\`${db}\`.\`${t}\``
  await admin(
    `CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`,
    `CREATE TABLE ${at('customers')} (
       id INT NOT NULL AUTO_INCREMENT,
       first_name VARCHAR(50) NOT NULL,
       last_name VARCHAR(50) NOT NULL,
       email VARCHAR(100) NOT NULL,
       born DATE NULL,
       active TINYINT(1) NOT NULL DEFAULT 1,
       mood ENUM('sad','ok','happy') NOT NULL DEFAULT 'ok',
       tags SET('math','code','art') NOT NULL DEFAULT '',
       attrs JSON NULL,
       balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,
       score DOUBLE NULL,
       seen DATETIME NULL,
       at TIME NULL,
       yr YEAR NULL,
       bits BIT(8) NULL,
       bin VARBINARY(8) NULL,
       notes TEXT NULL,
       full_name VARCHAR(120) AS (CONCAT(first_name, ' ', last_name)) VIRTUAL,
       PRIMARY KEY (id),
       UNIQUE KEY email (email)
     ) ENGINE=InnoDB COMMENT='people'`,
    `INSERT INTO ${at('customers')}
       (id, first_name, last_name, email, born, active, mood, tags, attrs, balance, score, seen, at, yr, bits, bin, notes)
     VALUES
       (10, 'Ada', 'Lovelace', 'ada@example.org', '1815-12-10', 1, 'happy', 'math,code', '{"vip": true, "emoji": "x"}',
        120.50, 9.5, '2025-03-01 10:00:00', '10:00:00', 2025, b'00000101', x'00ff10', '${'long text '.repeat(40)}'),
       (11, 'Grace', 'Hopper', 'grace@example.org', '1906-12-09', 1, 'ok', 'code', '{"vip": false}',
        9.99, NULL, '2025-04-01 08:30:00', '08:30:00', 2024, b'00000001', x'01', NULL),
       (12, 'Zoë', 'Müller', 'zoe@example.org', NULL, 0, 'sad', '', NULL,
        0.00, 1.25, NULL, NULL, NULL, NULL, NULL, 'ünï'),
       (13, 'Tim', 'O''Neil', 'tim@example.org', '1990-01-01', 1, 'ok', 'art', '{"n": 3}',
        55.00, 3, '2025-02-01 00:00:00', '23:59:59', 1999, b'11111111', x'ff', 'semi;colon')`,
    `CREATE TABLE ${at('orders')} (
       id INT NOT NULL AUTO_INCREMENT,
       customer_id INT NOT NULL,
       amount DECIMAL(10,2) NOT NULL,
       region VARCHAR(8) NOT NULL,
       status VARCHAR(12) NOT NULL DEFAULT 'new',
       external_ref VARCHAR(20) NULL,
       placed_at DATETIME NOT NULL,
       PRIMARY KEY (id),
       KEY customer (customer_id),
       CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES ${at('customers')} (id)
     ) ENGINE=InnoDB`,
    `INSERT INTO ${at('orders')} (id, customer_id, amount, region, status, external_ref, placed_at) VALUES
       (1000, 10, 10.00, 'eu', 'paid', 'A-1', '2025-03-02 12:00:00'),
       (1001, 10, 250.00, 'eu', 'void', NULL, '2025-03-05 12:00:00'),
       (1002, 11, 9.99, 'us', 'new', 'B-7', '2025-01-15 09:00:00')`,
    `CREATE TABLE ${at('keyless')} (a INT NULL, b VARCHAR(20) NULL, c VARCHAR(20) NULL) ENGINE=InnoDB`,
    `INSERT INTO ${at('keyless')} VALUES (1, 'dup', NULL), (1, 'dup', NULL), (2, 'solo', 'x')`,
    `CREATE TABLE ${at('unique_only')} (
       code VARCHAR(10) NOT NULL,
       label VARCHAR(20) NOT NULL DEFAULT 'none',
       UNIQUE KEY code (code)
     ) ENGINE=InnoDB`,
    `INSERT INTO ${at('unique_only')} VALUES ('a', 'first'), ('b', 'second')`,
    `CREATE VIEW ${at('v_customers')} AS SELECT id, first_name, active FROM ${at('customers')}`,
    `CREATE VIEW ${at('v_totals')} AS SELECT region, COUNT(*) AS n FROM ${at('orders')} GROUP BY region`,
    `CREATE PROCEDURE \`${db}\`.\`p_two\`() BEGIN SELECT 1 AS one; SELECT 2 AS two; END`,
    `CREATE FUNCTION \`${db}\`.\`f_twice\`(n INT) RETURNS INT DETERMINISTIC RETURN n * 2`,
    `CREATE TRIGGER \`${db}\`.\`orders_bi\` BEFORE INSERT ON ${at('orders')} FOR EACH ROW
       BEGIN IF NEW.status = '' THEN SET NEW.status = 'new'; END IF; END`,
  )
}
