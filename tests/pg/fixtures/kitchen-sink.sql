-- The kitchen sink: one of (nearly) every kind of object the PostgreSQL engine has to read, show and
-- write back, in one database. Fixture A of the dump oracles (docs/architecture/18-multi-engine.md,
-- O1 and O2) until the `regression` database takes over the breadth, and the place to add an object
-- kind when a phase starts covering it.
--
-- Loaded by the server's own psql (tests/pg/support/database.ts), as the superuser, into an empty
-- database made from template0. It loads on PostgreSQL 15 to 19: what a major added sits in a
-- `\if :pgNN` block. It uses only what the official image ships (contrib extensions included) and the
-- roles of docker/seed/pg/10-roles.sql (bma_test, bma_managed, bma_plain).
--
-- Not here, on purpose: subscriptions (a database with one cannot be dropped or used as a
-- template), tablespaces and roles (they belong to the cluster, not to the database), large objects.

\set ON_ERROR_STOP 1
SET client_min_messages = warning;
SELECT current_setting('server_version_num')::int AS vnum \gset
SELECT :vnum >= 160000 AS pg16, :vnum >= 170000 AS pg17, :vnum >= 180000 AS pg18, :vnum >= 190000 AS pg19 \gset

-- ---------------------------------------------------------------------------------------------
-- Schemas and extensions
-- ---------------------------------------------------------------------------------------------
CREATE SCHEMA app;
COMMENT ON SCHEMA app IS 'The application''s tables; a comment with ''quotes'' and a
second line';
CREATE SCHEMA audit AUTHORIZATION bma_test;
CREATE SCHEMA ext;
CREATE SCHEMA "Mixed Case";
CREATE SCHEMA "sélect; --";

CREATE EXTENSION hstore WITH SCHEMA ext;
CREATE EXTENSION citext WITH SCHEMA ext;
CREATE EXTENSION pg_trgm WITH SCHEMA ext;
CREATE EXTENSION btree_gist WITH SCHEMA ext;
CREATE EXTENSION bloom WITH SCHEMA ext;
CREATE EXTENSION ltree WITH SCHEMA ext;
CREATE EXTENSION postgres_fdw WITH SCHEMA ext;
CREATE EXTENSION "uuid-ossp" WITH SCHEMA ext;
COMMENT ON EXTENSION hstore IS 'key/value pairs (comment changed by the fixture)';

-- ---------------------------------------------------------------------------------------------
-- Types, domains, collations, text search
-- ---------------------------------------------------------------------------------------------
CREATE TYPE app.mood AS ENUM ('sad', 'ok', 'happy', 'it''s complicated');
COMMENT ON TYPE app.mood IS 'An enum';
CREATE TYPE app.address_t AS (street text, city text, zip varchar(12), geo point);
COMMENT ON COLUMN app.address_t.zip IS 'postal code';
CREATE TYPE app.float_range AS RANGE (subtype = float8, subtype_diff = float8mi);
CREATE DOMAIN app.email AS ext.citext
  CONSTRAINT email_has_at CHECK (VALUE OPERATOR(ext.~) '^[^@\s]+@[^@\s]+$');
CREATE DOMAIN app.positive_int AS integer DEFAULT 1 NOT NULL CHECK (VALUE > 0);
CREATE DOMAIN app.us_zip AS text COLLATE "C" CONSTRAINT us_zip_format CHECK (VALUE ~ '^\d{5}(-\d{4})?$');
COMMENT ON DOMAIN app.email IS 'An e-mail address, compared without case';
CREATE TYPE "Mixed Case"."Weird Enum" AS ENUM ('a b', 'ünï', '"quoted"', '');

CREATE COLLATION app.german (provider = icu, locale = 'de-DE');
CREATE COLLATION app.numeric_order (provider = icu, locale = 'en-u-kn-true');
COMMENT ON COLLATION app.numeric_order IS 'natural sort order of digits';

