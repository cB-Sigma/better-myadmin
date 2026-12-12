/**
 * Records what the sqlite3 shell says of every prefix of the corpus scripts that ends behind a
 * semicolon: whether it is a complete set of statements (the shell runs what was typed only then).
 * A prefix is followed by a `.print` line; the shell reads it as its own command, and prints the
 * mark, exactly when nothing is pending.
 *
 *   pnpm --filter @bettermyadmin/sqlite-sql cli:record     writes test/fixtures/cli-complete.json
 *   pnpm --filter @bettermyadmin/sqlite-sql cli:check      compares the fixture with the shell found
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CORPUS } from '../test/corpus.ts'

export const MARK = '__bma_complete__'
export const FIXTURE = fileURLToPath(new URL('../test/fixtures/cli-complete.json', import.meta.url))

export interface Recorded {
  /** The version of the shell that was asked. */
  shell: string
  /** By script name: for each semicolon of the script, in order, whether the text up to it is complete. */
  scripts: Record<string, boolean[]>
}

/** The offsets behind every semicolon of a text, wherever it stands. */
export function semicolonEnds(script: string): number[] {
  const out: number[] = []
  for (let i = 0; i < script.length; i++) if (script[i] === ';') out.push(i + 1)
  return out
}

/** The version the sqlite3 shell on the PATH reports; null when there is none. */
export function shellVersion(): string | null {
  const r = spawnSync('sqlite3', ['--version'], { encoding: 'utf8' })
  return r.status === 0 ? (r.stdout.trim().split(' ')[0] ?? null) : null
}

export function shellSaysComplete(prefix: string): boolean {
  const r = spawnSync('sqlite3', ['-batch', ':memory:'], {
    input: `${prefix}\n.print ${MARK}\n`,
    encoding: 'utf8',
  })
  return r.stdout.split('\n').some((line) => line.trim() === MARK)
}

export function record(): Recorded {
  const shell = shellVersion()
  if (shell === null) throw new Error('no sqlite3 shell on the PATH')
  const scripts: Record<string, boolean[]> = {}
  for (const c of CORPUS)
    scripts[c.name] = semicolonEnds(c.script).map((end) => shellSaysComplete(c.script.slice(0, end)))
  return { shell, scripts }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const now = record()
  if (process.argv.includes('--check')) {
    const kept = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded
    const same = JSON.stringify(kept.scripts) === JSON.stringify(now.scripts)
    console.log(same ? `the fixture agrees with sqlite3 ${now.shell}` : 'the fixture differs from the shell')
    process.exitCode = same ? 0 : 1
  } else {
    writeFileSync(FIXTURE, `${JSON.stringify(now, null, 2)}\n`)
    console.log(`recorded ${Object.keys(now.scripts).length} scripts with sqlite3 ${now.shell}`)
  }
}
