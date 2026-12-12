import ts from 'typescript'

/**
 * The convention rules of docs/architecture/16-golden-path.md. Each rule reads source text only
 * (TypeScript AST, no type checking, no build, no database), so the whole run takes ~1 s.
 */

export interface Source {
  /** repository-relative, forward slashes */
  path: string
  text: string
}

export interface Violation {
  rule: string
  file: string
  line: number
  /** What the allow-list matches on besides rule and file (component name, export name, …). */
  symbol?: string
  message: string
}

export interface Rule {
  id: string
  /** docs/architecture/16-golden-path.md anchor */
  doc: string
  /** The document `doc` is an anchor of, when it is not the golden path. */
  docFile?: string
  summary: string
  check(files: Source[]): Violation[]
}

const DOC = 'docs/architecture/16-golden-path.md'
export const docLink = (anchor: string, file = DOC) => `${file}#${anchor}`
const ENGINE_DOC = 'docs/architecture/18-multi-engine.md'

const isCode = (p: string) => /\.(ts|tsx)$/.test(p) && !/\.d\.ts$/.test(p)
const isTest = (p: string) => /\.(test|spec|e2e)\.tsx?$/.test(p) || /(^|\/)test\//.test(p)
const isGenerated = (p: string) => /(^|\/)generated\/|routeTree\.gen\.ts$/.test(p)
const WEB = 'apps/web/src/'

const astCache = new Map<string, { text: string; sf: ts.SourceFile }>()
export function parse(f: Source): ts.SourceFile {
  const hit = astCache.get(f.path)
  if (hit !== undefined && hit.text === f.text) return hit.sf
  const sf = ts.createSourceFile(
    f.path,
    f.text,
    ts.ScriptTarget.Latest,
    true,
    f.path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  astCache.set(f.path, { text: f.text, sf })
  return sf
}

function walk(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node)
  node.forEachChild((c) => walk(c, fn))
}

const lineOf = (sf: ts.SourceFile, n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1

/** Text of string-ish literals (template parts included). */
function literalText(n: ts.Node): string | null {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
  if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) return n.text
  return null
}

const calleeName = (e: ts.Expression): string | null =>
  ts.isIdentifier(e)
    ? e.text
    : ts.isPropertyAccessExpression(e) &&
        ts.isIdentifier(e.expression) &&
        ['window', 'globalThis', 'self'].includes(e.expression.text)
      ? e.name.text
      : null

// ------------------------------------------------------------------------------------------------
// apps/web
// ------------------------------------------------------------------------------------------------

const webFetch: Rule = {
  id: 'web/no-fetch',
  doc: 'data',
  summary: '`fetch(` only in apps/web/src/lib/api.ts',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(WEB) || !isCode(f.path) || f.path === `${WEB}lib/api.ts`) continue
      const sf = parse(f)
      walk(sf, (n) => {
        if (ts.isCallExpression(n) && calleeName(n.expression) === 'fetch')
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'call the API through `api.*` from lib/api.ts, not fetch()',
          })
      })
    }
    return out
  },
}

const webApiCall: Rule = {
  id: 'web/api-module',
  doc: 'data',
  summary: 'endpoints are declared once, in `api` of lib/api.ts (no feature-local api clients)',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(WEB) || !isCode(f.path) || f.path === `${WEB}lib/api.ts`) continue
      const sf = parse(f)
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
        if (!/lib\/api(\.ts)?$/.test(st.moduleSpecifier.text)) continue
        const named = st.importClause?.namedBindings
        if (named === undefined || !ts.isNamedImports(named)) continue
        for (const el of named.elements)
          if ((el.propertyName ?? el.name).text === 'call')
            out.push({
              rule: this.id,
              file: f.path,
              line: lineOf(sf, el),
              message: 'add the endpoint to `api` in lib/api.ts instead of calling `call()` here',
            })
      }
    }
    return out
  },
}

const webQueryKeys: Rule = {
  id: 'web/query-keys',
  doc: 'data',
  summary: 'query keys come from `qk` in lib/queryKeys.ts',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(WEB) || !isCode(f.path) || f.path === `${WEB}lib/queryKeys.ts`) continue
      const sf = parse(f)
      walk(sf, (n) => {
        // a key factory: `const fooKeys = { … }` / `export const qk = …`
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          /^(qk|\w*Keys|\w*QueryKeys?)$/.test(n.name.text) &&
          n.initializer !== undefined &&
          ts.isObjectLiteralExpression(n.initializer)
        ) {
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            symbol: n.name.text,
            message: `query-key factory \`${n.name.text}\` belongs in lib/queryKeys.ts (\`qk\`)`,
          })
        }
        // an inline key: `queryKey: ['srv', …]`
        if (
          ts.isPropertyAssignment(n) &&
          ts.isIdentifier(n.name) &&
          n.name.text === 'queryKey' &&
          ts.isArrayLiteralExpression(n.initializer)
        ) {
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'use a `qk.*` factory from lib/queryKeys.ts instead of an inline query key',
          })
        }
      })
    }
    return out
  },
}