CREATE TEXT SEARCH DICTIONARY app.simple_nostop (TEMPLATE = pg_catalog.simple);
CREATE TEXT SEARCH CONFIGURATION app.plain (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION app.plain ALTER MAPPING FOR asciiword WITH app.simple_nostop;

-- ---------------------------------------------------------------------------------------------
-- Sequences
-- ---------------------------------------------------------------------------------------------
CREATE SEQUENCE app.order_no_seq AS bigint INCREMENT BY 5 MINVALUE 100 MAXVALUE 999999 START WITH 100 CACHE 10 CYCLE;
COMMENT ON SEQUENCE app.order_no_seq IS 'Order numbers, in steps of five';
CREATE SEQUENCE app.countdown AS smallint INCREMENT BY -1 MINVALUE 1 MAXVALUE 100 START WITH 100 NO CYCLE;
CREATE SEQUENCE "Mixed Case"."Seq With Space";
SELECT pg_catalog.nextval('app.order_no_seq');

-- ---------------------------------------------------------------------------------------------
-- Tables: every constraint kind, identity / serial / generated columns, defaults, storage options
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.customers (
  id bigint GENERATED ALWAYS AS IDENTITY (START WITH 10 INCREMENT BY 1) PRIMARY KEY,
  legacy_id serial,
  email app.email NOT NULL,
  first_name text NOT NULL,
  last_name text COLLATE app.german NOT NULL,
  full_name text GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED,
  mood app.mood DEFAULT 'ok'::app.mood,
  home app.address_t,
  zip app.us_zip,
  tags text[] DEFAULT '{}'::text[] NOT NULL,
  scores integer[][],
  attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
  props ext.hstore,
  path ext.ltree,
  balance numeric(12,2) DEFAULT 0 NOT NULL,
  ratio double precision,
  active boolean DEFAULT true NOT NULL,
  born date,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp(3) without time zone,
  avatar bytea,
  token uuid DEFAULT ext.uuid_generate_v4(),
  ip inet,
  notes text,
  CONSTRAINT customers_email_key UNIQUE (email),
  CONSTRAINT customers_balance_check CHECK (balance >= (-1000)::numeric),
  CONSTRAINT "names are not empty" CHECK (first_name <> '' AND last_name <> '')
) WITH (fillfactor = 80, autovacuum_enabled = true);
COMMENT ON TABLE app.customers IS 'People who buy things';
COMMENT ON COLUMN app.customers.full_name IS 'first and last name, generated';
COMMENT ON CONSTRAINT "names are not empty" ON app.customers IS 'a named check';
ALTER TABLE app.customers ALTER COLUMN notes SET STORAGE EXTERNAL;
ALTER TABLE app.customers ALTER COLUMN last_name SET STATISTICS 500;
ALTER TABLE app.customers ALTER COLUMN attrs SET (n_distinct = 100);

CREATE TABLE app.orders (
  id integer GENERATED BY DEFAULT AS IDENTITY (START WITH 1000) PRIMARY KEY,
  customer_id bigint NOT NULL,
  order_no bigint DEFAULT nextval('app.order_no_seq'::regclass) NOT NULL,
  region text DEFAULT 'eu' NOT NULL,
  external_ref text,
  amount numeric(12,2) NOT NULL,
  currency character(3) DEFAULT 'EUR' NOT NULL,
  placed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
  active_during tstzrange,
  status text DEFAULT 'new' NOT NULL,
  CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES app.customers (id)
    ON UPDATE RESTRICT ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT orders_amount_positive CHECK (amount > 0::numeric),
  CONSTRAINT orders_status_known CHECK (status = ANY (ARRAY['new'::text, 'paid'::text, 'shipped'::text, 'void'::text])),
  CONSTRAINT orders_region_no_key UNIQUE (region, order_no),
  CONSTRAINT orders_external_ref_key UNIQUE NULLS NOT DISTINCT (external_ref),
  CONSTRAINT orders_no_overlap EXCLUDE USING gist (customer_id WITH =, active_during WITH &&) WHERE (status <> 'void'::text)
);
ALTER SEQUENCE app.order_no_seq OWNED BY app.orders.order_no;
ALTER TABLE app.orders OWNER TO bma_test;

CREATE TABLE app.order_items (
  order_id integer NOT NULL,
  line_no smallint NOT NULL,
  region text NOT NULL,
  order_no bigint NOT NULL,
  sku character varying(40) NOT NULL,
  quantity app.positive_int,
  unit_price money,
  discount real DEFAULT 0,
  PRIMARY KEY (order_id, line_no),
  CONSTRAINT order_items_order_fk FOREIGN KEY (order_id) REFERENCES app.orders (id) ON DELETE CASCADE,
  CONSTRAINT order_items_region_no_fk FOREIGN KEY (region, order_no) REFERENCES app.orders (region, order_no)
    MATCH FULL ON UPDATE CASCADE ON DELETE SET NULL (order_no) NOT VALID
);

-- a self-reference, ON DELETE SET DEFAULT, and a check that is not validated
CREATE TABLE app.categories (
  id integer PRIMARY KEY,
  parent_id integer DEFAULT 0 REFERENCES app.categories (id) ON DELETE SET DEFAULT,
  name text NOT NULL,
  position integer
);
ALTER TABLE app.categories ADD CONSTRAINT categories_position_check CHECK (position >= 0) NOT VALID;

CREATE UNLOGGED TABLE app.scratch (k text PRIMARY KEY, v jsonb) WITH (fillfactor = 50);

-- inheritance (the pre-partitioning kind), with a check that children do not inherit
CREATE TABLE audit.log (
  id bigserial PRIMARY KEY,
  at timestamp with time zone DEFAULT now() NOT NULL,
  actor name DEFAULT CURRENT_USER NOT NULL,
  what text NOT NULL,
  CONSTRAINT log_only_parent CHECK (what <> 'child') NO INHERIT
);
CREATE TABLE audit.log_detail (detail jsonb, CONSTRAINT log_detail_object CHECK (jsonb_typeof(detail) = 'object'::text)) INHERITS (audit.log);
ALTER TABLE audit.log OWNER TO bma_test;
ALTER TABLE audit.log_detail OWNER TO bma_test;

-- declarative partitioning: range, with a list sub-partition, a hash table and a default partition
CREATE TABLE app.events (
  id bigint GENERATED BY DEFAULT AS IDENTITY,
  at timestamp with time zone NOT NULL,
  kind text NOT NULL,
  payload jsonb,
  PRIMARY KEY (id, at, kind)
) PARTITION BY RANGE (at);
CREATE TABLE app.events_2024 PARTITION OF app.events FOR VALUES FROM ('2024-01-01 00:00:00+00') TO ('2025-01-01 00:00:00+00');
CREATE TABLE app.events_2025 PARTITION OF app.events FOR VALUES FROM ('2025-01-01 00:00:00+00') TO ('2026-01-01 00:00:00+00') PARTITION BY LIST (kind);
CREATE TABLE app.events_2025_click PARTITION OF app.events_2025 FOR VALUES IN ('click', 'tap');
CREATE TABLE app.events_2025_other PARTITION OF app.events_2025 DEFAULT;
CREATE TABLE app.events_rest PARTITION OF app.events DEFAULT;
CREATE INDEX events_kind_idx ON app.events (kind);
COMMENT ON TABLE app.events IS 'Partitioned by year';

CREATE TABLE app.shards (tenant integer NOT NULL, k text NOT NULL, v text, PRIMARY KEY (tenant, k)) PARTITION BY HASH (tenant);
CREATE TABLE app.shards_0 PARTITION OF app.shards FOR VALUES WITH (MODULUS 2, REMAINDER 0);
CREATE TABLE app.shards_1 PARTITION OF app.shards FOR VALUES WITH (MODULUS 2, REMAINDER 1);

-- a table without any key (row edits have nothing but ctid), and one with only a unique index
CREATE TABLE app.keyless (a integer, b text, c text);
CREATE TABLE app.unique_only (code text NOT NULL, label text);
CREATE UNIQUE INDEX unique_only_code_idx ON app.unique_only (code);
ALTER TABLE app.unique_only REPLICA IDENTITY USING INDEX unique_only_code_idx;
ALTER TABLE app.keyless REPLICA IDENTITY FULL;

-- one column of (nearly) every built-in type, for the structure view and the dumps
CREATE TABLE app.all_types (
  c_int2 smallint, c_int4 integer, c_int8 bigint, c_numeric numeric, c_numeric_ps numeric(20,6),
  c_float4 real, c_float8 double precision, c_money money, c_bool boolean,
  c_char character(5), c_varchar character varying(20), c_text text, c_name name, c_bpchar bpchar,
  c_bytea bytea, c_bit bit(8), c_varbit bit varying(16),
  c_date date, c_time time(3) without time zone, c_timetz time with time zone,
  c_ts timestamp without time zone, c_tstz timestamp(6) with time zone,
  c_interval interval, c_interval_f interval day to second(2),
  c_uuid uuid, c_json json, c_jsonb jsonb, c_jsonpath jsonpath, c_xml xml,
  c_inet inet, c_cidr cidr, c_macaddr macaddr, c_macaddr8 macaddr8,
  c_point point, c_line line, c_lseg lseg, c_box box, c_path path, c_polygon polygon, c_circle circle,
  c_tsvector tsvector, c_tsquery tsquery,
  c_int4range int4range, c_int8range int8range, c_numrange numrange, c_daterange daterange,
  c_tsrange tsrange, c_tstzrange tstzrange, c_int4multirange int4multirange, c_datemultirange datemultirange,
  c_oid oid, c_regclass regclass, c_regtype regtype, c_pg_lsn pg_lsn, c_xid8 xid8,
  c_int_arr integer[], c_text_arr2 text[][], c_enum_arr app.mood[], c_comp_arr app.address_t[],
  c_range_own app.float_range, c_domain app.email, c_hstore ext.hstore, c_ltree ext.ltree
);

-- ---------------------------------------------------------------------------------------------
-- Indexes: every access method the image has, and the options a definition can carry
-- ---------------------------------------------------------------------------------------------
CREATE INDEX customers_name_idx ON app.customers (last_name COLLATE "C" DESC NULLS LAST, first_name text_pattern_ops);
CREATE INDEX customers_lower_email_idx ON app.customers (lower((email)::text));
CREATE UNIQUE INDEX customers_active_token_idx ON app.customers (token) WHERE active;
CREATE INDEX customers_covering_idx ON app.customers (created_at) INCLUDE (email, balance) WITH (fillfactor = 70);
CREATE INDEX customers_attrs_gin ON app.customers USING gin (attrs jsonb_path_ops);
CREATE INDEX customers_tags_gin ON app.customers USING gin (tags) WITH (fastupdate = off);
CREATE INDEX customers_name_trgm ON app.customers USING gin (first_name ext.gin_trgm_ops);
CREATE INDEX customers_path_gist ON app.customers USING gist (path);
CREATE INDEX customers_ip_spgist ON app.customers USING spgist (ip);
CREATE INDEX customers_token_hash ON app.customers USING hash (token);
CREATE INDEX customers_created_brin ON app.customers USING brin (created_at) WITH (pages_per_range = 16);
CREATE INDEX customers_bloom ON app.customers USING bloom (legacy_id, (balance::integer)) WITH (length = 80, col1 = 2, col2 = 4);
CREATE UNIQUE INDEX customers_names_nnd ON app.customers (first_name, last_name, born) NULLS NOT DISTINCT;
CREATE INDEX orders_during_gist ON app.orders USING gist (active_during);
CREATE INDEX orders_placed_idx ON app.orders (placed_at DESC);
ALTER TABLE app.orders CLUSTER ON orders_placed_idx;
COMMENT ON INDEX app.customers_lower_email_idx IS 'case-insensitive look-up';
CREATE STATISTICS app.orders_region_status (ndistinct, dependencies, mcv) ON region, status FROM app.orders;
CREATE STATISTICS app.orders_expr_stats ON (date_trunc('day'::text, placed_at AT TIME ZONE 'UTC'::text)), region FROM app.orders;

-- ---------------------------------------------------------------------------------------------
-- Functions, procedures, aggregates, operators
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.add(a integer, b integer) RETURNS integer
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE COST 1
  AS 'SELECT a + b';
COMMENT ON FUNCTION app.add(integer, integer) IS 'adds; an old-style string body';

-- overloaded, with defaults and a variadic argument
CREATE FUNCTION app.add(a numeric, b numeric DEFAULT 1, VARIADIC rest numeric[] DEFAULT '{}'::numeric[]) RETURNS numeric
  LANGUAGE sql STABLE
  AS $$ SELECT a + b + COALESCE((SELECT sum(x) FROM unnest(rest) AS x), 0) $$;

-- a standard-SQL body: semicolons that end nothing (PostgreSQL 14 and later)
CREATE FUNCTION app.order_total(p_order integer) RETURNS numeric
  LANGUAGE sql STABLE
  BEGIN ATOMIC
    SELECT COALESCE(sum((i.quantity)::numeric * (i.unit_price)::numeric), 0::numeric)
      FROM app.order_items i
     WHERE i.order_id = p_order;
  END;

CREATE FUNCTION app.customer_orders(p_customer bigint) RETURNS TABLE (order_id integer, amount numeric, placed timestamp with time zone)
  LANGUAGE sql STABLE ROWS 20
  BEGIN ATOMIC
    SELECT o.id, o.amount, o.placed_at FROM app.orders o WHERE o.customer_id = p_customer ORDER BY o.placed_at;
  END;

-- plpgsql with a tagged dollar quote, a nested one, and text that looks like a statement end
CREATE FUNCTION app.touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $body$
DECLARE
  note text := $q$it's; a "string" with $$ inside; $q$;
BEGIN
  -- a comment with a semicolon; and a quote '
  NEW.updated_at := now() AT TIME ZONE 'UTC';
  IF TG_OP = 'UPDATE' AND NEW.notes IS NULL THEN
    NEW.notes := note;
  END IF;
  RETURN NEW;
END;
$body$;

CREATE FUNCTION audit.record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'audit'
  SET statement_timeout TO '5s'
  AS $$
BEGIN
  INSERT INTO audit.log (what) VALUES (TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME || ' ' || TG_OP);
  RETURN NULL;
END;
$$;

CREATE FUNCTION audit.count_changes() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  INSERT INTO audit.log (what) SELECT 'orders: ' || count(*) || ' new rows' FROM new_rows;
  RETURN NULL;
END;
$$;

CREATE FUNCTION app.series(n integer, OUT i integer, OUT square integer) RETURNS SETOF record
  LANGUAGE plpgsql IMMUTABLE LEAKPROOF
  AS $$
BEGIN
  FOR i IN 1..n LOOP
    square := i * i;
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE PROCEDURE app.void_order(IN p_order integer, INOUT p_done boolean DEFAULT false)
  LANGUAGE plpgsql
  AS $$
BEGIN
  UPDATE app.orders SET status = 'void' WHERE id = p_order;
  p_done := FOUND;
END;
$$;
COMMENT ON PROCEDURE app.void_order(integer, boolean) IS 'marks an order void';

CREATE PROCEDURE app.reset_scratch()
  LANGUAGE sql
  BEGIN ATOMIC
    DELETE FROM app.scratch;
    INSERT INTO app.scratch (k, v) VALUES ('reset', 'true'::jsonb);
  END;

CREATE FUNCTION "Mixed Case"."My Func"("the arg" text, "select" integer DEFAULT 1) RETURNS text
  LANGUAGE sql IMMUTABLE
  AS $_$ SELECT repeat($1, $2) $_$;

CREATE FUNCTION app.float_range_len(app.float_range) RETURNS double precision
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT upper($1) - lower($1) $$;

CREATE AGGREGATE app.product(numeric) (SFUNC = numeric_mul, STYPE = numeric, INITCOND = '1');
COMMENT ON AGGREGATE app.product(numeric) IS 'the product of the values';

CREATE FUNCTION app.mood_gt(app.mood, app.mood) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT $1 > $2 $$;
CREATE OPERATOR app.>>> (FUNCTION = app.mood_gt, LEFTARG = app.mood, RIGHTARG = app.mood);
COMMENT ON OPERATOR app.>>> (app.mood, app.mood) IS 'is happier than';

CREATE FUNCTION app.mood_to_int(app.mood) RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT array_position(enum_range(NULL::app.mood), $1) $$;
CREATE CAST (app.mood AS integer) WITH FUNCTION app.mood_to_int(app.mood) AS ASSIGNMENT;

-- ---------------------------------------------------------------------------------------------
-- Views, materialised views, rules
-- ---------------------------------------------------------------------------------------------
CREATE VIEW app.customer_totals AS
  SELECT c.id, c.full_name, count(o.id) AS orders, COALESCE(sum(o.amount), 0::numeric) AS total
    FROM app.customers c
    LEFT JOIN app.orders o ON o.customer_id = c.id AND o.status <> 'void'::text
   GROUP BY c.id, c.full_name;
COMMENT ON VIEW app.customer_totals IS 'orders and amounts per customer';
COMMENT ON COLUMN app.customer_totals.total IS 'sum of the non-void orders';

CREATE VIEW app.active_customers WITH (security_barrier = true, security_invoker = true) AS
  SELECT id, email, first_name, last_name, active FROM app.customers WHERE active
  WITH CASCADED CHECK OPTION;

CREATE RECURSIVE VIEW app.category_tree (id, parent_id, name, depth, path) AS
  SELECT c.id, c.parent_id, c.name, 0, ARRAY[c.id] FROM app.categories c WHERE c.parent_id IS NULL
  UNION ALL
  SELECT c.id, c.parent_id, c.name, t.depth + 1, t.path || c.id FROM app.categories c JOIN category_tree t ON c.parent_id = t.id;

CREATE VIEW "Mixed Case"."View With ""Quotes""" AS
  SELECT 1 AS "one", 'x'::text AS "select", now() AS "now()";

CREATE MATERIALIZED VIEW app.daily_sales AS
  SELECT (date_trunc('day'::text, placed_at AT TIME ZONE 'UTC'::text))::date AS day, region, count(*) AS orders, sum(amount) AS amount
    FROM app.orders
   GROUP BY 1, 2
  WITH DATA;
CREATE UNIQUE INDEX daily_sales_day_region_idx ON app.daily_sales (day, region);
COMMENT ON MATERIALIZED VIEW app.daily_sales IS 'refreshed nightly';
CREATE MATERIALIZED VIEW app.stale_report WITH (fillfactor = 90) AS
  SELECT id, email FROM app.customers
  WITH NO DATA;

CREATE RULE scratch_protect AS ON DELETE TO app.scratch WHERE (old.k = 'keep'::text) DO INSTEAD NOTHING;
CREATE RULE keyless_log AS ON INSERT TO app.keyless DO ALSO INSERT INTO audit.log (what) VALUES ('keyless insert');
COMMENT ON RULE scratch_protect ON app.scratch IS 'the row "keep" cannot be deleted';

-- ---------------------------------------------------------------------------------------------
-- Triggers, of every timing and level; an event trigger
-- ---------------------------------------------------------------------------------------------
CREATE TRIGGER customers_touch BEFORE INSERT OR UPDATE OF first_name, last_name, notes ON app.customers
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER customers_audit AFTER INSERT OR DELETE OR UPDATE OR TRUNCATE ON app.customers
  FOR EACH STATEMENT EXECUTE FUNCTION audit.record();
CREATE TRIGGER orders_count AFTER INSERT ON app.orders
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION audit.count_changes();
CREATE CONSTRAINT TRIGGER orders_deferred AFTER UPDATE ON app.orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audit.record();
CREATE TRIGGER "Trigger With Space" AFTER UPDATE ON app.order_items
  FOR EACH ROW EXECUTE FUNCTION audit.record('with', 'arguments', 'it''s');
ALTER TABLE app.order_items DISABLE TRIGGER "Trigger With Space";
CREATE TRIGGER events_audit AFTER INSERT ON app.events FOR EACH ROW EXECUTE FUNCTION audit.record();
COMMENT ON TRIGGER customers_touch ON app.customers IS 'keeps updated_at';

CREATE FUNCTION app.active_customers_insert() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  INSERT INTO app.customers (email, first_name, last_name) VALUES (NEW.email, NEW.first_name, NEW.last_name);
  RETURN NEW;
END;
$$;
CREATE TRIGGER customer_totals_insert INSTEAD OF INSERT ON app.customer_totals
  FOR EACH ROW EXECUTE FUNCTION app.active_customers_insert();

CREATE FUNCTION audit.on_ddl() RETURNS event_trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NULL;
END;
$$;
CREATE EVENT TRIGGER bma_ddl_watch ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'DROP TABLE') EXECUTE FUNCTION audit.on_ddl();
COMMENT ON EVENT TRIGGER bma_ddl_watch IS 'does nothing; exists to be listed';

