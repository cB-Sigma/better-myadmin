import { type Page, expect } from '@playwright/test'

export const PG = {
  user: process.env.BMA_PG_USER ?? 'postgres',
  password: process.env.BMA_PG_PASSWORD ?? 'postgres',
  /** A role that is no superuser and owns nothing of the suite. */
  plainUser: process.env.BMA_PG_PLAIN_USER ?? 'bma_plain',
  plainPassword: process.env.BMA_PG_PLAIN_PASSWORD ?? 'bma_plain',
}
export const E2E_PORT = Number(process.env.BMA_E2E_PG_PORT ?? 8151)
export const MIXED_URL = `http://127.0.0.1:${E2E_PORT + 1}`

/** The database of one run: of this port and this process, so runs side by side do not meet. */
export const DB = `bmae2e_${E2E_PORT}_${process.pid}`

export async function login(page: Page, user = PG.user, password = PG.password, base = '') {
  await page.goto(`${base}/`)
  await page.fill('#input_username', user)
  await page.fill('#input_password', password)
  await page.click('#input_go')
  await expect(page.getByTestId('engine-home')).toBeVisible()
}

/** Runs a script as the logged-in user through the query API; throws on the first failing statement. */
export async function runSql(page: Page, text: string, database?: string): Promise<void> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const path = database === undefined ? '' : `/databases/${encodeURIComponent(database)}`
  const res = await page.request.post(`/api/servers/1${path}/execute`, {
    headers: { 'X-BMA-Token': token },
    data: { query: { language: 'sql:postgresql', text } },
  })
  const body = (await res.json()) as {
    statements?: { text: string; error: { message: string } | null }[]
    error?: { message: string }
  }
  if (!res.ok()) throw new Error(`execute: ${res.status()} ${body.error?.message ?? ''}`)
  const failed = body.statements?.find((s) => s.error !== null)
  if (failed !== undefined) throw new Error(`${failed.error?.message}: ${failed.text.slice(0, 200)}`)
}

/** What the suite browses and edits: tables with and without a key, a view, long and structured values. */
export const FIXTURE = (plain: string) => `
CREATE SCHEMA shop;
CREATE TYPE shop.mood AS ENUM ('happy','sad','ok');
CREATE TABLE shop.customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, email varchar(120) UNIQUE, mood shop.mood DEFAULT 'ok', joined date DEFAULT DATE '2026-01-01', active boolean NOT NULL DEFAULT true, CHECK (name <> ''));
COMMENT ON TABLE shop.customers IS 'People who buy things';
CREATE TABLE shop.orders (id bigserial PRIMARY KEY, customer_id integer NOT NULL REFERENCES shop.customers(id) ON DELETE CASCADE, total numeric(10,2) NOT NULL, tags text[] DEFAULT '{}', meta jsonb, blob bytea, note text);
CREATE INDEX orders_customer ON shop.orders (customer_id);
CREATE TABLE shop.events (at timestamp, what text, n integer);
CREATE VIEW shop.big_orders AS SELECT * FROM shop.orders WHERE total > 100;
CREATE SEQUENCE shop.ticket_seq;
CREATE FUNCTION shop.add(a integer, b integer) RETURNS integer LANGUAGE sql AS 'select a+b';
INSERT INTO shop.customers (name,email,mood) SELECT 'Customer '||g, 'c'||g||'@example.org', (ARRAY['happy','sad','ok'])[1+g%3]::shop.mood FROM generate_series(1,60) g;
INSERT INTO shop.orders (customer_id,total,tags,meta,blob,note) SELECT 1+g%60, (g*7.35)::numeric(10,2), ARRAY['t'||g%3,'x'], jsonb_build_object('n',g,'nested',jsonb_build_object('ok',true)), decode(md5(g::text),'hex'), repeat('long note '||g||' ', 40) FROM generate_series(1,130) g;
INSERT INTO shop.events VALUES ('2026-01-01 10:00','start',1),('2026-01-02 11:00','stop',2),('2026-01-03 12:00','pause',3);
GRANT USAGE ON SCHEMA shop TO ${plain};
GRANT SELECT ON shop.customers TO ${plain};
`

/**
 * What the second slice of pages shows, on top of FIXTURE: types of every sort, a materialized
 * view, overloaded functions, a procedure, a trigger, a partitioned table and inheritance.
 */
export const FIXTURE_MORE = `
CREATE TYPE shop.address AS (street text, city text, zip varchar(10));
CREATE DOMAIN shop.posint AS integer NOT NULL DEFAULT 1 CHECK (VALUE > 0);
CREATE TYPE shop.price_range AS RANGE (subtype = numeric);
COMMENT ON COLUMN shop.customers.email IS 'Where receipts go';
CREATE MATERIALIZED VIEW shop.order_totals AS SELECT customer_id, sum(total) AS total FROM shop.orders GROUP BY customer_id;
CREATE SEQUENCE shop.counter_seq START 100 INCREMENT 5;
CREATE FUNCTION shop.add(a numeric, b numeric) RETURNS numeric LANGUAGE sql AS 'select a+b';
COMMENT ON FUNCTION shop.add(integer, integer) IS 'Adds two integers';
CREATE FUNCTION shop.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.note := coalesce(NEW.note, 'touched'); RETURN NEW; END $$;
CREATE PROCEDURE shop.archive(before date, INOUT moved integer DEFAULT 0) LANGUAGE plpgsql AS $$ BEGIN moved := 0; END $$;
CREATE TRIGGER orders_touch BEFORE INSERT OR UPDATE ON shop.orders FOR EACH ROW EXECUTE FUNCTION shop.touch();
CREATE TABLE shop.measure (id integer NOT NULL, at date NOT NULL, v numeric) PARTITION BY RANGE (at);
CREATE TABLE shop.measure_2026 PARTITION OF shop.measure FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE TABLE shop.measure_2027 PARTITION OF shop.measure FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
CREATE TABLE shop.base_item (id integer, label text);
CREATE TABLE shop.special_item (extra text) INHERITS (shop.base_item);
CREATE SCHEMA empty_one;
`
