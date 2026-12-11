# PostgreSQL 17 with pg_cron (PostgreSQL Licence) from the PGDG repository the official image
# already carries: the server of the Jobs page tests (docker/dev.compose.yml, profile pgcron)
ARG POSTGRES_IMAGE=postgres
FROM ${POSTGRES_IMAGE}:17
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17-cron \
 && rm -rf /var/lib/apt/lists/*