-- ---------------------------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY orders_owner_all ON app.orders TO bma_test USING (true) WITH CHECK (true);
CREATE POLICY orders_eu_read ON app.orders FOR SELECT TO bma_plain, bma_managed USING (region = 'eu'::text);
CREATE POLICY orders_no_void_writes ON app.orders AS RESTRICTIVE FOR UPDATE TO PUBLIC
  USING (status <> 'void'::text) WITH CHECK (amount < 100000::numeric);
COMMENT ON POLICY orders_eu_read ON app.orders IS 'readers see the EU';
ALTER TABLE app.scratch ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- Foreign data, publications
-- ---------------------------------------------------------------------------------------------
CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'elsewhere.invalid', dbname 'remote', port '5432');
CREATE USER MAPPING FOR bma_test SERVER elsewhere OPTIONS ("user" 'remote_user', password 'not-a-secret');
CREATE USER MAPPING FOR PUBLIC SERVER elsewhere OPTIONS ("user" 'guest');
CREATE FOREIGN TABLE app.remote_customers (
  id bigint NOT NULL,
  email text OPTIONS (column_name 'e_mail'),
  created timestamp with time zone
) SERVER elsewhere OPTIONS (schema_name 'public', table_name 'customers');
COMMENT ON FOREIGN TABLE app.remote_customers IS 'lives on another server';

