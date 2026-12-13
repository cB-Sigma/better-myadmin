import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest'
import { defaultConfig } from '../src/defaults.ts'
import { ConfigError } from '../src/errors.ts'
import { defineConfig, loadConfig } from '../src/loader.ts'
import { resolveConfig, resolveLayers, validateConfig } from '../src/resolve.ts'
import type { ConfigInput } from '../src/schema.ts'

const INDEX_URL = pathToFileURL(resolve(import.meta.dirname, '../src/index.ts')).href

let dir: string
beforeEach(async () => {
  // inside the package: vite-node (vitest) cannot import modules from outside the project root
  dir = await mkdtemp(join(import.meta.dirname, '.tmp-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const errorOf = (fn: () => unknown): ConfigError => {
  try {
    fn()
  } catch (e) {
    if (e instanceof ConfigError) return e
    throw e
  }
  throw new Error('expected a ConfigError')
}

describe('loadConfig: files', () => {
  it('without file and env returns the defaults [p08-f2ccb9]', async () => {
    const r = await loadConfig({ cwd: dir, env: {} })
    expect(r.file).toBeUndefined()
    expect(r.config).toStrictEqual(defaultConfig())
    expect(r.warnings).toStrictEqual([])
  })

  it('reads bettermyadmin.config.ts via dynamic import (default export, defineConfig)', async () => {
    await writeFile(
      join(dir, 'bettermyadmin.config.ts'),
      `import { defineConfig } from '${INDEX_URL}'
       export default defineConfig({
         blowfish_secret: 'dev-only-secret-change-me-32-bytes!!',
         Servers: [
           { host: 'mysql84', port: 3306, auth_type: 'cookie', verbose: 'MySQL 8.4 (dev)',
             controluser: 'pma', controlpass: 'pmapass', pmadb: 'phpmyadmin' },
           { host: 'mariadb11', port: 3306, auth_type: 'cookie', verbose: 'MariaDB 11 (dev)' },
         ],
         UploadDir: './.data/upload', SaveDir: './.data/save',
         DBG: { sql: true },
       })`,
    )
    const { config, file } = await loadConfig({ cwd: dir, env: {} })
    expect(file).toBe(join(dir, 'bettermyadmin.config.ts'))
    expect(config.Servers[1]).toMatchObject({
      host: 'mysql84',
      port: '3306',
      controluser: 'pma',
      pmadb: 'phpmyadmin',
    })
    expect(config.Servers[2]).toMatchObject({ host: 'mariadb11', controluser: '', pmadb: '', user: 'root' })
    expect(config.DBG).toStrictEqual({ sql: true, sqllog: false, demo: false, simple2fa: false })
    expect(config.UploadDir).toBe('./.data/upload')
  })

  it('reads .mjs exporting a (async) function', async () => {
    await writeFile(join(dir, 'bettermyadmin.config.mjs'), 'export default async () => ({ MaxRows: 50 })')
    expect((await loadConfig({ cwd: dir, env: {} })).config.MaxRows).toBe(50)
  })

  it('reads .json and .yaml', async () => {
    await writeFile(join(dir, 'a.json'), JSON.stringify({ MaxRows: 100, Servers: { 2: { host: 'x' } } }))
    const j = await loadConfig({ cwd: dir, file: 'a.json', env: {} })
    expect(j.config.MaxRows).toBe(100)
    expect(Object.keys(j.config.Servers)).toStrictEqual(['2'])

    await writeFile(
      join(dir, 'bettermyadmin.config.yaml'),
      'MaxRows: 250\nServers:\n  - host: db\n    port: 3306\nExport:\n  format: csv\n',
    )
    const y = await loadConfig({ cwd: dir, env: {} })
    expect(y.config.MaxRows).toBe(250)
    expect(y.config.Servers[1]?.port).toBe('3306')
    expect(y.config.Export.format).toBe('csv')
    expect(y.config.Export.method).toBe('quick')
  })

  it('env overrides the file', async () => {
    await writeFile(
      join(dir, 'bettermyadmin.config.json'),
      JSON.stringify({ MaxRows: 100, Servers: [{ host: 'file' }] }),
    )
    const { config } = await loadConfig({ cwd: dir, env: { BMA__MaxRows: '10', BMA__Servers__1__port: '1' } })
    expect(config.MaxRows).toBe(10)
    expect(config.Servers[1]).toMatchObject({ host: 'file', port: '1' })
  })

  it('honours BMA_CONFIG and file: false', async () => {
    await writeFile(join(dir, 'custom.yml'), 'MaxRows: 42\n')
    await writeFile(join(dir, 'bettermyadmin.config.json'), '{"MaxRows": 7}')
    expect((await loadConfig({ cwd: dir, env: { BMA_CONFIG: 'custom.yml' } })).config.MaxRows).toBe(42)
    expect((await loadConfig({ cwd: dir, env: {}, file: false })).config.MaxRows).toBe(25)
  })

  it('warns when several config files exist and uses the first by precedence', async () => {
    await writeFile(join(dir, 'bettermyadmin.config.json'), '{"MaxRows": 7}')
    await writeFile(join(dir, 'bettermyadmin.config.yaml'), 'MaxRows: 8')
    const r = await loadConfig({ cwd: dir, env: {} })
    expect(r.config.MaxRows).toBe(7)
    expect(r.warnings[0]).toMatch(/several config files found/)
  })

  it('reports syntax errors and missing files readably', async () => {
    await writeFile(join(dir, 'bettermyadmin.config.json'), '{"MaxRows": ')
    await expect(loadConfig({ cwd: dir, env: {} })).rejects.toThrow(
      /syntax error: .* \(from bettermyadmin.config.json\)/,
    )
    await expect(loadConfig({ cwd: dir, env: {}, file: 'nope.json' })).rejects.toThrow(
      /config file not found/,
    )
  })

  it('names the file in validation errors', async () => {
    await writeFile(join(dir, 'bettermyadmin.config.json'), '{"MaxRow": 5}')
    await expect(loadConfig({ cwd: dir, env: {} })).rejects.toThrow(
      `Invalid BetterMyAdmin configuration (${join(dir, 'bettermyadmin.config.json')}):\n  - MaxRow: unknown directive "MaxRow". Did you mean "MaxRows"? (from bettermyadmin.config.json)`,
    )
  })
})

describe('unknown directives', () => {
  it('suggests the nearest directive (Levenshtein)', () => {
    const cases: [ConfigInput, string][] = [
      [{ MaxRow: 5 } as ConfigInput, 'MaxRow: unknown directive "MaxRow". Did you mean "MaxRows"?'],
      [{ gridediting: 'click' } as ConfigInput, 'Did you mean "GridEditing"?'],
      [
        { NavigationTreeEnableGroupping: true } as ConfigInput,
        'Did you mean "NavigationTreeEnableGrouping"?',
      ],
      [
        { Export: { formt: 'csv' } } as ConfigInput,
        'Export.formt: unknown directive "formt". Did you mean "Export.format"?',
      ],
      [
        { Servers: [{ hots: 'x' }] } as unknown as ConfigInput,
        'Servers.1.hots: unknown directive "hots". Did you mean "Servers.1.host"?',
      ],
      [{ host: 'x' } as ConfigInput, 'host: unknown directive "host". Did you mean "Servers.<i>.host"?'],
      [{ blowfish_secrets: 'x' } as ConfigInput, 'Did you mean "blowfish_secret"?'],
      [{ Zzzzzzzzzzzzzzzzzz: 1 } as ConfigInput, 'Nearest directive:'],
    ]
    for (const [input, msg] of cases) {
      expect(errorOf(() => resolveConfig(input)).message).toContain(msg)
    }
  })

  it('lists every problem at once', () => {
    const e = errorOf(() =>
      resolveConfig({ MaxRow: 1, Export: { formt: 'x' }, GridEditing: 'nope' } as unknown as ConfigInput),
    )
    // unknown keys are reported before values are validated
    expect(e.issues.map((i) => i.path)).toStrictEqual(['MaxRow', 'Export.formt'])
  })

  it('accepts removed phpMyAdmin directives with a warning (parity Q2)', () => {
    const r = resolveLayers([
      { value: { DisplayBinaryAsHex: true, Servers: [{ connect_type: 'tcp', host: 'h' }] }, label: 'x' },
    ])
    expect(r.warnings).toStrictEqual([
      'DisplayBinaryAsHex: removed in phpMyAdmin 4.3.0; ignored (x)',
      'Servers.1.connect_type: removed in phpMyAdmin 4.7.0; ignored (x)',
    ])
  })
})

describe('FirstDayOfCalendar (Settings::setFirstDayOfCalendar, upstream e6b1fbe449)', () => {
  it('defaults to 7 (Sunday), keeps 1 to 7 and reads 0 as Sunday', () => {
    expect(resolveConfig({}).FirstDayOfCalendar).toBe(7)
    expect(resolveConfig({ FirstDayOfCalendar: 0 }).FirstDayOfCalendar).toBe(7)
    expect(resolveConfig({ FirstDayOfCalendar: '0' } as unknown as ConfigInput).FirstDayOfCalendar).toBe(7)
    for (const d of [1, 3, 6, 7]) expect(resolveConfig({ FirstDayOfCalendar: d }).FirstDayOfCalendar).toBe(d)
  })
})

describe('validation errors are readable', () => {
  it('reports type and range problems with paths', () => {
    const e = errorOf(() =>
      resolveConfig({
        MaxRows: 'lots',
        GridEditing: 'triple-click',
        Servers: [{ port: true, AllowDeny: { order: 'random' } }],
        Export: { format: 'docx' },
        FirstDayOfCalendar: 9,
        DefaultTransformations: { Substring: [0, 'some'] },
      } as unknown as ConfigInput),
    )
    expect(e.issues.map((i) => `${i.path}: ${i.message}`)).toStrictEqual([
      'Servers.1.port: expected a string, got true',
      'Servers.1.AllowDeny.order: expected one of "", "deny,allow", "allow,deny", "explicit", got "random"',
      'MaxRows: expected an integer, got "lots"',
      'GridEditing: expected one of "double-click", "click", "disabled", got "triple-click"',
      'Export.format: expected one of "sql", "codegen", "csv", "excel", "htmlword", "jsmodule", "json", "latex", "mediawiki", "ods", "odt", "pdf", "phparray", "texytext", "xml", "yaml", got "docx"',
      'DefaultTransformations.Substring.1: expected a list like [0,"all","…"], got "some" (at [1])',
      'FirstDayOfCalendar: must be <= 7, got 9',
    ])
    expect(e.message).toMatch(/^Invalid BetterMyAdmin configuration:\n {2}- Servers\.1\.port/)
  })

  it('never prints secret values', () => {
    const e = errorOf(() =>
      resolveConfig({
        blowfish_secret: 12.5,
        Servers: [{ password: ['hunter2'] }],
      } as unknown as ConfigInput),
    )
    expect(e.message).not.toContain('hunter2')
    expect(e.message).not.toContain('12.5')
    expect(e.message).toContain('(secret value hidden)')
  })

  it('rejects non-integer server keys', () => {
    expect(
      errorOf(() => resolveConfig({ Servers: { first: { host: 'x' } } } as unknown as ConfigInput)).message,
    ).toContain('server index must be a positive integer (Servers are 1-based)')
  })

  it("Servers[i].engine is 'mysql' by default and accepts 'postgresql' with its own keys", () => {
    expect(resolveConfig({ Servers: [{ host: 'db' }] }).Servers[1]?.engine).toBe('mysql')
    expect(resolveConfig({ Servers: [{ host: 'db', engine: 'mysql' }] }).Servers[1]?.engine).toBe('mysql')
    const pg = resolveConfig({
      Servers: [{ host: 'db', engine: 'postgresql', ssl_mode: 'require', show_system_schemas: true }],
    }).Servers[1]
    expect(pg?.engine).toBe('postgresql')
    expect(pg?.maintenance_db).toBe('postgres')
    expect(pg?.application_name).toBe('BetterMyAdmin')
    expect(pg?.ssl_mode).toBe('require')
    expect(pg?.show_system_schemas).toBe(true)
    // the port stays empty: the engine's default applies
    expect(pg?.port).toBe('')
    const ms = resolveConfig({
      Servers: [{ host: 'db', engine: 'mssql', trust_server_certificate: true }],
    }).Servers[1]
    expect(ms?.engine).toBe('mssql')
    expect(ms?.default_database).toBe('master')
    expect(ms?.encrypt).toBe('mandatory')
    expect(ms?.trust_server_certificate).toBe(true)
    const badEncrypt = validateConfig({
      Servers: [{ host: 'db', engine: 'mssql', encrypt: 'sometimes' }],
    } as unknown as ConfigInput)
    expect(badEncrypt.ok).toBe(false)
    const r = validateConfig({ Servers: [{ host: 'db', engine: 'oracle' }] } as unknown as ConfigInput)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.issues.map((i) => i.path)).toEqual(['Servers.1.engine'])
    const m = validateConfig({ Servers: [{ host: 'db', ssl_mode: 'sometimes' }] } as unknown as ConfigInput)
    expect(m.ok).toBe(false)
  })

  it("Servers[i].engine accepts 'sqlite' with its file rules, strictly", () => {
    const sq = resolveConfig({
      Servers: [
        {
          engine: 'sqlite',
          auth_type: 'config',
          single_user: true,
          sqlite_files: [
            { path: '/srv/one.db', name: 'one', allow: { open: ['ann', 'group:staff'], write: 'ann' } },
          ],
          sqlite_directories: [
            { path: '/srv/data', extensions: ['.db', '.sqlite'], recursive: true, read_only: false },
          ],
        },
      ],
    }).Servers[1]
    expect(sq?.engine).toBe('sqlite')
    expect(sq?.sqlite_files).toEqual([
      { path: '/srv/one.db', name: 'one', allow: { open: ['ann', 'group:staff'], write: 'ann' } },
    ])
    expect(sq?.busy_timeout).toBe(5000)
    expect(sq?.foreign_keys).toBe(true)
    expect(sq?.double_quoted_strings).toBe(false)
    // a PHP-style array keyed 0, 1, … is the list
    const php = resolveConfig({
      Servers: [{ engine: 'sqlite', auth_type: 'signon', sqlite_files: { 0: { path: '/a.db' } } }],
    } as unknown as ConfigInput).Servers[1]
    expect(php?.sqlite_files).toEqual([{ path: '/a.db' }])
    const bad = (server: Record<string, unknown>) => {
      const r = validateConfig({
        Servers: [{ engine: 'sqlite', auth_type: 'signon', ...server }],
      } as unknown as ConfigInput)
      return r.ok ? [] : r.issues.map((i) => i.path)
    }
    // a misspelt read_only is an error, never its default
    expect(bad({ sqlite_files: [{ path: '/a.db', readonly: false }] })).toEqual(['Servers.1.sqlite_files.0'])
    expect(bad({ sqlite_files: [{ path: '/a.db', recursive: true }] })).toEqual(['Servers.1.sqlite_files.0'])
    expect(bad({ sqlite_files: [{ path: 'a.db' }] })).toEqual(['Servers.1.sqlite_files.0.path'])
    expect(bad({ sqlite_files: [{ name: 'a' }] })).toEqual(['Servers.1.sqlite_files.0.path'])
    expect(bad({ sqlite_files: [{ path: '/a.db', name: '../a' }] })).toEqual([
      'Servers.1.sqlite_files.0.name',
    ])
    expect(bad({ sqlite_directories: [{ path: '/d', extensions: ['db'] }] })).toEqual([
      'Servers.1.sqlite_directories.0.extensions',
    ])
    expect(bad({ sqlite_directories: [{ path: '/d', read_only: 'no' }] })).toEqual([
      'Servers.1.sqlite_directories.0.read_only',
    ])
    expect(bad({ sqlite_directories: '/d' })).toEqual(['Servers.1.sqlite_directories'])
    expect(bad({ busy_timeout: -1 })).toEqual(['Servers.1.busy_timeout'])
    // an allow block knows two lists of names, and every name names somebody
    expect(bad({ sqlite_files: [{ path: '/a.db', allow: { read: 'ann' } }] })).toEqual([
      'Servers.1.sqlite_files.0.allow',
    ])
    expect(bad({ sqlite_files: [{ path: '/a.db', allow: { write: ['group:'] } }] })).toEqual([
      'Servers.1.sqlite_files.0.allow.write',
    ])
    expect(bad({ sqlite_directories: [{ path: '/d', allow: { open: [''] } }] })).toEqual([
      'Servers.1.sqlite_directories.0.allow.open',
    ])
  })

  it('a SQLite server is refused unless its login names a person', () => {
    const issues = (servers: Record<string, unknown>[]) => {
      const r = validateConfig({ Servers: servers } as unknown as ConfigInput)
      return r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`)
    }
    // cookie and http without another server's accounts: a password nobody checks
    for (const auth_type of ['cookie', 'http'] as const) {
      const found = issues([{ engine: 'sqlite', auth_type }])
      expect(found).toHaveLength(1)
      expect(found[0]).toMatch(/^Servers\.1\.auth_type: .*login_server/)
    }
    // the default auth_type (cookie) is refused too: there is no open default
    expect(issues([{ engine: 'sqlite' }])).toHaveLength(1)
    // config: the same person for everyone, unless this BetterMyAdmin has one user
    expect(issues([{ engine: 'sqlite', auth_type: 'config' }])[0]).toMatch(/single_user/)
    expect(issues([{ engine: 'sqlite', auth_type: 'config', single_user: true }])).toEqual([])
    expect(issues([{ engine: 'sqlite', auth_type: 'signon' }])).toEqual([])
    // cookie checked by a MySQL server's accounts
    expect(issues([{ host: 'db' }, { engine: 'sqlite', auth_type: 'cookie', login_server: 1 }])).toEqual([])
    expect(issues([{ host: 'db' }, { engine: 'sqlite', auth_type: 'http', login_server: 3 }])[0]).toMatch(
      /^Servers\.2\.login_server: names no other/,
    )
    expect(issues([{ host: 'db' }, { engine: 'sqlite', auth_type: 'cookie', login_server: 2 }])).toHaveLength(
      1,
    )
    expect(
      issues([
        { engine: 'sqlite', auth_type: 'signon' },
        { engine: 'sqlite', auth_type: 'cookie', login_server: 1 },
      ])[0],
    ).toMatch(/no accounts/)
    // login_server is a setting of these servers only
    expect(issues([{ host: 'db', login_server: 1 }])[0]).toMatch(/^Servers\.1\.login_server/)
  })

  it('a SQLite server is refused with two entries of one kind for the same path', () => {
    const issues = (rules: Record<string, unknown>) => {
      const r = validateConfig({
        Servers: [{ engine: 'sqlite', auth_type: 'signon', ...rules }],
      } as unknown as ConfigInput)
      return r.ok ? [] : r.issues.map((i) => i.path)
    }
    expect(
      issues({ sqlite_directories: [{ path: '/srv/db' }, { path: '/srv//db/', name: 'again' }] }),
    ).toEqual(['Servers.1.sqlite_directories.1.path'])
    expect(issues({ sqlite_files: [{ path: '/srv/a.db' }, { path: '/srv/./a.db', name: 'b' }] })).toEqual([
      'Servers.1.sqlite_files.1.path',
    ])
    // a file entry inside a directory entry, and a directory inside another, are what narrows access
    expect(
      issues({
        sqlite_files: [{ path: '/srv/db/a.db' }],
        sqlite_directories: [
          { path: '/srv/db', recursive: true },
          { path: '/srv/db/hr', name: 'hr' },
        ],
      }),
    ).toEqual([])
  })

  it('validateConfig returns issues instead of throwing', () => {
    const r = validateConfig({ MaxRows: 0 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.issues[0]?.message).toBe('must be >= 1, got 0')
  })
})

describe('phpMyAdmin semantics', () => {
  it('Servers: array element 0 is server 1; object keys are 1-based; Servers[0] ignored [p08-18cb5e]', () => {
    expect(Object.keys(resolveConfig({ Servers: [{ host: 'a' }, { host: 'b' }] }).Servers)).toStrictEqual([
      '1',
      '2',
    ])
    const r = resolveLayers([
      { value: { Servers: { 0: { host: 'zero' }, 3: { host: 'three' } } }, label: 'x' },
    ])
    expect(Object.keys(r.config.Servers)).toStrictEqual(['3'])
    expect(r.warnings[0]).toMatch(/Servers\.0: ignored, server indices are 1-based/)
  })

  it('no configured server means one default server at index 1', () => {
    expect(resolveConfig({ Servers: [] }).Servers).toStrictEqual(defaultConfig().Servers)
    expect(resolveConfig({ Servers: { 0: { host: 'x' } } }).Servers[1]?.host).toBe('localhost')
  })

  it('a server without host and verbose is named "Server <i>"', () => {
    const s = resolveConfig({ Servers: { 1: { host: 'a' }, 2: { host: '' } } }).Servers
    expect(s[1]?.verbose).toBe('')
    expect(s[2]?.verbose).toBe('Server 2')
  })

  it('each server gets the Server.php defaults independently', () => {
    const s = resolveConfig({ Servers: [{ host: 'a', user: 'x', pmadb: 'p' }, { host: 'b' }] }).Servers
    expect(s[2]?.user).toBe('root')
    expect(s[2]?.pmadb).toBe('')
  })

  it('null means unset (PHP isset), except for nullable directives', () => {
    const c = resolveConfig({ MaxRows: null, Servers: [{ host: 'a', ssl_ca: null }] })
    expect(c.MaxRows).toBe(25)
    expect(c.Servers[1]?.ssl_ca).toBe(null)
    expect(
      resolveConfig({ Servers: [{ ssl_ca: '/x' }] }, { Servers: [{ ssl_ca: null }] }).Servers[1]?.ssl_ca,
    ).toBe(null)
  })

  it('groups merge directive by directive; lists replace', () => {
    const c = resolveConfig(
      { Export: { format: 'csv' }, AvailableCharsets: ['utf-8'] },
      { Export: { method: 'custom' } },
    )
    expect(c.Export.format).toBe('csv')
    expect(c.Export.method).toBe('custom')
    expect(c.Export.asfile).toBe(true)
    expect(c.AvailableCharsets).toStrictEqual(['utf-8'])
  })

  it('DefaultFunctions keeps defaults for unspecified keys (array_replace)', () => {
    const c = resolveConfig({ DefaultFunctions: { FUNC_UUID: 'UUID_SHORT', FUNC_JSON: 'JSON_OBJECT' } })
    expect(c.DefaultFunctions).toStrictEqual({
      FUNC_CHAR: '',
      FUNC_DATE: '',
      FUNC_NUMBER: '',
      FUNC_SPATIAL: 'GeomFromText',
      FUNC_UUID: 'UUID_SHORT',
      first_timestamp: 'NOW',
      FUNC_JSON: 'JSON_OBJECT',
    })
  })

  it('DefaultTransformations merge element-wise', () => {
    const c = resolveConfig({ DefaultTransformations: { Substring: [2], TextLink: [null, 'title'] } })
    expect(c.DefaultTransformations.Substring).toStrictEqual([2, 'all', '…'])
    expect(c.DefaultTransformations.TextLink).toStrictEqual([null, 'title', null])
  })

  it('aliases: secret -> blowfish_secret, control_* -> control* [p08-7bc4a5]', () => {
    const c = resolveConfig({
      secret: 'x'.repeat(32),
      Servers: [
        { control_host: 'h', control_password: 'p' },
        { control_port: 3307, control_user: 'u', control_pass: 'q' },
      ],
    } as unknown as ConfigInput)
    expect(c.blowfish_secret).toBe('x'.repeat(32))
    expect(c.Servers[1]).toMatchObject({ controlhost: 'h', controlpass: 'p' })
    expect(c.Servers[2]).toMatchObject({ controlport: '3307', controluser: 'u', controlpass: 'q' })
    const r = resolveLayers([{ value: { secret: 'a', blowfish_secret: 'b' }, label: 'x' }])
    expect(r.config.blowfish_secret).toBe('b')
    expect(r.warnings).toStrictEqual(['secret: ignored because "blowfish_secret" is also set'])
  })

  it('coerces lossless PHP-style scalars from files (ints as strings, numeric ports, 0/1 bools)', () => {
    const c = resolveConfig({
      MaxRows: '50',
      ShowAll: 1,
      Servers: [{ port: 3306, controlport: 3307, MaxTableUiprefs: '10' }],
      DefaultTransformations: { Hex: ['4'] },
    } as unknown as ConfigInput)
    expect(c.MaxRows).toBe(50)
    expect(c.ShowAll).toBe(true)
    expect(c.Servers[1]).toMatchObject({ port: '3306', controlport: '3307', MaxTableUiprefs: 10 })
    expect(c.DefaultTransformations.Hex).toStrictEqual([4])
  })

  it('maps legacy values like phpMyAdmin setters [p08-81d59d]', () => {
    const c = resolveConfig({
      DefaultTabServer: 'welcome',
      DefaultTabDatabase: 'db_operations.php',
      NavigationTreeDefaultTabTable: 'insert',
      TablePrimaryKeyOrder: 'desc',
    })
    expect(c.DefaultTabServer).toBe('/')
    expect(c.DefaultTabDatabase).toBe('/database/operations')
    expect(c.NavigationTreeDefaultTabTable).toBe('/table/change')
    expect(c.TablePrimaryKeyOrder).toBe('DESC')
    // the legacy tab words of every DefaultTab* / NavigationTreeDefaultTab* directive
    const words = resolveConfig({
      DefaultTabServer: 'databases',
      DefaultTabDatabase: 'structure',
      DefaultTabTable: 'browse',
      NavigationTreeDefaultTabTable: 'structure',
      NavigationTreeDefaultTabTable2: 'browse',
    })
    expect(words.DefaultTabServer).toBe('/server/databases')
    expect(words.DefaultTabDatabase).toBe('/database/structure')
    expect(words.DefaultTabTable).toBe('/sql')
    expect(words.NavigationTreeDefaultTabTable).toBe('/table/structure')
    expect(words.NavigationTreeDefaultTabTable2).toBe('/sql')
  })

  it('warns about UserprefsDisallow entries that are not user preferences', () => {
    const r = resolveLayers([
      { value: { UserprefsDisallow: ['MaxRows', 'Servers/1/hide_db', 'TempDir'] }, label: 'x' },
    ])
    expect(r.warnings).toStrictEqual([
      'UserprefsDisallow: "TempDir" is not a user-preference directive; it has no effect',
    ])
  })
})

describe('defineConfig', () => {
  it('is an identity function with full typing', () => {
    const c = defineConfig({ MaxRows: 50, Servers: [{ host: 'h', port: 3306 }], Export: { format: 'csv' } })
    expect(c).toStrictEqual({ MaxRows: 50, Servers: [{ host: 'h', port: 3306 }], Export: { format: 'csv' } })
    expectTypeOf(defineConfig).parameter(0).toMatchTypeOf<ConfigInput>()
    // @ts-expect-error unknown directive
    defineConfig({ MaxRow: 1 })
    // @ts-expect-error invalid enum value
    defineConfig({ GridEditing: 'triple-click' })
    // @ts-expect-error wrong type
    defineConfig({ Servers: [{ ssl: 'yes' }] })
    defineConfig({
      secret: 'alias accepted',
      DefaultTabTable: 'browse',
      Servers: { 2: { control_host: 'x' } },
    })
  })
})
