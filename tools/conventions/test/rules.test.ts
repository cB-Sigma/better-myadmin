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

  it('keeps database drivers inside the connection layer', () => {
    const imp = "import mysql from 'mysql2/promise'"
    expect(rulesOf([{ path: 'apps/server/src/db/pool-manager.ts', text: imp }])).toEqual([])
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
  })
})