CREATE PUBLICATION bma_all_orders FOR TABLE app.orders WHERE (status <> 'void'::text), app.order_items (order_id, line_no, sku)
  WITH (publish = 'insert, update');
CREATE PUBLICATION bma_audit_schema FOR TABLES IN SCHEMA audit;

-- ---------------------------------------------------------------------------------------------
-- Hostile identifiers: reserved words, quotes, spaces, case, non-ASCII, the 63-byte limit
-- ---------------------------------------------------------------------------------------------
CREATE TABLE "Mixed Case"."select" (
  "from" integer NOT NULL,
  "Column With Space" text,
  "UPPER" text,
  lower text,
  "has.dot" text,
  "has""quote" text,
  "has'apostrophe" text,
  "ünï cödé 日本語" text,
  "$dollar" text,
  "1starts_with_digit" text,
  "a_very_long_identifier_that_uses_all_sixty_three_bytes_allowed_" integer,
  "back\slash" text,
  "semi;colon" text,
  "tab	char" text,
  CONSTRAINT "PK select" PRIMARY KEY ("from"),
  CONSTRAINT "check; DROP TABLE x" CHECK ("from" > 0),
  CONSTRAINT "uniq ""quoted""" UNIQUE ("UPPER", lower)
);
COMMENT ON TABLE "Mixed Case"."select" IS 'A table called select; every column name needs quoting';
COMMENT ON COLUMN "Mixed Case"."select"."has""quote" IS 'a comment with a \ backslash, a '' quote and
a newline';
CREATE INDEX "Index ""with"" quotes" ON "Mixed Case"."select" ("Column With Space", lower("UPPER"));
CREATE TABLE "sélect; --"."table'; DROP TABLE students; --" (id integer PRIMARY KEY, "value" text DEFAULT 'it''s "quoted"; -- not a comment');
CREATE TABLE "Mixed Case"."child of select" (
  id integer PRIMARY KEY,
  "select from" integer REFERENCES "Mixed Case"."select" ("from") ON DELETE SET NULL,
  kind "Mixed Case"."Weird Enum" DEFAULT 'a b'::"Mixed Case"."Weird Enum"
);
-- the same table name in two schemas
CREATE TABLE audit.customers (id bigint PRIMARY KEY, seen timestamp with time zone);

