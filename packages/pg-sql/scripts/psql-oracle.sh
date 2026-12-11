#!/bin/bash
# Records what psql sends to a PostgreSQL server for every file of the regression corpus:
#
#   packages/pg-sql/scripts/psql-oracle.sh [image]        (default: postgres:19)
#   pnpm --filter @bettermyadmin/pg-sql exec tsx scripts/psql-oracle.ts /tmp/pg-sql-oracle.json
#
# The server logs every statement it receives (and the statement of every error) as JSON. Each file
# runs in its own database; most statements fail there, which does not matter: only the text psql
# sent is recorded. The second step writes test/fixtures/psql-sent.txt from the log.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image="${1:-postgres:19}"
name=bma-pg-sql-oracle
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" -e POSTGRES_PASSWORD=x \
  -v "$here/../test/fixtures/pg-regress/sql:/regress:ro" "$image" \
  -c log_destination=jsonlog -c logging_collector=on -c log_statement=all \
  -c log_min_error_statement=error -c statement_timeout=5s \
  -c log_rotation_size=0 -c log_rotation_age=0 -c log_filename=pg.log >/dev/null
until docker exec "$name" psql -U postgres -X -Atc 'select 1' >/dev/null 2>&1; do sleep 1; done
sleep 2
docker exec "$name" bash -c '
  cd /regress
  i=0
  for f in *.sql; do
    i=$((i+1))
    psql -U postgres -X -q -c "create database r$i" >/dev/null 2>&1
    timeout 90 psql -U postgres -X -q -d "r$i" -f "$f" >/dev/null 2>&1 </dev/null || true
  done'
docker exec "$name" bash -c 'cat "$PGDATA"/log/pg.json' > /tmp/pg-sql-oracle.json
docker rm -f "$name" >/dev/null
echo "/tmp/pg-sql-oracle.json: $(wc -l < /tmp/pg-sql-oracle.json) log entries"