const SAFE_HTML = 'packages/ui/src/components/safe-html.tsx'
const noDangerousHtml: Rule = {
  id: 'no-dangerous-html',
  doc: 'html',
  summary: '`dangerouslySetInnerHTML` / `innerHTML =` only inside packages/ui SafeHtml',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!/^(apps|packages)\//.test(f.path) || !isCode(f.path) || f.path === SAFE_HTML) continue
      if (!f.text.includes('dangerouslySetInnerHTML') && !f.text.includes('innerHTML')) continue
      const sf = parse(f)
      walk(sf, (n) => {
        const jsx = ts.isJsxAttribute(n) && n.name.getText(sf) === 'dangerouslySetInnerHTML'
        const prop =
          ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'dangerouslySetInnerHTML'
        const assign =
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.left) &&
          ['innerHTML', 'outerHTML'].includes(n.left.name.text)
        if (jsx || prop || assign)
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'render markup with <SafeHtml html={…} /> from @bettermyadmin/ui (DOMPurify allow-list)',
          })
      })
    }
    return out
  },
}

/** Generic primitives that exist once, in packages/ui. */
export const PRIMITIVES = [
  'Alert',
  'Badge',
  'Button',
  'Card',
  'Checkbox',
  'Combobox',
  'DataTable',
  'Dialog',
  'Disclosure',
  'DocLink',
  'Dropdown',
  'DropdownMenu',
  'ErrorBox',
  'FormRow',
  'Hint',
  'IconButton',
  'Input',
  'Label',
  'Loading',
  'Menu',
  'MessageBox',
  'Modal',
  'MySqlDocLink',
  'Notice',
  'PageHeader',
  'PageTitle',
  'Panel',
  'Popover',
  'Radio',
  'SafeHtml',
  'Select',
  'Spinner',
  'TabBar',
  'Table',
  'Tabs',
  'Textarea',
  'Toast',
  'Toaster',
  'Tooltip',
]
const PRIMITIVE_SET = new Set(PRIMITIVES)

const webPrimitives: Rule = {
  id: 'web/no-local-primitives',
  doc: 'ui',
  summary: `generic primitives (${PRIMITIVES.slice(0, 6).join(', ')}, …) are defined only in packages/ui`,
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith('apps/') || !f.path.endsWith('.tsx')) continue
      const sf = parse(f)
      const report = (name: string, n: ts.Node) =>
        out.push({
          rule: this.id,
          file: f.path,
          line: lineOf(sf, n),
          symbol: name,
          message: `\`${name}\` is a generic primitive: import it from @bettermyadmin/ui (add it there if missing)`,
        })
      for (const st of sf.statements) {
        if (
          (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
          st.name &&
          PRIMITIVE_SET.has(st.name.text)
        )
          report(st.name.text, st)
        if (ts.isVariableStatement(st))
          for (const d of st.declarationList.declarations)
            if (ts.isIdentifier(d.name) && PRIMITIVE_SET.has(d.name.text)) report(d.name.text, d)
      }
    }
    return out
  },
}

/** Class lists that re-create a kit component by hand (card header, message box, push button). */
const HAND_MADE: Array<[RegExp, string]> = [
  [
    /\bborder-b\b.*\bbg-bg-subtle\b|\bbg-bg-subtle\b.*\bborder-b\b/,
    'a card/section header: use <Panel title> (the section primitive)',
  ],
  [/\bbg-(error|success|notice)-bg\b/, 'a message box: use <MessageBox type>'],
  [
    /\brounded\b.*\b(border-border-strong|bg-accent|bg-error)\b|\b(border-border-strong|bg-accent|bg-error)\b.*\brounded\b/,
    'a push button: use <Button> or buttonVariants()',
  ],
]

const webHandMade: Rule = {
  id: 'web/no-hand-made-ui',
  doc: 'ui',
  summary:
    'no raw <dialog>/role=dialog and no class lists re-creating Panel, MessageBox or Button in apps/web',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(WEB) || !f.path.endsWith('.tsx')) continue
      const sf = parse(f)
      walk(sf, (n) => {
        if (
          (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
          n.tagName.getText(sf) === 'dialog'
        )
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            symbol: 'dialog',
            message: 'use Modal / Dialog from @bettermyadmin/ui instead of <dialog>',
          })
        if (!ts.isJsxAttribute(n) || n.initializer === undefined || !ts.isStringLiteral(n.initializer)) return
        const name = n.name.getText(sf)
        const v = n.initializer.text
        if (name === 'role' && (v === 'dialog' || v === 'alertdialog'))
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            symbol: 'dialog',
            message: 'use Modal / Dialog from @bettermyadmin/ui instead of role="dialog"',
          })
        if (name !== 'className') return
        const el = n.parent.parent as ts.JsxOpeningElement | ts.JsxSelfClosingElement
        const tag = el.tagName.getText(sf)
        for (const [re, what] of HAND_MADE)
          if (re.test(v) && (!what.includes('push button') || ['button', 'input', 'a'].includes(tag)))
            out.push({
              rule: this.id,
              file: f.path,
              line: lineOf(sf, n),
              symbol: v.slice(0, 60),
              message: `class list re-creates ${what}`,
            })
      })
    }
    return out
  },
}

const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const COLOR_IN_TEXT = /\[#[0-9a-fA-F]{3,8}\]|(?<![\w-])(?:rgba?|hsla?)\(/
const CSS_COLOR = /#[0-9a-fA-F]{3,8}\b|(?<![\w-])(?:rgba?|hsla?)\(/

const webColors: Rule = {
  id: 'web/no-raw-colors',
  doc: 'ui',
  summary: 'no raw hex/rgb/hsl colours in apps/web outside styles/ (use theme tokens)',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(WEB) || f.path.startsWith(`${WEB}styles/`)) continue
      if (f.path.endsWith('.css')) {
        f.text.split('\n').forEach((l, i) => {
          const code = l.replace(/\/\*.*?\*\//g, '')
          if (CSS_COLOR.test(code) && /:/.test(code))
            out.push({
              rule: this.id,
              file: f.path,
              line: i + 1,
              message: 'use a colour token (var(--…)) instead of a raw colour',
            })
        })
        continue
      }
      if (!isCode(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        const s = literalText(n)
        if (s === null) return
        if (HEX.test(s.trim()) || COLOR_IN_TEXT.test(s))
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            symbol: s.trim().slice(0, 40),
            message: 'use a colour token (Tailwind token class or var(--…)) instead of a raw colour',
          })
      })
    }
    return out
  },
}