-- ---------------------------------------------------------------------------------------------
-- What a major added
-- ---------------------------------------------------------------------------------------------
\if :pg17
-- the MAINTAIN privilege (VACUUM, ANALYZE, REINDEX, REFRESH, CLUSTER, LOCK)
GRANT MAINTAIN ON TABLE app.customers TO bma_managed;
-- identity columns and exclusion constraints on partitioned tables
CREATE TABLE app.bookings (
  id bigint GENERATED ALWAYS AS IDENTITY,
  room integer NOT NULL,
  during tstzrange NOT NULL,
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (room WITH =, during WITH &&)
) PARTITION BY LIST (room);
CREATE TABLE app.bookings_1 PARTITION OF app.bookings FOR VALUES IN (1);
\endif

\if :pg18
-- virtual generated columns (the default kind since 18), named and unvalidated NOT NULL constraints,
-- constraints that are not enforced, temporal keys, uuidv7()
CREATE TABLE app.pg18_features (
  id uuid DEFAULT uuidv7() NOT NULL,
  valid_at daterange NOT NULL,
  price numeric NOT NULL,
  price_with_tax numeric GENERATED ALWAYS AS (price * 1.2) VIRTUAL,
  price_rounded numeric GENERATED ALWAYS AS (round(price)) STORED,
  label text CONSTRAINT label_is_set NOT NULL,
  customer_id bigint,
  CONSTRAINT pg18_features_pk PRIMARY KEY (id, valid_at WITHOUT OVERLAPS),
  CONSTRAINT price_sane CHECK (price < 1000000) NOT ENFORCED,
  CONSTRAINT pg18_customer_fk FOREIGN KEY (customer_id) REFERENCES app.customers (id) NOT ENFORCED
);
CREATE TABLE app.pg18_periods (
  feature_id uuid NOT NULL,
  valid_at daterange NOT NULL,
  note text,
  CONSTRAINT pg18_periods_uq UNIQUE (feature_id, valid_at WITHOUT OVERLAPS),
  CONSTRAINT pg18_periods_fk FOREIGN KEY (feature_id, PERIOD valid_at) REFERENCES app.pg18_features (id, PERIOD valid_at)
);
ALTER TABLE app.keyless ADD CONSTRAINT keyless_a_not_null NOT NULL a NOT VALID;
\endif

