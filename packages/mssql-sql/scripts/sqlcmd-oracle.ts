/**
 * Records what sqlcmd sends to the server for each script of test/sqlcmd-cases.ts, into
 * test/fixtures/sqlcmd-sent.json. Needs a running SQL Server container with sqlcmd in it:
 *
 *   BMA_MSSQL_CONTAINER=bma-mssql-mssql2022-1 pnpm --filter @bettermyadmin/mssql-sql sqlcmd:record
 *
 * With `--check` nothing is written: the run fails if sqlcmd no longer does what the file says.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { SQLCMD_CASES } from '../test/sqlcmd-cases.ts'

const container = process.env.BMA_MSSQL_CONTAINER ?? 'bma-mssql-mssql2022-1'
const password = process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!'
const database = 'bma_sqlcmd_oracle'
const fixture = new URL('../test/fixtures/sqlcmd-sent.json', import.meta.url)

/** What the command printed, on either stream: sqlcmd says on stderr why it refuses a script. */
function docker(args: string[], input?: string): string {
  const r = spawnSync('docker', ['exec', '-i', container, ...args], { input, encoding: 'utf8' })
  if (r.error) throw r.error
  return `${r.stdout}${r.stderr}`
}

const sqlcmd = docker([
  'sh',
  '-c',
  'ls /opt/mssql-tools18/bin/sqlcmd /opt/mssql-tools/bin/sqlcmd 2>/dev/null | head -1',
]).trim()
if (sqlcmd === '') throw new Error(`no sqlcmd in the container ${container}`)
// -C (trust the server's certificate) is of the newer sqlcmd only
const trust = sqlcmd.includes('tools18') ? ['-C'] : []
const run = (args: string[], input?: string) =>
  docker([sqlcmd, ...trust, '-S', 'localhost', '-U', 'sa', '-P', password, ...args], input)

run(['-b', '-Q', `IF DB_ID('${database}') IS NULL CREATE DATABASE ${database}`])

export interface Sent {
  /** The batches the server received, in order, a repeated one once for each run. */
  batches: string[]
  /** sqlcmd refused the script at some line: what it said. */
  error?: string
}

const sent: Record<string, Sent> = {}
for (const c of SQLCMD_CASES) {
  run([
    '-d',
    database,
    '-Q',
    "IF OBJECT_ID('dbo.batches') IS NOT NULL DROP TABLE dbo.batches; CREATE TABLE dbo.batches (n int IDENTITY PRIMARY KEY, t nvarchar(max))",
  ])
  docker(['sh', '-c', 'cat > /tmp/bma-case.sql'], c.script)
  // -x: no variable substitution, the script is taken as it is
  const out = run(['-d', database, '-x', '-i', '/tmp/bma-case.sql'])
  const hex = run([
    '-d',
    database,
    '-y',
    '0',
    '-Q',
    'SET NOCOUNT ON; SELECT CONVERT(varchar(max), CONVERT(varbinary(max), t), 2) FROM dbo.batches ORDER BY n',
  ])
  const batches = hex
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[0-9A-F]+$/.test(l))
    .map((l) => Buffer.from(l, 'hex').toString('utf16le'))
  const error = out.split(/\r?\n/).find((l) => /syntax error/i.test(l) && /sqlcmd/i.test(l))
  sent[c.name] = error === undefined ? { batches } : { batches, error: error.replace(/\s+/g, ' ').trim() }
}
run(['-b', '-Q', `DROP DATABASE ${database}`])

const text = `${JSON.stringify(sent, null, 2)}\n`
if (process.argv.includes('--check')) {
  if (readFileSync(fixture, 'utf8') !== text) {
    console.error('sqlcmd sent something else than test/fixtures/sqlcmd-sent.json says')
    process.exit(1)
  }
  console.log(`sqlcmd agrees with the record: ${SQLCMD_CASES.length} scripts`)
} else {
  writeFileSync(fixture, text)
  console.log(`recorded ${SQLCMD_CASES.length} scripts`)
}
