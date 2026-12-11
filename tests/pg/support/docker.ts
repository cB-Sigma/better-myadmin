import { spawn } from 'node:child_process'
import { pgTarget } from './target.ts'

/**
 * The server's own client programs, run inside its container (`docker exec`), so pg_dump and psql
 * are exactly the server's version and nothing has to be installed on the host. They connect over
 * the container's Unix socket as the superuser (the image trusts local connections).
 */
export interface ExecResult {
  stdout: string
  stderr: string
  code: number
}

export function dockerExec(
  args: string[],
  stdin?: string | Buffer,
  container = pgTarget().container,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', container, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        code: code ?? -1,
      }),
    )
    // a program that exits before reading everything (psql with ON_ERROR_STOP) closes the pipe
    child.stdin.on('error', () => {})
    child.stdin.end(stdin ?? '')
  })
}

export interface PsqlOptions {
  /** stop at the first error and fail (default true) */
  onErrorStop?: boolean
  /** a role to run as (default the superuser) */
  user?: string
  /** psql variables (`-v name=value`) */
  variables?: Record<string, string>
  /** environment of the psql process */
  env?: Record<string, string>
}

/** Runs a script with the server's psql (`-X`: no psqlrc). Throws on a failed run unless told not to. */
export async function psql(
  database: string,
  script: string | Buffer,
  opts: PsqlOptions = {},
): Promise<ExecResult> {
  const stop = opts.onErrorStop ?? true
  const args = [
    ...(opts.env ? ['env', ...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`)] : []),
    'psql',
    '-X',
    '-q',
    '-U',
    opts.user ?? 'postgres',
    '-d',
    database,
    '-v',
    `ON_ERROR_STOP=${stop ? 1 : 0}`,
    ...Object.entries(opts.variables ?? {}).flatMap(([k, v]) => ['-v', `${k}=${v}`]),
  ]
  const r = await dockerExec(args, script)
  if (stop && r.code !== 0)
    throw new Error(`psql ${database} exited with ${r.code}:\n${r.stderr.slice(0, 4000)}`)
  return r
}

/** One query's result as psql prints it unaligned, tuples only (`psql -XAtq`): the O3 spot-check form. */
export async function psqlValue(database: string, sql: string): Promise<string> {
  const r = await dockerExec([
    'psql',
    '-X',
    '-A',
    '-t',
    '-q',
    '-U',
    'postgres',
    '-d',
    database,
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ])
  if (r.code !== 0) throw new Error(`psql ${database} exited with ${r.code}:\n${r.stderr}`)
  return r.stdout.replace(/\n$/, '')
}

/** The server's pg_dump, plain format. Throws when it fails. */
export async function pgDump(database: string, args: string[] = []): Promise<string> {
  const r = await dockerExec(['pg_dump', '-U', 'postgres', '-d', database, '--format=plain', ...args])
  if (r.code !== 0) throw new Error(`pg_dump ${database} exited with ${r.code}:\n${r.stderr}`)
  return r.stdout
}

/** `pg_dump --version` of the container, e.g. "pg_dump (PostgreSQL) 17.4 (Debian 17.4-1.pgdg13+1)". */
export async function pgDumpVersion(): Promise<string> {
  return (await dockerExec(['pg_dump', '--version'])).stdout.trim()
}
