-- The roles the PostgreSQL suites log in as (tests/pg/support/target.ts), next to the image's
-- superuser `postgres` (password postgres):
--   bma_test     no superuser, may create databases: the ordinary tier, owner of the suites' databases
--   bma_managed  no superuser, member of pg_monitor: what a managed service gives its "admin"
--   bma_plain    no attribute at all: refusals (42501) and the non-privileged views of the catalogs
CREATE ROLE bma_test LOGIN CREATEDB PASSWORD 'bma_test';
CREATE ROLE bma_managed LOGIN CREATEDB CREATEROLE PASSWORD 'bma_managed' IN ROLE pg_monitor;
CREATE ROLE bma_plain LOGIN PASSWORD 'bma_plain';
-- statement statistics (shared_preload_libraries is set on the command line); in template1 too, so
-- every database a suite creates has the view
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect template1
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
