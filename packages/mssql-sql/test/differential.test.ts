/**
 * The batch splitter against sqlcmd: for every script of sqlcmd-cases.ts, the batches the splitter
 * returns are the batches sqlcmd 18 sent to a SQL Server 2022 (fixtures/sqlcmd-sent.json, recorded
 * by scripts/sqlcmd-oracle.ts; `pnpm --filter @bettermyadmin/mssql-sql sqlcmd:check` asks sqlcmd
 * again). A batch is seen by the recorder statement in it, so it is counted once for each of
 * those and for each run of `GO n`. sqlcmd sends a batch with the white space around it; the
 * splitter gives it from its first token to its last.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { splitBatches } from '../src/index.ts'
import { RECORDER, SQLCMD_CASES } from './sqlcmd-cases.ts'

interface Sent {
  batches: string[]
  error?: string
}
const sent = JSON.parse(
  readFileSync(new URL('./fixtures/sqlcmd-sent.json', import.meta.url), 'utf8'),
) as Record<string, Sent>

/** What the server would have recorded had it been sent the splitter's batches. */
function recorded(script: string): string[] {
  const out: string[] = []
  for (const b of splitBatches(script)) {
    const seen = b.text.split(RECORDER).length - 1
    for (let i = 0; i < seen * b.repeat; i++) out.push(b.text)
  }
  return out
}

/** Where the splitter does not follow sqlcmd, and what it does instead (see src/split.ts). */
const DIFFERENT: Record<string, (script: string) => void> = {
  // sqlcmd ends the comment at the first `*/` and cuts at the GO lines after it; the server would
  // end it at the second, so the whole script is one batch
  'nested block comment': (script) => {
    expect(sent['nested block comment']?.batches.map((b) => b.trim())).toEqual([`${RECORDER} --in`])
    expect(splitBatches(script).map((b) => b.text)).toEqual([script.slice(0, script.lastIndexOf('\nGO'))])
  },
}

describe('splitBatches against sqlcmd', () => {
  it('has a record for every script', () => {
    expect(Object.keys(sent).sort()).toEqual(SQLCMD_CASES.map((c) => c.name).sort())
    expect(SQLCMD_CASES.length).toBeGreaterThan(30)
  })

  for (const c of SQLCMD_CASES) {
    const s = sent[c.name] as Sent
    const different = DIFFERENT[c.name]
    if (different !== undefined) {
      it(`${c.name}: differs on purpose`, () => different(c.script))
    } else if (s?.error === undefined) {
      it(`${c.name}: the same batches`, () => {
        expect(recorded(c.script)).toEqual(s.batches.map((b) => b.trim()))
      })
    } else {
      // sqlcmd sent the batches before the line and stopped there; the splitter gives the same
      // batches and then one that holds the line, for the server to refuse
      it(`${c.name}: sqlcmd stops at the line, the splitter leaves it in its batch`, () => {
        const line = Number(/at line (\d+)/.exec(s.error as string)?.[1])
        const ours = splitBatches(c.script)
        expect(recorded(c.script).slice(0, s.batches.length)).toEqual(s.batches.map((b) => b.trim()))
        const holder = ours.find((b) => b.line <= line && line <= b.line + b.text.split('\n').length - 1)
        expect(holder?.text.split('\n')[line - (holder?.line ?? 0)]).toMatch(/^\s*GO\b/i)
      })
    }
  }
})
