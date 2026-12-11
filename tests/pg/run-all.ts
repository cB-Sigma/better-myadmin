#!/usr/bin/env tsx
/**
 * pnpm test:pg:all [vitest arguments] — the pg project on several majors, one after another.
 *
 *   BMA_PG_TARGETS=15,19 pnpm test:pg:all
 *
 * Each major needs its container up (docker/dev.compose.yml: postgres15 … postgres19). A major is a
 * separate vitest run with BMA_PG_VERSION set; the exit status is the worst of them.
 */
import { spawnSync } from 'node:child_process'
import { pgTargets } from './support/target.ts'

let failed = false
for (const major of pgTargets()) {
  console.log(`\n=== PostgreSQL ${major} ===`)
  const started = Date.now()
  const r = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', 'pg', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, BMA_PG_VERSION: String(major), BMA_PG_PORT: '', BMA_PG_CONTAINER: '' },
  })
  console.log(
    `=== PostgreSQL ${major}: ${r.status === 0 ? 'passed' : 'FAILED'} in ${((Date.now() - started) / 1000).toFixed(1)}s ===`,
  )
  if (r.status !== 0) failed = true
}
process.exit(failed ? 1 : 0)
