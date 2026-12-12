import { existsSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  FIXTURE,
  type Recorded,
  semicolonEnds,
  shellSaysComplete,
  shellVersion,
} from '../scripts/cli-oracle.ts'
import { isComplete, isSqliteTrivia, lexSqlite, splitStatements } from '../src/index.ts'
import { CORPUS } from './corpus.ts'

/**
 * A statement as both sides should have it: without the whitespace and the empty statements before
 * it (SQLite's parser reads past them), and with nothing but its last word at its end.
 */
function bare(text: string): string {
  const tokens = lexSqlite(text)
  let from = 0
  while (from < tokens.length && (tokens[from]?.kind === 'whitespace' || tokens[from]?.text === ';')) from++
  let to = tokens.length
  while (to > from) {
    const t = tokens[to - 1]
    if (t !== undefined && (isSqliteTrivia(t) || t.text === ';')) to--
    else break
  }
  return tokens
    .slice(from, to)
    .map((t) => t.text)
    .join('')
}

/**
 * Where SQLite's parser ends each statement: a statement is prepared from the rest of the script,
 * the text SQLite kept for it is how far it read, and it is run so that the next one finds what it
 * made.
 */
function parserStatements(script: string): string[] {
  const db = new DatabaseSync(':memory:')
  const out: string[] = []
  let rest = script
  try {
    while (lexSqlite(rest).some((t) => !isSqliteTrivia(t) && t.text !== ';')) {
      const stmt = db.prepare(rest)
      const read = stmt.sourceSQL
      expect(rest.startsWith(read)).toBe(true)
      expect(read.length).toBeGreaterThan(0)
      stmt.all()
      out.push(bare(read))
      rest = rest.slice(read.length)
    }
  } finally {
    db.close()
  }
  return out
}

describe('the splitter against SQLite itself', () => {
  for (const c of CORPUS) {
    it(`cuts "${c.name}" where SQLite's parser ends each statement`, () => {
      const ours = splitStatements(c.script)
      for (const s of ours) expect(c.script.slice(s.start, s.end)).toBe(s.text)
      expect(ours.map((s) => bare(s.text))).toEqual(parserStatements(c.script))
    })
  }
})

describe('completeness against the sqlite3 shell', () => {
  const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded

  it('has a recording for every script of the corpus', () => {
    expect(existsSync(FIXTURE)).toBe(true)
    expect(Object.keys(recorded.scripts).sort()).toEqual(CORPUS.map((c) => c.name).sort())
  })

  for (const c of CORPUS) {
    it(`agrees with the recorded shell on every prefix of "${c.name}"`, () => {
      const ends = semicolonEnds(c.script)
      expect(recorded.scripts[c.name]).toHaveLength(ends.length)
      expect(ends.map((end) => isComplete(c.script.slice(0, end)))).toEqual(recorded.scripts[c.name])
    })
  }

  // the shell is not everywhere (apt-get install sqlite3): without it the recording stands alone
  const shell = shellVersion()
  it.skipIf(shell === null)(
    'agrees with the sqlite3 shell on this machine',
    () => {
      for (const c of CORPUS) {
        const live = semicolonEnds(c.script).map((end) => shellSaysComplete(c.script.slice(0, end)))
        expect(live, c.name).toEqual(recorded.scripts[c.name])
      }
    },
    120_000,
  )
})