const ROUTE_MAX = 60
const webRouteSize: Rule = {
  id: 'web/route-size',
  doc: 'adding-a-page',
  summary: `route files under apps/web/src/routes are ≤ ${ROUTE_MAX} lines`,
  check(files) {
    return files
      .filter((f) => f.path.startsWith(`${WEB}routes/`) && isCode(f.path) && !isGenerated(f.path))
      .filter((f) => f.text.replace(/\n$/, '').split('\n').length > ROUTE_MAX)
      .map((f) => ({
        rule: this.id,
        file: f.path,
        line: ROUTE_MAX + 1,
        message: `route file has more than ${ROUTE_MAX} lines: move the page into features/<area>/`,
      }))
  },
}

const webNoServer: Rule = {
  id: 'web/no-server-import',
  doc: 'adding-a-page',
  summary: 'apps/web never imports apps/server (share through packages/contracts)',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith('apps/web/') || !isCode(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        if (
          (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
          n.moduleSpecifier !== undefined &&
          ts.isStringLiteral(n.moduleSpecifier) &&
          /(^|\/)apps\/server|^@bettermyadmin\/server|\.\.\/server\/src/.test(n.moduleSpecifier.text)
        )
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'import shared types from @bettermyadmin/contracts, never from apps/server',
          })
      })
    }
    return out
  },
}

/**
 * The neutral pages write no statement and name no engine: what a page shows of an object, and a
 * statement it hands to the query page, come from the server
 * (docs/architecture/18-multi-engine.md#convention-rules).
 */
const NEUTRAL_WEB = ['apps/web/src/features/engine/', 'apps/web/src/lib/engine/']
/** A statement anywhere in a text: at its start, or after a line break, a `;` or a `(`. */
const SQL_INSIDE =
  /(?:^|[\n;(])\s*(SELECT|INSERT INTO|UPDATE|DELETE FROM|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|CALL|REFRESH|COMMENT ON|VACUUM|ANALYZE|REINDEX|COPY|WITH|SHOW|SET|USE)\s+(?:[`"@\w(*$]|$)/
const ENGINE_CATALOG = /\b(?:pg_catalog|information_schema|mysql|performance_schema)\.[a-z_]+|\bpg_[a-z_]+\(/
const ENGINE_LANGUAGE = /^sql:[a-z]+$/
/** The one place that names a language: the fallback for a server whose scope names none. */
const LANGUAGE_HOME = 'apps/web/src/lib/engine/language.ts'

const webNoEngineSql: Rule = {
  id: 'web/no-engine-sql',
  doc: 'convention-rules',
  docFile: ENGINE_DOC,
  summary:
    'the neutral pages build no SQL text and compare no query language: the server writes statements and says what it can do',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!NEUTRAL_WEB.some((d) => f.path.startsWith(d)) || !isCode(f.path) || isTest(f.path)) continue
      const sf = parse(f)
      const hit = (n: ts.Node, symbol: string, message: string) =>
        out.push({ rule: this.id, file: f.path, line: lineOf(sf, n), symbol, message })
      walk(sf, (n) => {
        // a label for a person: `t('DROP statements')`
        if (
          n.parent !== undefined &&
          ts.isCallExpression(n.parent) &&
          n.parent.arguments[0] === n &&
          calleeName(n.parent.expression) === 't'
        )
          return
        const whole = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null
        const parts = ts.isTemplateExpression(n)
          ? [n.head.text, ...n.templateSpans.map((span) => span.literal.text)]
          : whole !== null
            ? [whole]
            : []
        for (const text of parts) {
          const sql = SQL_INSIDE.exec(text)
          const catalog = ENGINE_CATALOG.exec(text)
          if (sql !== null || catalog !== null) {
            hit(
              n,
              (sql?.[1] ?? catalog?.[0] ?? '').trim(),
              'a statement is written by the server (objects/statement, objects/definition, a preview route) and facts come from objects/facts, the description or the scope',
            )
            return
          }
        }
        if (whole !== null && ENGINE_LANGUAGE.test(whole) && f.path !== LANGUAGE_HOME)
          hit(n, whole, 'ask the scope (capabilities, neutral.ports, features) instead of the query language')
      })
    }
    return out
  },
}

// ------------------------------------------------------------------------------------------------
// apps/server
// ------------------------------------------------------------------------------------------------

const ROUTES = 'apps/server/src/routes/'
const SQL_START =
  /^\s*(SELECT|SHOW|INSERT|UPDATE|DELETE|REPLACE|ALTER|CREATE|DROP|SET|USE|KILL|FLUSH|EXPLAIN|TRUNCATE|GRANT|REVOKE|RENAME|OPTIMIZE|ANALYZE|CHECK|REPAIR|CALL|LOCK|UNLOCK|START|COMMIT|ROLLBACK|WITH)\s+(?:[`@\w(*]|$)/

const serverNoSql: Rule = {
  id: 'server/no-sql-in-routes',
  doc: 'adding-an-endpoint',
  summary: 'route handlers contain no SQL text (it lives in services and packages/sql-gen builders)',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(ROUTES) || !isCode(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        const s = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null
        const head = ts.isTemplateExpression(n) ? n.head.text : null
        const text = s ?? head
        if (text !== null && SQL_START.test(text))
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            symbol: text.trim().split(/\s+/).slice(0, 2).join(' '),
            message: 'move this SQL into a service (apps/server/src/<area>/) or a packages/sql-gen builder',
          })
      })
    }
    return out
  },
}

