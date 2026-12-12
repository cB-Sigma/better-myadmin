import { type Page, expect } from '@playwright/test'

export const MSSQL = {
  user: process.env.BMA_MSSQL_USER ?? 'sa',
  password: process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!',
}
export const E2E_PORT = Number(process.env.BMA_E2E_MSSQL_PORT ?? 8161)

/** The database of one run: of this port and this process, so runs side by side do not meet. */
export const DB = `bmas_e2e_${E2E_PORT}_${process.pid}`

export async function login(page: Page, user = MSSQL.user, password = MSSQL.password) {
  await page.goto('/')
  await page.fill('#input_username', user)
  await page.fill('#input_password', password)
  await page.click('#input_go')
  await expect(page.getByTestId('engine-home')).toBeVisible()
}

/**
 * Runs batches as the logged-in user through the query API, one request each (a CREATE VIEW,
 * PROCEDURE, FUNCTION or TRIGGER must be alone in its batch); throws on the first failure.
 */
export async function runSql(page: Page, batches: readonly string[], database?: string): Promise<void> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const path = database === undefined ? '' : `/databases/${encodeURIComponent(database)}`
  for (const text of batches) {
    const res = await page.request.post(`/api/servers/1${path}/execute`, {
      headers: { 'X-BMA-Token': token },
      data: { query: { language: 'sql:mssql', text } },
    })
    const body = (await res.json()) as {
      statements?: { text: string; error: { message: string } | null }[]
      error?: { message: string }
    }
    if (!res.ok()) throw new Error(`execute: ${res.status()} ${body.error?.message ?? ''}`)
    const failed = body.statements?.find((s) => s.error !== null)
    if (failed !== undefined) throw new Error(`${failed.error?.message}: ${failed.text.slice(0, 200)}`)
  }
}

/** Drops the database of the run, closing what else is connected to it. */
export const DROP = (db: string) =>
  `IF DB_ID(N'${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END`

/**
 * What the suite browses, edits and looks at: tables with an identity, a computed column, a row
 * version and a reference, a table without a key, a view, a procedure, a function, a trigger, an
 * alias type and a synonym. SQL Server 2017 and later.
 */
export const FIXTURE: readonly string[] = [
  'CREATE SCHEMA shop',
  'CREATE TYPE shop.posint FROM int NOT NULL',
  `CREATE TABLE shop.customers (
     id int IDENTITY(1,1) CONSTRAINT customers_pk PRIMARY KEY,
     name nvarchar(100) NOT NULL CONSTRAINT customers_name_check CHECK (name <> N''),
     email varchar(120) NULL CONSTRAINT customers_email_uq UNIQUE,
     joined date NULL CONSTRAINT customers_joined_df DEFAULT '2026-01-01',
     active bit NOT NULL CONSTRAINT customers_active_df DEFAULT 1,
     score shop.posint)`,
  `CREATE TABLE shop.orders (
     id bigint IDENTITY(1,1) CONSTRAINT orders_pk PRIMARY KEY,
     customer_id int NOT NULL CONSTRAINT orders_customer_fk REFERENCES shop.customers (id) ON DELETE CASCADE,
     total decimal(10,2) NOT NULL,
     doubled AS (total * 2) PERSISTED,
     ver rowversion,
     note nvarchar(max) NULL)`,
  'CREATE INDEX orders_customer ON shop.orders (customer_id) INCLUDE (total)',
  'CREATE TABLE shop.events (at datetime2 NULL, what nvarchar(20) NULL, n int NULL)',
  'CREATE VIEW shop.big_orders AS SELECT id, customer_id, total FROM shop.orders WHERE total > 100',
  'CREATE PROCEDURE shop.archive @before date AS BEGIN SELECT @before AS b END',
  'CREATE FUNCTION shop.add2 (@a int, @b int) RETURNS int AS BEGIN RETURN @a + @b END',
  'CREATE TRIGGER shop.orders_touch ON shop.orders AFTER INSERT AS BEGIN SET NOCOUNT ON END',
  'CREATE SYNONYM dbo.clients FOR shop.customers',
  `INSERT INTO shop.customers (name, email, score)
     SELECT TOP 60 CONCAT(N'Customer ', n), CONCAT('c', n, '@example.org'), n
       FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects) AS x ORDER BY n`,
  `INSERT INTO shop.orders (customer_id, total, note)
     SELECT TOP 130 1 + n % 60, n * 7.35, REPLICATE(CONCAT(N'long note ', n, N' '), 40)
       FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects) AS x ORDER BY n`,
  "INSERT INTO shop.events VALUES ('2026-01-01 10:00', N'start', 1), ('2026-01-02 11:00', N'stop', 2), ('2026-01-03 12:00', N'pause', 3)",
]
