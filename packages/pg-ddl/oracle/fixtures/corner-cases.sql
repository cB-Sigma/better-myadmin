-- What the shared fixtures leave out: objects that need each other, and the kinds only a superuser
-- makes. Loaded as the superuser into an empty database; it has to work on PostgreSQL 15 to 19.

CREATE SCHEMA corner;
COMMENT ON SCHEMA corner IS 'dependency loops and rare kinds';

-- a default that calls a function taking the table's own row type
CREATE TABLE corner.loop_default (id integer NOT NULL, label text);
CREATE FUNCTION corner.label_of(corner.loop_default) RETURNS text
    LANGUAGE sql IMMUTABLE AS $$ SELECT 'label'::text $$;
ALTER TABLE corner.loop_default ALTER COLUMN label SET DEFAULT corner.label_of(NULL::corner.loop_default);

-- a CHECK that does the same
CREATE TABLE corner.loop_check (id integer, amount numeric DEFAULT 1);
CREATE FUNCTION corner.amount_ok(corner.loop_check) RETURNS boolean
    LANGUAGE sql IMMUTABLE AS $$ SELECT true $$;
ALTER TABLE corner.loop_check ADD CONSTRAINT loop_check_ok CHECK (corner.amount_ok(loop_check.*));

-- a view that calls a function taking the view's row type
CREATE VIEW corner.loop_view AS SELECT 1 AS a, 'x'::text AS b;
CREATE FUNCTION corner.view_ok(corner.loop_view) RETURNS boolean
    LANGUAGE sql STABLE AS $$ SELECT true $$;
CREATE OR REPLACE VIEW corner.loop_view AS
    SELECT 1 AS a, 'x'::text AS b WHERE corner.view_ok(NULL::corner.loop_view);
COMMENT ON VIEW corner.loop_view IS 'needs corner.view_ok, which needs it';

-- a base type, its operator and operator class, a table access method
CREATE TYPE corner.int4b;
CREATE FUNCTION corner.int4b_in(cstring) RETURNS corner.int4b
    LANGUAGE internal IMMUTABLE STRICT AS 'int4in';
CREATE FUNCTION corner.int4b_out(corner.int4b) RETURNS cstring
    LANGUAGE internal IMMUTABLE STRICT AS 'int4out';
CREATE TYPE corner.int4b (INPUT = corner.int4b_in, OUTPUT = corner.int4b_out, LIKE = integer);
COMMENT ON TYPE corner.int4b IS 'an integer under another name';
CREATE FUNCTION corner.int4b_eq(corner.int4b, corner.int4b) RETURNS boolean
    LANGUAGE internal IMMUTABLE STRICT AS 'int4eq';
CREATE FUNCTION corner.int4b_hash(corner.int4b) RETURNS integer
    LANGUAGE internal IMMUTABLE STRICT AS 'hashint4';
CREATE OPERATOR corner.= (
    FUNCTION = corner.int4b_eq, LEFTARG = corner.int4b, RIGHTARG = corner.int4b,
    COMMUTATOR = OPERATOR(corner.=), HASHES
);
CREATE OPERATOR FAMILY corner.int4b_family USING hash;
CREATE OPERATOR CLASS corner.int4b_ops DEFAULT FOR TYPE corner.int4b USING hash FAMILY corner.int4b_family AS
    OPERATOR 1 corner.= (corner.int4b, corner.int4b),
    FUNCTION 1 corner.int4b_hash(corner.int4b);
COMMENT ON OPERATOR CLASS corner.int4b_ops USING hash IS 'hashing for int4b';
CREATE ACCESS METHOD corner_heap TYPE TABLE HANDLER heap_tableam_handler;
COMMENT ON ACCESS METHOD corner_heap IS 'heap under another name';
CREATE TABLE corner.typed (v corner.int4b) USING corner_heap;
CREATE INDEX typed_v ON corner.typed USING hash (v);

-- a procedural language, a conversion, a text search parser and template
CREATE FUNCTION corner.call_handler() RETURNS language_handler
    LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
CREATE FUNCTION corner.validator(oid) RETURNS void
    LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_validator';
CREATE TRUSTED LANGUAGE corner_lang HANDLER corner.call_handler VALIDATOR corner.validator;
GRANT USAGE ON LANGUAGE corner_lang TO bma_plain;
CREATE FUNCTION corner.in_corner_lang() RETURNS integer
    LANGUAGE corner_lang AS $$ BEGIN RETURN 1; END $$;
CREATE CONVERSION corner.latin1_to_utf8 FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;
COMMENT ON CONVERSION corner.latin1_to_utf8 IS 'the built-in one again';
CREATE TEXT SEARCH PARSER corner.parser (
    START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end,
    LEXTYPES = prsd_lextype, HEADLINE = prsd_headline
);
CREATE TEXT SEARCH TEMPLATE corner.template (INIT = dsimple_init, LEXIZE = dsimple_lexize);
CREATE TEXT SEARCH DICTIONARY corner.dictionary (TEMPLATE = corner.template, stopwords = 'english');
CREATE TEXT SEARCH CONFIGURATION corner.config (PARSER = corner.parser);
ALTER TEXT SEARCH CONFIGURATION corner.config ADD MAPPING FOR word, asciiword WITH corner.dictionary;