/**
 * Database drivers and the directories whose sources may import each
 * (docs/architecture/18-multi-engine.md#convention-rules). Tests are exempt.
 */
const PG_HOMES = [
  'packages/engine-postgresql/',
  'packages/pg-ddl/',
  'packages/pg-dump/',
  'packages/pg-alter/',
]
export const DRIVERS: ReadonlyArray<{ module: string; homes: readonly string[] }> = [
  { module: 'mysql2', homes: ['packages/engine-mysql/src/server/'] },
  { module: 'pg', homes: PG_HOMES },
  { module: 'pg-cursor', homes: PG_HOMES },
  { module: 'pg-query-stream', homes: PG_HOMES },
  { module: 'pg-copy-streams', homes: PG_HOMES },
  { module: 'pg-pool', homes: PG_HOMES },
  { module: 'pg-protocol', homes: PG_HOMES },
  { module: 'pg-types', homes: PG_HOMES },
  { module: 'tedious', homes: ['packages/engine-mssql/src/server/'] },
  // Node's own SQLite: the SQLite engine's connection layer, and the two stores the application
  // keeps for itself (sessions, and metadata when it is configured to live in a file)
  {
    module: 'node:sqlite',
    homes: [
      'packages/engine-sqlite/src/server/',
      'apps/server/src/session/store.ts',
      'packages/metadata/src/sqlite-driver.ts',
    ],
  },
]

/** The module an import, re-export, `import()` or `require()` names; null for any other node. */
function importSpecifier(n: ts.Node): string | null {
  if (
    (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
    n.moduleSpecifier !== undefined &&
    ts.isStringLiteral(n.moduleSpecifier)
  )
    return n.moduleSpecifier.text
  if (
    ts.isCallExpression(n) &&
    (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(n.expression) && n.expression.text === 'require')) &&
    n.arguments[0] !== undefined &&
    ts.isStringLiteral(n.arguments[0])
  )
    return n.arguments[0].text
  return null
}

/** `import type …` / `export type … from`: erased by the compiler, so it loads nothing. */
const isTypeOnly = (n: ts.Node): boolean =>
  (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly === true) ||
  (ts.isExportDeclaration(n) && n.isTypeOnly)

const driverImport: Rule = {
  id: 'server/driver-import',
  doc: 'adding-an-endpoint',
  summary:
    "a database driver (mysql2, pg, tedious, node:sqlite) is imported only by its engine's connection layer, never by services",
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!/^(apps|packages)\/[^/]+\/src\//.test(f.path) || !isCode(f.path) || isTest(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        const spec = importSpecifier(n)
        if (spec === null) return
        const driver = DRIVERS.find((d) => spec === d.module || spec.startsWith(`${d.module}/`))
        if (driver === undefined || driver.homes.some((h) => f.path.startsWith(h))) return
        out.push({
          rule: this.id,
          file: f.path,
          line: lineOf(sf, n),
          symbol: driver.module,
          message: `only ${driver.homes.join(', ')} import${driver.homes.length === 1 ? 's' : ''} ${driver.module}: ask the connection layer for a connection instead`,
        })
      })
    }
    return out
  },
}

// ------------------------------------------------------------------------------------------------
// engines (docs/architecture/18-multi-engine.md)
// ------------------------------------------------------------------------------------------------

/**
 * Packages that know one engine's SQL, and the code that may import each: the engine's own
 * packages, and the page services and pages that are that engine's (a directory ends in `/`,
 * anything else is one file).
 *
 * The MySQL list is what imported these packages when the rule was written. It is not a list of
 * exceptions to work down by itself: those files ARE the MySQL engine's code, which phase 1 of
 * docs/architecture/18-multi-engine.md moves behind the engine ports directory by directory, and
 * an entry is deleted when its directory no longer needs the package. New code that is meant to
 * work for every engine must not be added to it: it asks the engine (`sqlLanguage`, `catalog`,
 * `types`, …) instead.
 */
