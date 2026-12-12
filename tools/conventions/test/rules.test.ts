import { describe, expect, it } from 'vitest'
import { evaluate } from '../src/check.ts'
import { RULES, type Source } from '../src/rules.ts'

const run = (files: Source[], allow = [] as Parameters<typeof evaluate>[1]) => evaluate(files, allow)
const rulesOf = (files: Source[]) => run(files).violations.map((v) => v.rule)

describe('conventions rules', () => {
  it('flags fetch outside lib/api.ts and accepts it inside', () => {
    expect(rulesOf([{ path: 'apps/web/src/features/x/A.tsx', text: 'fetch("/api")' }])).toEqual([
      'web/no-fetch',
    ])
    expect(rulesOf([{ path: 'apps/web/src/lib/api.ts', text: 'await fetch("/api")' }])).toEqual([])
    // `refetch()` and `prefetch()` are not fetch
    expect(rulesOf([{ path: 'apps/web/src/features/x/A.tsx', text: 'q.refetch(); onPrefetch()' }])).toEqual(
      [],
    )
  })

  it('flags feature-local api clients, key factories and inline query keys', () => {
    const text = `import { call } from '../../lib/api'
export const fooKeys = { a: () => ['a'] as const }
useQuery({ queryKey: ['srv', 1], queryFn })
useQuery({ queryKey: qk.home(1), queryFn })`
    expect(rulesOf([{ path: 'apps/web/src/features/x/api.ts', text }])).toEqual([
      'web/api-module',
      'web/query-keys',
      'web/query-keys',
    ])
  })

  it('allows dangerouslySetInnerHTML only in SafeHtml', () => {
    const text = '<div dangerouslySetInnerHTML={{ __html: x }} />'
    expect(rulesOf([{ path: 'apps/web/src/features/x/A.tsx', text }])).toEqual(['no-dangerous-html'])
    expect(rulesOf([{ path: 'packages/ui/src/components/safe-html.tsx', text }])).toEqual([])
  })

  it('flags locally defined primitives in apps, not in packages/ui', () => {
    const text =
      'export function Button() { return null }\nconst Modal = () => null\nfunction ColumnForm() {}'
    expect(run([{ path: 'apps/web/src/features/x/ui.tsx', text }]).violations.map((v) => v.symbol)).toEqual([
      'Button',
      'Modal',
    ])
    expect(
      rulesOf([{ path: 'packages/ui/src/components/button.tsx', text: 'export function Button() {}' }]),
    ).toEqual([])
  })

  it('flags raw colours but not anchors or tokens', () => {
    const file = (text: string) => [{ path: 'apps/web/src/features/x/A.tsx', text }]
    expect(rulesOf(file(`const c = '#4e79a7'`))).toEqual(['web/no-raw-colors'])
    expect(rulesOf(file(`<div className="bg-[#fff]" />`))).toEqual(['web/no-raw-colors'])
    expect(rulesOf(file(`const s = { color: 'rgb(1, 2, 3)' }`))).toEqual(['web/no-raw-colors'])
    expect(rulesOf(file(`<a href="#pma_navigation">x</a>; const c = 'var(--chart-1)'`))).toEqual([])
    expect(rulesOf([{ path: 'apps/web/src/styles/app.css', text: 'a { color: #fff }' }])).toEqual([])
  })

  it('flags raw dialogs and hand-made cards, alerts and buttons', () => {
    const file = (text: string) => [{ path: 'apps/web/src/features/x/A.tsx', text }]
    expect(rulesOf(file('<dialog open />'))).toEqual(['web/no-hand-made-ui'])
    expect(rulesOf(file('<div role="dialog" />'))).toEqual(['web/no-hand-made-ui'])
    expect(rulesOf(file('<div className="border-b border-border bg-bg-subtle px-3" />'))).toEqual([
      'web/no-hand-made-ui',
    ])
    expect(rulesOf(file('<div className="rounded border bg-error-bg" />'))).toEqual(['web/no-hand-made-ui'])
    expect(rulesOf(file('<button className="rounded bg-accent px-2" />'))).toEqual(['web/no-hand-made-ui'])
    // a badge is not a push button
    expect(rulesOf(file('<span className="rounded bg-error px-1" />'))).toEqual([])
  })

  it('limits route files to 60 lines', () => {
    const text = Array.from({ length: 61 }, (_, i) => `// ${i}`).join('\n')
    expect(rulesOf([{ path: 'apps/web/src/routes/s/x.tsx', text }])).toEqual(['web/route-size'])
  })

  it('flags SQL text, raw safeParse and untranslated errors in route handlers', () => {
    const text = `r.get('/x', async (c) => {
  const p = Schema.safeParse(1)
  await conn.query(\`SELECT 1 FROM \${t}\`, 'x.y')
  throw new ValidationError('Invalid request.')
})
throw new NotFoundError(tr.gettext('Not found'))
const label = 'Select all'`
    const app = { path: 'apps/server/src/app.ts', text: "app.use('/api/*', () => { throw new CsrfError() })" }
    expect(rulesOf([app, { path: 'apps/server/src/routes/x.ts', text }]).sort()).toEqual([
      'server/no-sql-in-routes',
      'server/strings-through-tr',
      'server/validate',
    ])
    expect(rulesOf([app, { path: 'apps/server/src/routes/y.ts', text: 'q(`USE ${db}`)' }])).toEqual([
      'server/no-sql-in-routes',
    ])
    // services may hold SQL
    expect(rulesOf([{ path: 'apps/server/src/x/service.ts', text: "q('SELECT 1')" }])).toEqual([])
  })

  it('keeps statements and engine names out of the neutral pages', () => {
    const at = (text: string, path = 'apps/web/src/features/engine/x.ts') => rulesOf([{ path, text }])
    expect(at('const q = `SELECT * FROM ${name}`')).toEqual(['web/no-engine-sql'])
    expect(at('const q = `${a};\nREFRESH MATERIALIZED VIEW ${name};`')).toEqual(['web/no-engine-sql'])
    expect(at("ask('select 1 from pg_catalog.pg_class')")).toEqual(['web/no-engine-sql'])
    expect(at("const pg = language === 'sql:postgresql'")).toEqual(['web/no-engine-sql'])
    expect(at("call('x', `SELECT count(*) FROM (${text}) AS n`)", 'apps/web/src/lib/engine/y.ts')).toEqual([
      'web/no-engine-sql',
    ])
    // labels, and words that only look like a statement's start
    expect(at("t('Select all'); t('Create table'); t('Set the value'); t('DROP statements')")).toEqual([])
    // the fallback language has one home; tests may hold statements; other pages are other rules'
    expect(at("export const L = { id: 'sql:mysql' }", 'apps/web/src/lib/engine/language.ts')).toEqual([])
    expect(at("run('SELECT 1')", 'apps/web/src/features/engine/x.test.ts')).toEqual([])
    expect(at("const q = 'SELECT 1'", 'apps/web/src/features/sql/x.ts')).toEqual([])
  })

  it('keeps database drivers inside the connection layer', () => {
    const imp = "import mysql from 'mysql2/promise'"
    expect(
      rulesOf([{ path: 'packages/engine-mysql/src/server/connection/pool-manager.ts', text: imp }]),
    ).toEqual([])
    // the application's own db/ directory (request scope, background work) is not the driver's home
    expect(rulesOf([{ path: 'apps/server/src/db/pool-manager.ts', text: imp }])).toEqual([
      'server/driver-import',
    ])
    // nor is the engine's browser-safe half
    expect(rulesOf([{ path: 'packages/engine-mysql/src/descriptor/x.ts', text: imp }])).toContain(
      'server/driver-import',
    )
    expect(rulesOf([{ path: 'apps/server/test/int/x.test.ts', text: imp }])).toEqual([])
    expect(rulesOf([{ path: 'tests/e2e/global-setup.ts', text: imp }])).toEqual([])
    expect(rulesOf([{ path: 'apps/server/src/table/read.ts', text: imp }])).toEqual(['server/driver-import'])
    expect(
      rulesOf([{ path: 'packages/export/src/dbi.ts', text: "import type { Pool } from 'mysql2'" }]),
    ).toEqual(['server/driver-import'])
    expect(
      rulesOf([{ path: 'apps/server/src/x/service.ts', text: "const m = await import('mysql2/promise')" }]),
    ).toEqual(['server/driver-import'])
    // another package whose name merely starts with the driver's
    expect(
      rulesOf([{ path: 'apps/server/src/x/service.ts', text: "import x from 'mysql2-extras'" }]),
    ).toEqual([])
  })

  it('keeps the PostgreSQL driver in its engine packages', () => {
    const imp = "import pg from 'pg'"
    expect(rulesOf([{ path: 'packages/engine-postgresql/src/server/connector.ts', text: imp }])).toEqual([])
    expect(rulesOf([{ path: 'packages/pg-ddl/src/snapshot.ts', text: imp }])).toEqual([])
    expect(rulesOf([{ path: 'packages/engine-postgresql/test/int/browse.test.ts', text: imp }])).toEqual([])
    expect(rulesOf([{ path: 'apps/server/src/browse/service.ts', text: imp }])).toEqual([
      'server/driver-import',
    ])
    expect(
      rulesOf([
        {
          path: 'packages/engine-mysql/src/server/connection/connection.ts',
          text: "import Cursor from 'pg-cursor'",
        },
      ]),
    ).toEqual(['server/driver-import'])
    expect(
      rulesOf([{ path: 'packages/export/src/x.ts', text: "import { to } from 'pg-copy-streams'" }]),
    ).toEqual(['server/driver-import'])
    // a workspace package whose name starts with pg- is not the driver
    expect(
      rulesOf([
        { path: 'packages/pg-ddl/src/x.ts', text: "import { quoteIdent } from '@bettermyadmin/pg-sql'" },
      ]),
    ).toEqual([])
  })

  it("keeps one engine's SQL packages to that engine's code", () => {
    const rulesOf = (files: Source[]) =>
      run(files)
        .violations.map((v) => v.rule)
        .filter((r) => r === 'engine/no-foreign-sql-packages')
    const mysql = "import { backquote } from '@bettermyadmin/sql-gen'"
    // the engine, a MySQL page service, and a listed single file
    for (const path of [
      'packages/engine-mysql/src/server/language.ts',
      'apps/server/src/table/read.ts',
      'apps/server/src/routes/sql.ts',
      'apps/web/src/features/sql/SqlPage.tsx',
      'packages/sql-lexer/src/x.ts',
    ])
      expect(rulesOf([{ path, text: mysql }]), path).toEqual([])
    // engine-neutral code, another engine, an unlisted file of a mixed directory
    for (const path of [
      'apps/server/src/engines/registry.ts',
      'packages/engine-api/src/ports.ts',
      'packages/engine-postgresql/src/server/catalog.ts',
      'apps/server/src/routes/browse.ts',
      'apps/web/src/features/browse/Grid.tsx',
      'packages/contracts/src/query.ts',
    ])
      expect(rulesOf([{ path, text: mysql }]), path).toEqual(['engine/no-foreign-sql-packages'])
    for (const pkg of ['sql-lexer', 'mysql-types', 'kbs', 'kbs/data'])
      expect(
        rulesOf([{ path: 'apps/server/src/auth/login.ts', text: `import x from '@bettermyadmin/${pkg}'` }]),
        pkg,
      ).toEqual(['engine/no-foreign-sql-packages'])
    // type-only imports count: the dependency is on the engine's model either way
    expect(
      rulesOf([
        {
          path: 'apps/server/src/session/store.ts',
          text: "import type { Context } from '@bettermyadmin/sql-lexer'",
        },
      ]),
    ).toEqual(['engine/no-foreign-sql-packages'])
    const pg = "import { quoteIdent } from '@bettermyadmin/pg-sql'"
    expect(rulesOf([{ path: 'packages/engine-postgresql/src/server/data.ts', text: pg }])).toEqual([])
    expect(rulesOf([{ path: 'packages/pg-ddl/src/script.ts', text: pg }])).toEqual([])
    for (const path of ['packages/engine-mysql/src/server/x.ts', 'apps/server/src/table/read.ts'])
      expect(rulesOf([{ path, text: pg }]), path).toEqual(['engine/no-foreign-sql-packages'])
    expect(
      rulesOf([
        { path: 'apps/server/src/query/pipeline.ts', text: "import { script } from '@bettermyadmin/pg-ddl'" },
      ]),
    ).toEqual(['engine/no-foreign-sql-packages'])
    // tests and another package with a similar name are not concerned
    expect(rulesOf([{ path: 'apps/server/test/unit/x.test.ts', text: mysql }])).toEqual([])
    expect(
      rulesOf([{ path: 'apps/server/src/auth/x.ts', text: "import x from '@bettermyadmin/sql-gen-extras'" }]),
    ).toEqual([])
    const r = run([{ path: 'apps/server/src/auth/x.ts', text: mysql }])
    expect(r.violations.find((v) => v.rule === 'engine/no-foreign-sql-packages')?.symbol).toBe(
      '@bettermyadmin/sql-gen',
    )
  })

  it('keeps the browser half of an engine package free of node, drivers and the server half', () => {
    const engine = (descriptor: string, extra: Source[] = []): Source[] => [
      { path: 'packages/engine-x/src/descriptor/index.ts', text: descriptor },
      {
        path: 'packages/engine-x/src/server/index.ts',
        text: "import pg from 'pg'\nimport fs from 'node:fs'",
      },
      ...extra,
    ]
    const only = (files: Source[]) => rulesOf(files).filter((r) => r === 'engine/descriptor-is-browser-safe')
    expect(only(engine("import { ref } from '@bettermyadmin/engine-api'\nexport const id = 'x'"))).toEqual([])
    expect(only(engine("import { readFileSync } from 'node:fs'"))).toHaveLength(1)
    expect(only(engine("import { join } from 'path'"))).toHaveLength(1)
    expect(only(engine("import { readFile } from 'fs/promises'"))).toHaveLength(1)
    expect(only(engine("import pg from 'pg'"))).toHaveLength(1)
    expect(only(engine("import mysql from 'mysql2/promise'"))).toHaveLength(1)
    expect(only(engine("import { caps } from '../server/capabilities.ts'"))).toHaveLength(1)
    expect(only(engine("export * from '../server/index.ts'"))).toHaveLength(1)
    expect(only(engine("const m = await import('../server/index.ts')"))).toHaveLength(1)
    // its own or another engine's server entry point, by package name
    expect(only(engine("import { x } from '@bettermyadmin/engine-x'"))).toHaveLength(1)
    expect(only(engine("import { defineEngine } from '@bettermyadmin/engine-api/server'"))).toHaveLength(1)
    // a type is erased: it loads nothing
    expect(only(engine("import type { Session } from '@bettermyadmin/engine-api/server'"))).toEqual([])
    expect(only(engine("import type { Caps } from '../server/capabilities.ts'"))).toEqual([])
    // reached through a sibling file
    expect(
      only(
        engine("export * from './form.ts'", [
          { path: 'packages/engine-x/src/descriptor/form.ts', text: "import { helper } from '../shared.ts'" },
          { path: 'packages/engine-x/src/shared.ts', text: "import os from 'node:os'" },
        ]),
      ),
    ).toHaveLength(1)
    // the server half may import the descriptor and anything else
    expect(
      only([
        { path: 'packages/engine-x/src/descriptor/index.ts', text: 'export const id = 1' },
        {
          path: 'packages/engine-x/src/server/index.ts',
          text: "export * from '../descriptor/index.ts'\nimport net from 'node:net'",
        },
      ]),
    ).toEqual([])

    // the other layout: src/index.ts is the browser half, src/server.ts the server half
    const api = (index: string, extra: Source[] = []): Source[] => [
      { path: 'packages/engine-api/src/index.ts', text: index },
      {
        path: 'packages/engine-api/src/server.ts',
        text: "export * from './index.ts'\nexport * from './ports.ts'",
      },
      { path: 'packages/engine-api/src/ports.ts', text: "import { EventEmitter } from 'node:events'" },
      ...extra,
    ]
    expect(
      only(api("export * from './ref.ts'", [{ path: 'packages/engine-api/src/ref.ts', text: '' }])),
    ).toEqual([])
    expect(only(api("export * from './ports.ts'"))).toHaveLength(1)
    expect(only(api("export * from './server.ts'"))).toHaveLength(1)
    // a package with one entry point has no browser half to check
    expect(only([{ path: 'packages/engine-y/src/index.ts', text: "import fs from 'node:fs'" }])).toEqual([])
  })

  it('asserts the CSRF middleware precedes every mounted route', () => {
    const ok = `app.use('/api/*', async (c, next) => { if (bad) throw new CsrfError(); await next() })
app.route('/api/auth', authRoutes)`
    expect(rulesOf([{ path: 'apps/server/src/app.ts', text: ok }])).toEqual([])
    const bad = `app.route('/api/auth', authRoutes)
app.use('/api/*', async (c, next) => { throw new CsrfError() })
app.post('/other', h)`
    // mounted before the middleware; mounted outside /api/*
    expect(rulesOf([{ path: 'apps/server/src/app.ts', text: bad }]).length).toBe(2)
  })

  it('flags names exported by two packages, honouring the allow-list', () => {
    const files = [
      { path: 'packages/a/src/x.ts', text: 'export function trim() {}' },
      { path: 'packages/b/src/y.ts', text: 'export const trim = () => 1' },
      { path: 'packages/b/src/z.ts', text: 'export function other() {}' },
    ]
    expect(rulesOf(files)).toEqual(['no-duplicate-exports', 'no-duplicate-exports'])
    const r = run(files, [{ rule: 'no-duplicate-exports', symbol: 'trim', reason: 'test' }])
    expect(r.violations).toEqual([])
    expect(r.allowed.length).toBe(2)
  })

  it('reports stale allow-list entries', () => {
    const r = run([], [{ rule: 'web/no-fetch', file: 'apps/web/src/gone.ts', reason: 'test' }])
    expect(r.stale.length).toBe(1)
  })

  it('keeps tests/parity on one client with one helper family', () => {
    const client = `export class PmaClient {
  login() {}
  getPage() {}
  pagePost() {}
  async #req() { return fetch('x') }
}`
    const v = run([
      { path: 'tests/parity/lib/pma.ts', text: client },
      { path: 'tests/parity/x.parity.test.ts', text: "await fetch('http://x')\nclass OtherClient {}" },
    ]).violations
    expect(v.map((x) => x.symbol ?? x.file)).toEqual([
      'pagePost',
      'tests/parity/x.parity.test.ts',
      'OtherClient',
    ])
  })

  it('flags calls of retired PmaClient helpers', () => {
    const text =
      "await pma.post('/sql', f)\nawait h.pma.pagePost('/x', {}, true)\nawait log.get(1)\nmap.get(k)"
    const v = run([{ path: 'tests/parity/x.parity.test.ts', text }]).violations
    expect(v.map((x) => x.symbol)).toEqual(['post', 'pagePost'])
  })

  it('every rule links a golden-path section', () => {
    for (const r of RULES) expect(r.doc).toMatch(/^[a-z-]+$/)
    for (const r of RULES)
      expect(r.docFile ?? 'docs/architecture/16-golden-path.md').toMatch(/^docs\/architecture\/[\w-]+\.md$/)
  })

  it('flags flavour and version decisions in the server, not values passed on', () => {
    const only = (files: Source[]) => rulesOf(files).filter((r) => r === 'engine/no-flavour-checks')
    const at = (text: string, path = 'apps/server/src/table/x.ts') => only([{ path, text }]).length
    expect(at('if (ctx.isMariaDb) a()')).toBe(1)
    expect(at('const x = info?.isMariaDb ? 1 : 2')).toBe(1)
    expect(at('const x = !isMariaDb && v >= 50708')).toBe(2)
    expect(at('const x = this.#isMySql && this.#v >= 50706')).toBe(2)
    expect(at("if (s.vendor === 'mariadb') a()")).toBe(1)
    expect(at('if (reader.server.version < 80000) a()')).toBe(1)
    expect(at('const x = info.versionInt >= 100200')).toBe(1)
    // values passed on, defaults, and numbers that are no versions
    expect(at('f({ isMariaDb: ctx.isMariaDb, versionInt: ctx.versionInt })')).toBe(0)
    expect(at('const isMariaDb = si?.isMariaDb ?? false')).toBe(0)
    expect(at('if (rows.length > 65535 || size >= 100000) a()')).toBe(0)
    expect(at("if (mysqlCapabilitiesOf(ctx).has('accounts.locking')) a()")).toBe(0)
    // the engine layer, the engine package and tests are outside the rule
    expect(at('if (ctx.isMariaDb) a()', 'apps/server/src/engines/registry.ts')).toBe(0)
    expect(at('if (ctx.isMariaDb) a()', 'packages/engine-mysql/src/server/x.ts')).toBe(0)
    expect(at('if (ctx.isMariaDb) a()', 'apps/server/test/unit/x.test.ts')).toBe(0)
  })
})