-- a typed table, a domain with a constraint that is not validated
CREATE TYPE corner.point3 AS (x integer, y integer, z integer);
CREATE TABLE corner.points OF corner.point3 (x WITH OPTIONS DEFAULT 0 NOT NULL, PRIMARY KEY (x));
CREATE DOMAIN corner.small AS integer DEFAULT 1 NOT NULL;
ALTER DOMAIN corner.small ADD CONSTRAINT small_max CHECK (VALUE < 100) NOT VALID;
COMMENT ON CONSTRAINT small_max ON DOMAIN corner.small IS 'not checked against what is stored';

-- inheritance: a child that differs from its parent, and one that became a child afterwards
CREATE TABLE corner.base (
    id integer PRIMARY KEY,
    note text DEFAULT 'n',
    flag boolean DEFAULT false NOT NULL,
    CONSTRAINT base_id_positive CHECK (id > 0)
);
CREATE TABLE corner.child (extra integer) INHERITS (corner.base);
ALTER TABLE corner.child ALTER COLUMN note SET DEFAULT 'child';
ALTER TABLE corner.child ALTER COLUMN note SET NOT NULL;
ALTER TABLE corner.child ALTER COLUMN flag DROP DEFAULT;
CREATE TABLE corner.late_child (
    note text DEFAULT 'n',
    extra integer,
    flag boolean DEFAULT false NOT NULL,
    id integer NOT NULL,
    CONSTRAINT base_id_positive CHECK (id > 0)
);
ALTER TABLE corner.late_child INHERIT corner.base;
CREATE TABLE corner.other_parent (stamp timestamp with time zone DEFAULT now());
CREATE TABLE corner.two_parents (own text) INHERITS (corner.base, corner.other_parent);

-- a view with a default of its own; clustering and the replica identity on an index
CREATE VIEW corner.base_view AS SELECT id, note FROM corner.base;
ALTER VIEW corner.base_view ALTER COLUMN note SET DEFAULT 'from the view';
CREATE UNIQUE INDEX base_id_flag ON corner.base (id, flag);
ALTER TABLE corner.base CLUSTER ON base_id_flag;
ALTER TABLE corner.base REPLICA IDENTITY USING INDEX base_id_flag;
CREATE TABLE corner.full_identity (a integer, b text);
ALTER TABLE corner.full_identity REPLICA IDENTITY FULL;

-- a partition whose copy of the parent's trigger is switched off, and one always on
CREATE TABLE corner.parted (id integer NOT NULL, v text) PARTITION BY LIST (id);
CREATE TABLE corner.parted_1 PARTITION OF corner.parted FOR VALUES IN (1);
CREATE TABLE corner.parted_2 PARTITION OF corner.parted FOR VALUES IN (2);
CREATE TABLE corner.parted_rest PARTITION OF corner.parted DEFAULT PARTITION BY LIST (id);
CREATE TABLE corner.parted_rest_3 PARTITION OF corner.parted_rest FOR VALUES IN (3);
CREATE INDEX parted_v ON corner.parted (v);
ALTER TABLE corner.parted ADD CONSTRAINT parted_id_v UNIQUE (id, v);
CREATE FUNCTION corner.noop() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER parted_trigger AFTER INSERT ON corner.parted FOR EACH ROW EXECUTE FUNCTION corner.noop();
ALTER TABLE corner.parted_1 DISABLE TRIGGER parted_trigger;
ALTER TABLE corner.parted_rest_3 ENABLE ALWAYS TRIGGER parted_trigger;
CREATE TABLE corner.refers (id integer, v text, FOREIGN KEY (id, v) REFERENCES corner.parted (id, v));

-- sequences that count down, wrap, or are shared by two tables
CREATE SEQUENCE corner.down AS smallint INCREMENT BY -2 START WITH -10 CACHE 5 CYCLE;
CREATE SEQUENCE corner.shared MINVALUE 100 MAXVALUE 999 START WITH 500;
CREATE TABLE corner.uses_shared_1 (id bigint DEFAULT nextval('corner.shared') NOT NULL);
CREATE TABLE corner.uses_shared_2 (id bigint DEFAULT nextval('corner.shared') NOT NULL);
CREATE UNLOGGED TABLE corner.unlogged_identity (id integer GENERATED BY DEFAULT AS IDENTITY (START WITH 7 INCREMENT BY 3));

-- a materialized view over a materialized view, the second one not populated
CREATE MATERIALIZED VIEW corner.first_mv AS SELECT id, note FROM corner.base;
CREATE UNIQUE INDEX first_mv_id ON corner.first_mv (id);
CREATE MATERIALIZED VIEW corner.second_mv AS SELECT count(*) AS n FROM corner.first_mv WITH NO DATA;

-- privileges on what the server came with, and a function nobody but its owner may call
GRANT SELECT (rolname) ON pg_catalog.pg_authid TO bma_plain;
REVOKE EXECUTE ON FUNCTION corner.noop() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION corner.noop() TO bma_test WITH GRANT OPTION;
ALTER TABLE corner.base OWNER TO bma_test;
GRANT SELECT, UPDATE (note) ON corner.base TO bma_plain;