export const SQL_PACKAGE_OWNERS: ReadonlyArray<{
  engine: string
  packages: readonly string[]
  owners: readonly string[]
}> = [
  {
    engine: 'MySQL',
    packages: [
      '@bettermyadmin/sql-gen',
      '@bettermyadmin/sql-lexer',
      '@bettermyadmin/mysql-types',
      '@bettermyadmin/kbs',
    ],
    owners: [
      // the packages themselves and the engine
      'packages/sql-gen/',
      'packages/sql-lexer/',
      'packages/mysql-types/',
      'packages/kbs/',
      'packages/engine-mysql/',
      // MySQL page services (ports of phpMyAdmin's controllers)
      'apps/server/src/browse/',
      'apps/server/src/database/',
      'apps/server/src/export/',
      'apps/server/src/import/',
      'apps/server/src/insert-edit/',
      'apps/server/src/metadata/',
      'apps/server/src/navigation/',
      'apps/server/src/pmadb/',
      'apps/server/src/privileges/',
      'apps/server/src/query/',
      'apps/server/src/server-admin/',
      'apps/server/src/table/',
      // single files in directories that are otherwise engine-neutral
      'apps/server/src/agent/service.ts',
      'apps/server/src/preferences/form-display.ts',
      'apps/server/src/preferences/validator.ts',
      'apps/server/src/routes/insert-edit.ts',
      'apps/server/src/routes/sql.ts',
      'apps/server/src/routes/table-structure.ts',
      'apps/server/src/shell/home.ts',
      'apps/server/src/shell/password.ts',
      'apps/server/src/shell/privileges.ts',
      'apps/server/src/shell/scope.ts',
      'apps/server/src/util/expand-user-string.ts',
      'apps/server/src/util/mb.ts',
      // MySQL's SQL dump, SQL import and pmadb storage
      'packages/export/',
      'packages/metadata/',
      'packages/import/src/import.ts',
      'packages/import/src/plugins/csv.ts',
      'packages/import/src/plugins/sql.ts',
      'packages/import/src/plugins/xml.ts',
      'packages/graph-export/src/infer/extract.ts',
      // MySQL pages of the web app
      'apps/web/src/features/sql/SqlPage.tsx',
      'apps/web/src/features/sql/editor/lint.worker.ts',
      'apps/web/src/features/sql/editor/lintClient.ts',
      'apps/web/src/features/table/structure/ColumnForm.tsx',
      'apps/web/src/features/transformations/OverviewPage.tsx',
      'apps/web/src/features/transformations/registry.tsx',
    ],
  },
  {
    engine: 'PostgreSQL',
    packages: [
      '@bettermyadmin/pg-sql',
      '@bettermyadmin/pg-ddl',
      '@bettermyadmin/pg-dump',
      '@bettermyadmin/pg-alter',
    ],
    owners: [
      'packages/pg-sql/',
      'packages/pg-ddl/',
      'packages/pg-dump/',
      'packages/pg-alter/',
      'packages/engine-postgresql/',
      // the PostgreSQL dialect of the SQL editor (a chunk loaded on demand)
      'apps/web/src/features/sql/editor/dialects/postgresql.ts',
    ],
  },
  {
    engine: 'SQL Server',
    packages: ['@bettermyadmin/mssql-sql'],
    owners: [
      'packages/mssql-sql/',
      'packages/engine-mssql/',
      // the T-SQL dialect of the SQL editor (a chunk loaded on demand)
      'apps/web/src/features/sql/editor/dialects/mssql.ts',
    ],
  },
  {
    engine: 'SQLite',
    packages: ['@bettermyadmin/sqlite-sql'],
    owners: [
      'packages/sqlite-sql/',
      'packages/engine-sqlite/',
      // the SQLite dialect of the SQL editor (a chunk loaded on demand)
      'apps/web/src/features/sql/editor/dialects/sqlite.ts',
    ],
  },
]

const ownedBy = (owners: readonly string[], path: string) =>
  owners.some((o) => (o.endsWith('/') ? path.startsWith(o) : path === o))

const foreignSqlPackages: Rule = {
  id: 'engine/no-foreign-sql-packages',
  doc: 'convention-rules',
  docFile: ENGINE_DOC,
  summary:
    "one engine's SQL packages (sql-gen, sql-lexer, mysql-types, kbs; pg-sql, pg-ddl, pg-dump; mssql-sql; sqlite-sql) are imported only by that engine's code",
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!/^(apps|packages)\/[^/]+\/src\//.test(f.path) || !isCode(f.path) || isTest(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        const spec = importSpecifier(n)
        if (spec === null) return
        const group = SQL_PACKAGE_OWNERS.find((g) =>
          g.packages.some((p) => spec === p || spec.startsWith(`${p}/`)),
        )
        if (group === undefined || ownedBy(group.owners, f.path)) return
        const pkg = group.packages.find((p) => spec === p || spec.startsWith(`${p}/`)) as string
        out.push({
          rule: this.id,
          file: f.path,
          line: lineOf(sf, n),
          symbol: pkg,
          message: `${pkg} is ${group.engine}'s: engine-neutral code asks the engine (its sqlLanguage, catalog or types port) instead of importing it`,
        })
      })
    }
    return out
  },
}

/** Node's built-in modules by bare name (`fs`, `fs/promises`); `node:` specifiers are matched by prefix. */
const NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
])
const isNodeBuiltin = (spec: string) =>
  spec.startsWith('node:') || NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split('/')[0] as string)

/** `a/b/c.ts` + `../d.ts` → `a/d.ts`; null for a specifier that is not relative. */
function resolveRelative(from: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null
  const parts = from.split('/').slice(0, -1)
  for (const p of spec.split('/')) {
    if (p === '.' || p === '') continue
    if (p === '..') parts.pop()
    else parts.push(p)
  }
  return parts.join('/')
}

/**
 * The half of an engine package the web app bundles, and the half only the server loads
 * (docs/architecture/18-multi-engine.md#where-the-code-lives). A package with `src/descriptor/` has
 * its browser half there and its server half in `src/server/`, reached by the bare package name; a
 * package with `src/server.ts` beside `src/index.ts` (engine-api) has them the other way round.
 */
function engineHalves(root: string, paths: ReadonlySet<string>) {
  const descriptorDir = `${root}src/descriptor/`
  const hasDescriptor = [...paths].some((p) => p.startsWith(descriptorDir))
  const isServer = (p: string) => p === `${root}src/server.ts` || p.startsWith(`${root}src/server/`)
  const roots = hasDescriptor
    ? [...paths].filter((p) => p.startsWith(descriptorDir))
    : paths.has(`${root}src/server.ts`) && paths.has(`${root}src/index.ts`)
      ? [`${root}src/index.ts`]
      : []
  return { roots, isServer, bareIsServer: hasDescriptor }
}

