/**
 * Second step of scripts/psql-oracle.sh: reduces the server's JSON log to the set of statements
 * psql sent, one 10-character key per line (test/oracle.ts), in test/fixtures/psql-sent.txt.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statementKey } from '../test/oracle.ts'

const log = process.argv[2]
if (log === undefined) throw new Error('usage: psql-oracle.ts <server log (jsonlog)>')
const keys = new Set<string>()
let version = ''
for (const line of readFileSync(log, 'utf8').split('\n')) {
  if (line === '') continue
  let entry: { error_severity?: string; message?: string; statement?: string }
  try {
    entry = JSON.parse(line)
  } catch {
    continue
  }
  const starting = /^starting (PostgreSQL [\d.]+)/.exec(entry.message ?? '')
  if (starting) version = starting[1]!
  // simple protocol: "statement: …"; extended protocol (\bind): "execute <name>: …"
  const sent = /^(?:statement|execute [^:]*): ([\s\S]*)$/.exec(entry.message ?? '')
  if (entry.error_severity === 'LOG' && sent) keys.add(statementKey(sent[1]!))
  // a statement the server could not parse is only logged with its error
  if (entry.statement) keys.add(statementKey(entry.statement))
}
const out = resolve(dirname(fileURLToPath(import.meta.url)), '../test/fixtures/psql-sent.txt')
writeFileSync(
  out,
  `# Statements psql sent to ${version || 'PostgreSQL'} for test/fixtures/pg-regress/sql (scripts/psql-oracle.sh).\n` +
    '# One key per statement: the first 10 hex digits of the SHA-1 of its tokens (test/oracle.ts).\n' +
    [...keys].sort().join('\n') +
    '\n',
)
console.log(`${keys.size} statements`)
