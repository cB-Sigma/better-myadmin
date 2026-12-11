/**
 * The PostgreSQL server a `pg` suite run is aimed at (docs/architecture/18-multi-engine.md, testing).
 *
 * One major per run, as `BMA_TEST_PORT` picks MySQL or MariaDB for the int project:
 *
 *   BMA_PG_VERSION    the major (15 … 19); default 17. Decides the default port and container.
 *   BMA_PG_PORT       the published port; default 5400 + major (docker/dev.compose.yml)
 *   BMA_PG_HOST       default 127.0.0.1
 *   BMA_PG_CONTAINER  the container `pg_dump` / `psql` run in (docker exec), so that the client
 *                     tools are the server's own version; default `docker-postgres<major>-1`
 *   BMA_PG_TARGETS    only read by run-all.ts: the majors to run one after another, e.g. "15,19"
 */
export const PG_MAJORS = [15, 16, 17, 18, 19] as const
export type PgMajor = (typeof PG_MAJORS)[number]

export interface PgTarget {
  major: number
  host: string
  port: number
  container: string
}

/** The roles of docker/seed/pg/10-roles.sql, by tier. */
export const PG_ROLES = {
  /** the image's superuser */
  super: { user: 'postgres', password: 'postgres' },
  /** no superuser; CREATEDB. The ordinary tier. */
  test: { user: 'bma_test', password: 'bma_test' },
  /** no superuser; CREATEDB, CREATEROLE and pg_monitor: a managed service's administrator */
  managed: { user: 'bma_managed', password: 'bma_managed' },
  /** no attribute at all */
  plain: { user: 'bma_plain', password: 'bma_plain' },
} as const
export type PgRole = keyof typeof PG_ROLES

function int(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name}=${value}: not a positive integer`)
  return n
}

export function pgTarget(env: NodeJS.ProcessEnv = process.env): PgTarget {
  const major = int('BMA_PG_VERSION', env.BMA_PG_VERSION, 17)
  return {
    major,
    host: env.BMA_PG_HOST || '127.0.0.1',
    port: int('BMA_PG_PORT', env.BMA_PG_PORT, 5400 + major),
    container: env.BMA_PG_CONTAINER || `docker-postgres${major}-1`,
  }
}

/** The majors of `BMA_PG_TARGETS` ("15,19", "all"); every supported major when unset. */
export function pgTargets(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = (env.BMA_PG_TARGETS ?? '').trim()
  if (raw === '' || raw === 'all') return [...PG_MAJORS]
  return raw.split(/[\s,]+/).map((v) => int('BMA_PG_TARGETS', v, 0))
}