const descriptorBrowserSafe: Rule = {
  id: 'engine/descriptor-is-browser-safe',
  doc: 'convention-rules',
  docFile: ENGINE_DOC,
  summary:
    'the browser half of an engine package (src/descriptor, or src/index.ts beside src/server.ts) loads no node module, no driver and not the server half',
  check(files) {
    const out: Violation[] = []
    const code = files.filter(
      (f) => /^packages\/engine-[^/]+\/src\//.test(f.path) && isCode(f.path) && !isTest(f.path),
    )
    const byPath = new Map(code.map((f) => [f.path, f]))
    const packages = new Map<string, Set<string>>()
    for (const f of code) {
      const root = (f.path.match(/^packages\/engine-[^/]+\//) as RegExpMatchArray)[0]
      const set = packages.get(root) ?? new Set<string>()
      set.add(f.path)
      packages.set(root, set)
    }
    // engine packages whose bare name is the server half: `@bettermyadmin/engine-mysql`
    const serverNames = new Set<string>()
    for (const [root, paths] of packages)
      if (engineHalves(root, paths).bareIsServer) serverNames.add(`@bettermyadmin/${root.split('/')[1]}`)
    const serverSpec = (spec: string) =>
      serverNames.has(spec) ||
      /^@bettermyadmin\/engine-[^/]+\/server(\/|$)/.test(spec) ||
      [...serverNames].some((n) => spec.startsWith(`${n}/server`))

    for (const [root, paths] of packages) {
      const { roots, isServer } = engineHalves(root, paths)
      const seen = new Set<string>()
      const queue = [...roots]
      while (queue.length > 0) {
        const path = queue.pop() as string
        if (seen.has(path)) continue
        seen.add(path)
        const f = byPath.get(path)
        if (f === undefined) continue
        const sf = parse(f)
        walk(sf, (n) => {
          const spec = importSpecifier(n)
          // a type-only import is erased: it cannot pull anything into the bundle
          if (spec === null || isTypeOnly(n)) return
          const flag = (what: string) =>
            out.push({
              rule: this.id,
              file: f.path,
              line: lineOf(sf, n),
              symbol: spec,
              message: `the browser half of ${root.slice(0, -1)} imports ${what} (${spec}): move this into the server half`,
            })
          if (isNodeBuiltin(spec)) return void flag('a node module')
          if (DRIVERS.some((d) => spec === d.module || spec.startsWith(`${d.module}/`)))
            return void flag('a database driver')
          if (serverSpec(spec)) return void flag("an engine's server half")
          const target = resolveRelative(f.path, spec)
          if (target === null) return
          if (isServer(target)) return void flag('the server half')
          queue.push(target)
        })
      }
    }
    return out
  },
}

const serverTr: Rule = {
  id: 'server/strings-through-tr',
  doc: 'strings',
  summary: 'user-facing strings in route handlers go through `tr` (errors and `message`/`text` fields)',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(ROUTES) || !isCode(f.path)) continue
      const sf = parse(f)
      const report = (n: ts.Node, s: string) =>
        out.push({
          rule: this.id,
          file: f.path,
          line: lineOf(sf, n),
          symbol: s.slice(0, 60),
          message: `wrap "${s.slice(0, 60)}" in tr.gettext(…) (phpMyAdmin msgid, docs/architecture/10)`,
        })
      walk(sf, (n) => {
        if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && /Error$/.test(n.expression.text)) {
          const a = n.arguments?.[0]
          if (a !== undefined) {
            const s = literalText(a) ?? (ts.isTemplateExpression(a) ? a.head.text : null)
            if (s !== null && s.trim() !== '') report(a, s)
          }
        }
        if (
          ts.isPropertyAssignment(n) &&
          ts.isIdentifier(n.name) &&
          ['message', 'text'].includes(n.name.text) &&
          (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer)) &&
          n.initializer.text.trim() !== ''
        )
          report(n.initializer, n.initializer.text)
      })
    }
    return out
  },
}

const serverValidate: Rule = {
  id: 'server/validate',
  doc: 'adding-an-endpoint',
  summary: 'route handlers validate with `parse(schema, …)` from apps/server/src/http/validate.ts',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith(ROUTES) || !isCode(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ['safeParse', 'safeParseAsync'].includes(n.expression.name.text)
        )
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'use parse(Schema, value) from http/validate.ts (one VALIDATION envelope everywhere)',
          })
      })
    }
    return out
  },
}