\if :pg19
-- the 8-byte object identifier type
CREATE TABLE app.pg19_features (id oid8 PRIMARY KEY, note text);
\endif

-- ---------------------------------------------------------------------------------------------
-- Ownership, privileges, default privileges
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.customers OWNER TO bma_test;
ALTER FUNCTION app.add(integer, integer) OWNER TO bma_test;
ALTER TYPE app.mood OWNER TO bma_test;
ALTER SCHEMA "Mixed Case" OWNER TO bma_managed;

GRANT USAGE, CREATE ON SCHEMA app TO bma_test;
GRANT USAGE ON SCHEMA ext TO PUBLIC;
GRANT USAGE ON SCHEMA app TO bma_plain, bma_managed;
GRANT USAGE, CREATE ON SCHEMA audit TO bma_managed WITH GRANT OPTION;
GRANT SELECT ON TABLE app.customers TO bma_plain;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE app.orders TO bma_managed WITH GRANT OPTION;
GRANT SELECT (id, email), UPDATE (notes) ON TABLE app.customers TO bma_managed;
GRANT INSERT ("Column With Space", "has""quote") ON TABLE "Mixed Case"."select" TO bma_plain;
GRANT USAGE, SELECT ON SEQUENCE app.order_no_seq TO bma_plain;
GRANT ALL ON SEQUENCE app.countdown TO bma_managed;
REVOKE ALL ON FUNCTION app.order_total(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.order_total(integer) TO bma_plain;
GRANT EXECUTE ON PROCEDURE app.void_order(integer, boolean) TO bma_managed;
GRANT USAGE ON TYPE app.mood TO bma_plain;
REVOKE USAGE ON TYPE app.address_t FROM PUBLIC;
GRANT USAGE ON FOREIGN SERVER elsewhere TO bma_managed;
GRANT SELECT ON TABLE app.customer_totals, app.daily_sales TO bma_plain;

ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO bma_plain;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON SEQUENCES TO bma_plain;
ALTER DEFAULT PRIVILEGES FOR ROLE bma_test IN SCHEMA audit GRANT INSERT ON TABLES TO bma_managed WITH GRANT OPTION;
ALTER DEFAULT PRIVILEGES FOR ROLE bma_test REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- A little data, awkward values included
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.customers DISABLE TRIGGER customers_audit;
INSERT INTO app.customers (email, first_name, last_name, mood, home, zip, tags, scores, attrs, props, path, balance, ratio, born, avatar, ip, notes) VALUES
  ('Ada@Example.org', 'Ada', 'Lovelace', 'happy', ROW('12 St James''s Sq', 'London', 'SW1Y', '(51.5,-0.13)'), NULL, '{math,"with space","quo\"te",NULL}', '{{1,2},{3,4}}', '{"vip": true, "n": 1.50, "nested": {"a": [1, null]}}', 'a=>1, "b c"=>NULL', 'Top.Science.Maths', 1234.50, 0.1, '1815-12-10', '\xdeadbeef00ff', '192.168.0.1/24', E'line one\nline two\ttabbed'),
  ('grace@example.org', 'Grace', 'Hopper', 'ok', NULL, '10001-1234', '{}', NULL, '{}', '', 'Top.Navy', -999.99, 'NaN', '1906-12-09', '\x', '::1', ''),
  ('ünï@example.org', 'Zoë', 'Müller-Ößtreich', 'it''s complicated', ROW(NULL, NULL, NULL, NULL), '90210', '{"ünï","日本語"}', '{}', '{"emoji": "🐘"}', NULL, NULL, 0, 'Infinity', NULL, NULL, NULL, NULL);
ALTER TABLE app.customers ENABLE TRIGGER customers_audit;
INSERT INTO app.orders (customer_id, region, external_ref, amount, placed_at, active_during, status) VALUES
  (10, 'eu', 'A-1', 10.00, '2025-03-01 10:00:00+00', '[2025-03-01 10:00:00+00,2025-03-02 10:00:00+00)', 'paid'),
  (10, 'us', NULL, 99999.99, '2025-03-05 23:59:59.999999+00', '[2025-03-05 00:00:00+00,)', 'new'),
  (11, 'eu', 'B-7', 0.01, '2024-12-31 23:00:00-05', NULL, 'void');
INSERT INTO app.order_items (order_id, line_no, region, order_no, sku, quantity, unit_price, discount)
  SELECT o.id, 1, o.region, o.order_no, 'SKU-' || o.id, 2, 4.99, 0.1 FROM app.orders o;
INSERT INTO app.categories (id, parent_id, name, position) VALUES (0, NULL, 'root', 0), (1, 0, 'books', 1), (2, 1, 'maths', 0);
INSERT INTO app.events (at, kind, payload) VALUES ('2024-06-01 00:00:00+00', 'view', '{"p": 1}'), ('2025-06-01 00:00:00+00', 'click', NULL), ('2025-06-02 00:00:00+00', 'scroll', '[]'), ('2031-01-01 00:00:00+00', 'future', '{}');
INSERT INTO app.shards (tenant, k, v) SELECT g, 'k' || g, repeat('v', g) FROM generate_series(1, 8) AS g;
INSERT INTO app.keyless (a, b, c) VALUES (1, 'dup', NULL), (1, 'dup', NULL), (2, NULL, 'x');
INSERT INTO app.unique_only (code, label) VALUES ('a', 'A'), ('b', NULL);
INSERT INTO app.scratch (k, v) VALUES ('keep', '{"keep": true}'), ('temp', 'null');
INSERT INTO "Mixed Case"."select" ("from", "Column With Space", "UPPER", lower, "has.dot", "has""quote", "has'apostrophe", "ünï cödé 日本語", "$dollar", "back\slash", "semi;colon")
  VALUES (1, 'a b', 'U', 'l', '.', '"', '''', 'ü', '$1', '\', ';'), (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "sélect; --"."table'; DROP TABLE students; --" (id) VALUES (1);
REFRESH MATERIALIZED VIEW app.daily_sales;
ANALYZE;
