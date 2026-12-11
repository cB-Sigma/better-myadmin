import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { connect, rawQuery } from './client.ts'
import { dockerExec } from './docker.ts'
import { pgTarget } from './target.ts'

/**
 * PostgreSQL's own `regression` database (oracle O5 of docs/architecture/18-multi-engine.md): what
 * the server's regression suite leaves behind, some 800 relations of every kind the server has.
 *
 * The official image has the `pg_regress` driver (it is part of the PGXS files) but neither the
 * suite's SQL nor `regress.so`, the C functions some tests load. So:
 *
 *   1. the source archive of the server's exact version is fetched from ftp.postgresql.org, checked
 *      against the published SHA-256 and kept in `.data/pg-src/` (about 20 MB a version);
 *   2. `src/test/regress/{sql,expected,data,parallel_schedule,resultmap}` go into the container;
 *   3. the container's `pg_regress` runs the parallel schedule against the running server.
 *
 * Tests that need `regress.so` or a temporary installation fail (about a quarter of them); that is
 * expected and does not matter here, the run is only wanted for the objects it creates. The suite
 * creates and drops roles and tablespaces of its own (`regress_*`) while it runs.
 *
 * The finished database carries a comment with the version it was built from, so a second call
 * returns at once.
 */
export const REGRESSION_DATABASE = 'regression'

const run = promisify(execFile)
const cacheDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.data/pg-src')
const MIRROR = process.env.BMA_PG_SOURCE_MIRROR || 'https://ftp.postgresql.org/pub/source'

export interface RegressionRun {
  /** the server version the suite was taken from, e.g. "17.12" */
  version: string
  /** false when the database was already there */
  built: boolean
  /** pg_regress's last summary line, e.g. "# 52 of 229 tests failed." (empty when not built) */
  summary: string
  seconds: number
}

/** The source archive of one version, downloaded once and verified. */
async function sourceArchive(version: string): Promise<string> {
  const name = `postgresql-${version}.tar.bz2`
  const file = resolve(cacheDir, name)
  if (existsSync(file)) return file
  mkdirSync(cacheDir, { recursive: true })
  const url = `${MIRROR}/v${version}/${name}`
  const partial = `${file}.${process.pid}.part`
  try {
    await run('curl', ['-fsSL', '--retry', '3', '-o', partial, url])
    const { stdout } = await run('curl', ['-fsSL', '--retry', '3', `${url}.sha256`])
    const expected = stdout.trim().split(/\s+/)[0]
    const actual = createHash('sha256').update(readFileSync(partial)).digest('hex')
    if (expected !== actual) throw new Error(`${url}: SHA-256 is ${actual}, published ${expected}`)
    renameSync(partial, file)
  } finally {
    rmSync(partial, { force: true })
  }
  return file
}

/** The regress directory of the archive, repacked as a plain tar stream into the container. */
async function copyRegressDir(archive: string, version: string, container: string, dir: string) {
  const root = `postgresql-${version}/src/test/regress`
  const members = ['sql', 'expected', 'data', 'parallel_schedule', 'resultmap'].map((m) => `${root}/${m}`)
  const script =
    'set -e; archive=$1 container=$2 dir=$3; shift 3; t=$(mktemp -d); trap \'rm -rf "$t"\' EXIT; ' +
    'tar -xjf "$archive" -C "$t" --strip-components=4 "$@"; ' +
    'tar -C "$t" -cf - . | docker exec -i "$container" sh -c \'rm -rf "$0" && mkdir -p "$0" && tar -C "$0" -xf -\' "$dir"'
  await run('sh', ['-c', script, 'sh', archive, container, dir, ...members])
}

/** Builds the `regression` database of the target server unless it is already there. */
export async function ensureRegressionDatabase(): Promise<RegressionRun> {
  const started = Date.now()
  const { container, major } = pgTarget()
  const seconds = () => (Date.now() - started) / 1000
  const admin = await connect({ database: 'postgres', role: 'super' })
  try {
    const version = String((await rawQuery(admin, 'SHOW server_version')).rows[0]?.[0]).split(' ')[0] ?? ''
    const marker = `bma regression ${version}`
    // one builder at a time for a server; pg_regress drops and recreates the database
    await admin.query("SELECT pg_advisory_lock(hashtext('bma regression database'))")
    const found = await rawQuery(
      admin,
      'SELECT shobj_description(oid, $1) FROM pg_database WHERE datname = $2',
      ['pg_database', REGRESSION_DATABASE],
    )
    if (found.rows[0]?.[0] === marker) return { version, built: false, summary: '', seconds: seconds() }

    const archive = await sourceArchive(version)
    const dir = '/tmp/bma-regress'
    await copyRegressDir(archive, version, container, dir)
    const base = `/usr/lib/postgresql/${major}`
    const r = await dockerExec([
      'sh',
      '-c',
      `cd ${dir} && ${base}/lib/pgxs/src/test/regress/pg_regress --inputdir=${dir} --outputdir=${dir}/out` +
        ` --bindir=${base}/bin --dlpath=${base}/lib --host=127.0.0.1 --port=5432 --user=postgres` +
        ` --dbname=${REGRESSION_DATABASE} --schedule=${dir}/parallel_schedule --max-connections=4 2>&1 | tail -n 40`,
    ])
    const summary = r.stdout.split('\n').find((l) => /tests (failed|passed)/.test(l)) ?? ''
    await dockerExec(['rm', '-rf', dir])
    if (summary === '') throw new Error(`pg_regress did not finish:\n${r.stdout}\n${r.stderr}`)
    await admin.query(`COMMENT ON DATABASE ${REGRESSION_DATABASE} IS '${marker}'`)
    return { version, built: true, summary, seconds: seconds() }
  } finally {
    await admin.end()
  }
}