const serverCsrf: Rule = {
  id: 'server/csrf-global',
  doc: 'adding-an-endpoint',
  summary: 'the CSRF middleware is registered on /api/* before every route module is mounted',
  check(files) {
    const app = files.find((f) => f.path === 'apps/server/src/app.ts')
    const v = (line: number, message: string): Violation => ({
      rule: this.id,
      file: 'apps/server/src/app.ts',
      line,
      message,
    })
    if (app === undefined)
      return files.some((f) => f.path.startsWith(ROUTES)) ? [v(1, 'apps/server/src/app.ts not found')] : []
    const sf = parse(app)
    let csrfAt = -1
    const out: Violation[] = []
    walk(sf, (n) => {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return
      const obj = n.expression.expression
      if (!ts.isIdentifier(obj) || obj.text !== 'app') return
      const method = n.expression.name.text
      const first = n.arguments[0]
      const path = first !== undefined && ts.isStringLiteral(first) ? first.text : ''
      if (method === 'use' && path === '/api/*' && n.getText(sf).includes('CsrfError'))
        csrfAt = n.getStart(sf)
      if (['route', 'get', 'post', 'put', 'patch', 'delete', 'on'].includes(method)) {
        if (csrfAt === -1 || n.getStart(sf) < csrfAt)
          out.push(v(lineOf(sf, n), `app.${method}('${path}') is registered before the CSRF middleware`))
        if (!path.startsWith('/api/'))
          out.push(v(lineOf(sf, n), `app.${method}('${path}') is outside /api/* (not CSRF-protected)`))
      }
    })
    if (csrfAt === -1) out.push(v(1, "no app.use('/api/*', …CsrfError…) middleware found"))
    // route modules must not mount sub-apps elsewhere or skip the global chain
    for (const f of files) {
      if (!f.path.startsWith(ROUTES) || !isCode(f.path)) continue
      if (/\bcreateApp\(|serveStatic|\.basePath\(/.test(f.text))
        out.push({
          rule: this.id,
          file: f.path,
          line: 1,
          message: 'route modules are mounted by app.ts only (behind the CSRF middleware)',
        })
    }
    return out
  },
}

// ------------------------------------------------------------------------------------------------
// repository-wide
// ------------------------------------------------------------------------------------------------

/** packages/<name> or apps/<name> */
const packageOf = (p: string) => p.split('/').slice(0, 2).join('/')

const duplicateExports: Rule = {
  id: 'no-duplicate-exports',
  doc: 'duplicates',
  summary: 'a function/class name is exported by one package only (shared helpers live in their owner)',
  check(files) {
    const where = new Map<string, Array<{ file: string; line: number }>>()
    for (const f of files) {
      if (!/^(packages\/[^/]+|apps\/[^/]+)\/src\//.test(f.path) || !isCode(f.path)) continue
      if (isTest(f.path) || isGenerated(f.path)) continue
      if (!/^export /m.test(f.text)) continue
      const sf = parse(f)
      const add = (name: string, n: ts.Node) => {
        if (name === 'Route') return // TanStack file routes
        const list = where.get(name) ?? []
        list.push({ file: f.path, line: lineOf(sf, n) })
        where.set(name, list)
      }
      for (const st of sf.statements) {
        const exported = ts.canHaveModifiers(st)
          ? (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          : false
        if (!exported) continue
        if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) add(st.name.text, st)
        if (ts.isVariableStatement(st))
          for (const d of st.declarationList.declarations)
            if (
              ts.isIdentifier(d.name) &&
              d.initializer !== undefined &&
              (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
            )
              add(d.name.text, d)
      }
    }
    const out: Violation[] = []
    for (const [name, list] of where) {
      const pkgs = new Set(list.map((x) => packageOf(x.file)))
      if (pkgs.size < 2) continue
      for (const x of list)
        out.push({
          rule: this.id,
          file: x.file,
          line: x.line,
          symbol: name,
          message: `\`${name}\` is also exported by ${[...pkgs].filter((p) => p !== packageOf(x.file)).join(', ')}: keep one owner and import it`,
        })
    }
    return out
  },
}

const PARITY_CLIENT = 'tests/parity/lib/pma.ts'
/** The one family of request helpers of PmaClient (docs/architecture/16-golden-path.md#parity-client). */
export const PMA_CLIENT_API = ['login', 'getPage', 'getJson', 'postPage', 'postJson']

const RETIRED = new Set([
  'postPath',
  'pageGet',
  'pagePost',
  'pagePostJson',
  'pageGetJson',
  'postRoute',
  'getRoute',
  'routePage',
  'sqlBox',
  'ajax',
])

const parityClient: Rule = {
  id: 'parity/one-client',
  doc: 'parity-client',
  summary: `tests/parity talks to phpMyAdmin only through PmaClient (${PMA_CLIENT_API.join(', ')})`,
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith('tests/parity/') || !isCode(f.path)) continue
      const sf = parse(f)
      walk(sf, (n) => {
        if (f.path !== PARITY_CLIENT && ts.isCallExpression(n) && calleeName(n.expression) === 'fetch')
          out.push({
            rule: this.id,
            file: f.path,
            line: lineOf(sf, n),
            message: 'use PmaClient / pmaReachable() from tests/parity/lib/pma.ts instead of fetch()',
          })
        // calls of the retired helper families (tests/parity is not type-checked)
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const m = n.expression.name.text
          const recv = n.expression.expression.getText(sf)
          const pmaRecv = /(^|\.)(pma|p|super|low)$/.test(recv)
          if (RETIRED.has(m) || (pmaRecv && ['get', 'post', 'page', 'request'].includes(m)))
            if (pmaRecv || RETIRED.has(m))
              out.push({
                rule: this.id,
                file: f.path,
                line: lineOf(sf, n),
                symbol: m,
                message: `\`${recv}.${m}()\` is not a PmaClient helper: use ${PMA_CLIENT_API.join(', ')}`,
              })
        }
        if (ts.isClassDeclaration(n) && n.name !== undefined) {
          const isClient = n.name.text === 'PmaClient'
          if (!isClient && /Client$|^Pma/.test(n.name.text))
            out.push({
              rule: this.id,
              file: f.path,
              line: lineOf(sf, n),
              symbol: n.name.text,
              message: `second phpMyAdmin client \`${n.name.text}\`: extend PmaClient's helpers instead`,
            })
          if (isClient)
            for (const m of n.members) {
              if (!ts.isMethodDeclaration(m) || !ts.isIdentifier(m.name)) continue
              const priv = (ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.PrivateKeyword)
              if (priv) continue
              if (!PMA_CLIENT_API.includes(m.name.text))
                out.push({
                  rule: this.id,
                  file: f.path,
                  line: lineOf(sf, m),
                  symbol: m.name.text,
                  message: `PmaClient.${m.name.text} is outside the request-helper set (${PMA_CLIENT_API.join(', ')})`,
                })
            }
        }
      })
    }
    return out
  },
}

