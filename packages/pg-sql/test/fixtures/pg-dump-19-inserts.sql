--
-- PostgreSQL database dump
--

\restrict gOSDuhsg52gIvjPybMs9niaNHEOrVXadX6q8osdphXu0k7fdCoyo1HlmT7s3Or9

-- Dumped from database version 19.0 (Debian 19.0-2.pgdg13+1)
-- Dumped by pg_dump version 19.0 (Debian 19.0-2.pgdg13+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: shop; Type: SCHEMA; Schema: -; Owner: postgres
--

CREATE SCHEMA shop;


ALTER SCHEMA shop OWNER TO postgres;

--
-- Name: mood; Type: TYPE; Schema: shop; Owner: postgres
--

CREATE TYPE shop.mood AS ENUM (
    'sad',
    'ok; fine',
    'happy'
);


ALTER TYPE shop.mood OWNER TO postgres;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: Order Items; Type: TABLE; Schema: shop; Owner: postgres
--

CREATE TABLE shop."Order Items" (
    id integer NOT NULL,
    note text DEFAULT 'it''s; here'::text,
    "weird;col" text,
    payload jsonb,
    mood shop.mood,
    price numeric(10,2),
    CONSTRAINT "Order Items_price_check" CHECK ((price >= (0)::numeric))
);


ALTER TABLE shop."Order Items" OWNER TO postgres;

--
-- Name: COLUMN "Order Items".note; Type: COMMENT; Schema: shop; Owner: postgres
--

COMMENT ON COLUMN shop."Order Items".note IS 'a comment with ; and $$ and \. inside';


--
-- Name: total(); Type: FUNCTION; Schema: shop; Owner: postgres
--

CREATE FUNCTION shop.total() RETURNS numeric
    LANGUAGE sql
    BEGIN ATOMIC
 SELECT
         CASE
             WHEN (count(*) = 0) THEN (0)::numeric
             ELSE sum("Order Items".price)
         END AS sum
    FROM shop."Order Items";
END;


ALTER FUNCTION shop.total() OWNER TO postgres;

--
-- Name: touch(); Type: FUNCTION; Schema: shop; Owner: postgres
--

CREATE FUNCTION shop.touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
BEGIN
  NEW.note := coalesce(NEW.note, '') || '; touched $$';
  RETURN NEW;
END;
$_$;


ALTER FUNCTION shop.touch() OWNER TO postgres;

--
-- Name: two_steps(integer); Type: FUNCTION; Schema: shop; Owner: postgres
--

CREATE FUNCTION shop.two_steps(n integer) RETURNS integer
    LANGUAGE sql
    BEGIN ATOMIC
 INSERT INTO shop."Order Items" (note)
   VALUES ('from; function'::text);
 SELECT (n + 1);
END;


ALTER FUNCTION shop.two_steps(n integer) OWNER TO postgres;

--
-- Name: Order Items_id_seq; Type: SEQUENCE; Schema: shop; Owner: postgres
--

ALTER TABLE shop."Order Items" ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME shop."Order Items_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: expensive; Type: VIEW; Schema: shop; Owner: postgres
--

CREATE VIEW shop.expensive AS
 SELECT id,
    note
   FROM shop."Order Items"
  WHERE (price > (2)::numeric);


ALTER VIEW shop.expensive OWNER TO postgres;

--
-- Data for Name: Order Items; Type: TABLE DATA; Schema: shop; Owner: postgres
--

INSERT INTO shop."Order Items" OVERRIDING SYSTEM VALUE VALUES (1, 'line one
line two; still two', 'tab	here', '{"a": "b;c"}', 'ok; fine', 1.50);
INSERT INTO shop."Order Items" OVERRIDING SYSTEM VALUE VALUES (2, '\.', 'select 1;', '[1, 2]', 'happy', 2.00);
INSERT INTO shop."Order Items" OVERRIDING SYSTEM VALUE VALUES (3, '-- not a comment', '/* nor this */', NULL, NULL, 3.00);
INSERT INTO shop."Order Items" OVERRIDING SYSTEM VALUE VALUES (4, '$$ dollars $$', 'back\slash', '{}', 'sad', 4.00);


--
-- Name: Order Items_id_seq; Type: SEQUENCE SET; Schema: shop; Owner: postgres
--

SELECT pg_catalog.setval('shop."Order Items_id_seq"', 4, true);


--
-- Name: Order Items Order Items_pkey; Type: CONSTRAINT; Schema: shop; Owner: postgres
--

ALTER TABLE ONLY shop."Order Items"
    ADD CONSTRAINT "Order Items_pkey" PRIMARY KEY (id);


--
-- Name: idx; odd; Type: INDEX; Schema: shop; Owner: postgres
--

CREATE INDEX "idx; odd" ON shop."Order Items" USING btree (lower(note)) WHERE (note <> ';'::text);


--
-- Name: Order Items log_delete; Type: RULE; Schema: shop; Owner: postgres
--

CREATE RULE log_delete AS
    ON DELETE TO shop."Order Items" DO ( SELECT 1 AS "?column?";
 SELECT 2 AS "?column?";
);


--
-- Name: Order Items touch; Type: TRIGGER; Schema: shop; Owner: postgres
--

CREATE TRIGGER touch BEFORE UPDATE ON shop."Order Items" FOR EACH ROW EXECUTE FUNCTION shop.touch();


--
-- PostgreSQL database dump complete
--

\unrestrict gOSDuhsg52gIvjPybMs9niaNHEOrVXadX6q8osdphXu0k7fdCoyo1HlmT7s3Or9

