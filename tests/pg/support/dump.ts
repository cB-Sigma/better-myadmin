import { pgDump } from './docker.ts'

/**
 * Oracle O1 (docs/architecture/18-multi-engine.md): two databases have the same schema when the
 * server's own `pg_dump --schema-only` prints the same text for both, once what differs between any
 * two runs is removed.
 *
 * Removed: the `\restrict <key>` / `\unrestrict <key>` lines (a random key per run, pg_dump of
 * 2025-08 and later), the two "Dumped from / by" version comments, and the session preamble
 * (`SET …`, `SELECT pg_catalog.set_config('search_path', …)`), which describes the dumping session
 * and not the database. `SET default_tablespace` / `SET default_table_access_method` inside the body
 * stay: they are part of how the objects that follow are created.
 */
const PREAMBLE =
  /^(SET (statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security) = .*;|SELECT pg_catalog\.set_config\('search_path', '', false\);)$/

export function normaliseDump(text: string): string {
  const out: string[] = []
  for (const line of text.split('\n')) {
    if (/^\\(restrict|unrestrict) \S+$/.test(line)) continue
    if (/^-- Dumped (from database|by pg_dump) version /.test(line)) continue
    if (PREAMBLE.test(line)) continue
    // collapse the blank runs the removals leave
    if (line === '' && out[out.length - 1] === '') continue
    out.push(line)
  }
  return out.join('\n').trim()
}

export interface DumpSchemaOptions {
  /** keep `ALTER … OWNER TO` (default: dropped with --no-owner, as O1 is defined) */
  owners?: boolean
  /** keep GRANT / REVOKE / ALTER DEFAULT PRIVILEGES (default: dropped with --no-privileges) */
  privileges?: boolean
  /** more pg_dump arguments, e.g. `['--schema=public']` */
  args?: string[]
}

/** The normalised `pg_dump --schema-only` of a database: the text O1 compares. */
export async function pgDumpSchema(database: string, opts: DumpSchemaOptions = {}): Promise<string> {
  const args = ['--schema-only']
  if (!opts.owners) args.push('--no-owner')
  if (!opts.privileges) args.push('--no-privileges')
  return normaliseDump(await pgDump(database, [...args, ...(opts.args ?? [])]))
}

/** The first line on which two texts differ, with a little context: a readable failure for O1. */
export function firstDifference(a: string, b: string): string | null {
  if (a === b) return null
  const la = a.split('\n')
  const lb = b.split('\n')
  let i = 0
  while (i < la.length && i < lb.length && la[i] === lb[i]) i++
  const ctx = (l: string[]) => l.slice(Math.max(0, i - 3), i + 4).join('\n')
  return `first difference at line ${i + 1}\n--- A\n${ctx(la)}\n--- B\n${ctx(lb)}`
}