const testNaming: Rule = {
  id: 'tests/naming',
  doc: 'where-tests-go',
  summary: 'e2e specs are tests/e2e/**/*.e2e.ts, parity suites tests/parity/*.parity.test.ts',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      const bad =
        (f.path.startsWith('tests/e2e/') && /\.(spec|test)\.tsx?$/.test(f.path)
          ? 'name end-to-end specs *.e2e.ts (tools/parity links checklist items from them)'
          : null) ??
        (f.path.startsWith('tests/parity/') &&
        /\.(test|spec)\.ts$/.test(f.path) &&
        !/\.parity\.test\.ts$/.test(f.path)
          ? 'name parity suites *.parity.test.ts (the vitest `parity` project)'
          : null)
      if (bad !== null) out.push({ rule: this.id, file: f.path, line: 1, message: bad })
    }
    return out
  },
}

/**
 * Flavour and version comparisons belong to the engine
 * (docs/architecture/18-multi-engine.md#capabilities): application code asks for a capability, or
 * for a dialect fact of `@bettermyadmin/engine-mysql`. What is flagged is a decision, not a value
 * passed on: a flavour flag used as a condition, a flavour name compared, a version compared with
 * a version number.
 */
const FLAVOUR_FLAGS = new Set([
  'isMariaDb',
  'isMariaDB',
  'isPercona',
  'isMySql',
  'isMySqlOrPercona',
  'mysqlLike',
])
const FLAVOUR_NAMES = new Set(['mariadb', 'percona'])
const FLAVOUR_HOMES = ['apps/server/src/engines/']
const RELATIONAL = new Set([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
])
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])
const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken])

/** `isMariaDb`, `x.isMariaDb`, `x?.isMariaDb`, `this.#isMySql` */
function flavourFlag(n: ts.Node): string | null {
  const name = ts.isIdentifier(n)
    ? n.text
    : ts.isPropertyAccessExpression(n)
      ? n.name.text.replace(/^#/, '')
      : null
  return name !== null && FLAVOUR_FLAGS.has(name) ? name : null
}

/** True when the node's value decides a branch: a test, or an operand of `!`, `&&`, `||`, `===`. */
function decides(n: ts.Node): boolean {
  let at: ts.Node = n
  while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent
  const p = at.parent
  if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken
  if (ts.isConditionalExpression(p)) return p.condition === at
  if (ts.isIfStatement(p) || ts.isWhileStatement(p)) return p.expression === at
  if (ts.isBinaryExpression(p)) return LOGICAL.has(p.operatorToken.kind) || EQUALITY.has(p.operatorToken.kind)
  return false
}

/** A number that reads as a version: 5.0.37 (50037) … 20.x */
const versionNumber = (n: ts.Node): boolean =>
  ts.isNumericLiteral(n) && /^\d{5,6}$/.test(n.text) && Number(n.text) >= 30000 && Number(n.text) < 250000
const VERSION_OPERAND = /version|(^|[.#?])v$/i

const noFlavourChecks: Rule = {
  id: 'engine/no-flavour-checks',
  doc: 'capabilities',
  docFile: ENGINE_DOC,
  summary:
    'the server asks the engine for a capability or a dialect fact; it compares no flavour and no version itself',
  check(files) {
    const out: Violation[] = []
    for (const f of files) {
      if (!f.path.startsWith('apps/server/src/') || !isCode(f.path) || isTest(f.path)) continue
      if (FLAVOUR_HOMES.some((h) => f.path.startsWith(h))) continue
      const sf = parse(f)
      const hit = (n: ts.Node, what: string) =>
        out.push({
          rule: this.id,
          file: f.path,
          line: lineOf(sf, n),
          symbol: what,
          message: `${what}: ask mysqlCapabilitiesOf(…).has(key) or mysqlDialectFact(…, fact) of @bettermyadmin/engine-mysql`,
        })
      walk(sf, (n) => {
        const flag = flavourFlag(n)
        if (flag !== null && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
          if (decides(n)) hit(n, `flavour flag ${flag} as a condition`)
          return
        }
        if (!ts.isBinaryExpression(n)) return
        const op = n.operatorToken.kind
        if (EQUALITY.has(op)) {
          const lit = [n.left, n.right].find((e) => ts.isStringLiteral(e) && FLAVOUR_NAMES.has(e.text))
          if (lit !== undefined) hit(n, `comparison with '${(lit as ts.StringLiteral).text}'`)
          return
        }
        if (!RELATIONAL.has(op)) return
        const [num, other] = versionNumber(n.right)
          ? [n.right, n.left]
          : versionNumber(n.left)
            ? [n.left, n.right]
            : []
        if (num !== undefined && other !== undefined && VERSION_OPERAND.test(other.getText(sf)))
          hit(n, `version compared with ${num.getText(sf)}`)
      })
    }
    return out
  },
}

export const RULES: Rule[] = [
  webFetch,
  webApiCall,
  webQueryKeys,
  noDangerousHtml,
  webPrimitives,
  webColors,
  webHandMade,
  webRouteSize,
  webNoServer,
  webNoEngineSql,
  serverNoSql,
  driverImport,
  foreignSqlPackages,
  descriptorBrowserSafe,
  noFlavourChecks,
  serverTr,
  serverValidate,
  serverCsrf,
  duplicateExports,
  parityClient,
  testNaming,
]
