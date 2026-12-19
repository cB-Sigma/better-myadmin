import { type ResultItem, engineError } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import {
  MysqlLoginProvisionError,
  MysqlProvisionStatementError,
  createMysqlLoginProvisioner,
  shortenUserName,
} from '../src/server/provision.ts'

type Reply = (text: string) => ResultItem[] | undefined
const rows = (...r: (string | null)[][]): ResultItem[] => [
  { kind: 'columns', columns: [] },
  { kind: 'rows', rows: r },
  { kind: 'done', affected: null, insertId: null, message: null, ms: 0 },
]
const ok: ResultItem[] = [{ kind: 'done', affected: 0, insertId: null, message: null, ms: 0 }]

/** A session that records the statements and answers from `reply` (default: sql_mode empty, no warnings). */
function fake(opts: { flavor?: string; reply?: Reply } = {}): Session & { sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    identity: { flavor: opts.flavor ?? 'mysql', version: '8.4.0', versionInt: 80400, comment: '' },
    server: { index: 1, engine: 'mysql' },
    scope: { level: 'server' },
    target: {},
    settings: {},
    transaction: null,
    async *execute(query) {
      expect(query.language).toBe('sql:mysql')
      expect(query.params).toBeUndefined()
      sent.push(query.text)
      const custom = opts.reply?.(query.text)
      if (custom !== undefined) yield* custom
      else if (query.text.startsWith('SELECT @@SESSION.sql_mode'))
        yield* rows(['ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES'])
      else if (query.text === 'SHOW WARNINGS') yield* rows()
      else yield* ok
    },
    release() {},
    destroy() {},
  }
}

const p = createMysqlLoginProvisioner()

describe('ensureLogin', () => {
  it('sends the two statements of the sign-on module, in order', async () => {
    const s = fake()
    expect(await p.ensureLogin(s, { name: 'ada@example.com', password: '0123abcd-suffix' })).toEqual({
      created: true,
      passwordChanged: true,
      outcome: 'created',
    })
    expect(s.sent).toEqual([
      'SELECT @@SESSION.sql_mode',
      "CREATE USER IF NOT EXISTS 'ada@example.com'@'%' IDENTIFIED BY '0123abcd-suffix'",
      'SHOW WARNINGS',
      "ALTER USER 'ada@example.com'@'%' IDENTIFIED BY '0123abcd-suffix'",
    ])
  })

  it('reports an account that was there, on MySQL and on MariaDB', async () => {
    for (const code of ['3163', '1973']) {
      const s = fake({
        reply: (t) => (t === 'SHOW WARNINGS' ? rows(['Note', code, 'already exists']) : undefined),
      })
      expect(await p.ensureLogin(s, { name: 'ada', password: 'x' })).toEqual({
        created: false,
        passwordChanged: true,
        outcome: 'updated',
      })
    }
    // another warning is not that note
    const s = fake({
      reply: (t) => (t === 'SHOW WARNINGS' ? rows(['Warning', '1287', 'deprecated']) : undefined),
    })
    expect((await p.ensureLogin(s, { name: 'ada', password: 'x' })).created).toBe(true)
  })

  it('escapes name, host and password as mysql_real_escape_string does', async () => {
    const s = fake()
    await p.ensureLogin(s, { name: "o'br\\ien", password: 'p"a\'s\ns', host: "10.0.%' OR '1" })
    expect(s.sent[1]).toBe(
      `CREATE USER IF NOT EXISTS 'o\\'br\\\\ien'@'10.0.%\\' OR \\'1' IDENTIFIED BY 'p\\"a\\'s\\ns'`,
    )
  })

  it('doubles quotes instead when the session has NO_BACKSLASH_ESCAPES', async () => {
    const s = fake({
      reply: (t) => (t.startsWith('SELECT @@') ? rows(['ANSI_QUOTES,NO_BACKSLASH_ESCAPES']) : undefined),
    })
    await p.ensureLogin(s, { name: "o'br\\ien", password: "p'w\\" })
    expect(s.sent[3]).toBe("ALTER USER 'o''br\\ien'@'%' IDENTIFIED BY 'p''w\\'")
  })

  it('uses the configured host part', async () => {
    const s = fake()
    await createMysqlLoginProvisioner({ host: '10.%' }).ensureLogin(s, { name: 'ada', password: 'x' })
    expect(s.sent[1]).toContain("'ada'@'10.%'")
  })

  it('applies the name limit of the connected flavour', async () => {
    const long = 'a'.repeat(33)
    await expect(p.ensureLogin(fake(), { name: long, password: 'x' })).rejects.toBeInstanceOf(
      MysqlLoginProvisionError,
    )
    const maria = fake({ flavor: 'mariadb' })
    await p.ensureLogin(maria, { name: long, password: 'x' })
    expect(maria.sent).toHaveLength(4)
    await expect(p.ensureLogin(maria, { name: 'a'.repeat(81), password: 'x' })).rejects.toMatchObject({
      reason: 'invalid-name',
    })
    // nothing was sent for a refused name
    const s = fake()
    await p.ensureLogin(s, { name: '', password: 'x' }).catch(() => {})
    expect(s.sent).toEqual([])
  })

  it('throws what the server refused, in neutral form, and stops', async () => {
    const s = fake({
      reply: (t) =>
        t.startsWith('CREATE USER')
          ? [
              {
                kind: 'error',
                error: engineError({ engine: 'mysql', kind: 'permission', message: 'denied', code: '1227' }),
              },
            ]
          : undefined,
    })
    const err = await p.ensureLogin(s, { name: 'ada', password: 'x' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MysqlProvisionStatementError)
    expect(err).toMatchObject({ engineError: { kind: 'permission', code: '1227' } })
    expect(s.sent).toHaveLength(2)
  })
})

describe('loginName', () => {
  it('keeps a name of up to 32 characters and refuses a longer one', () => {
    expect(p.loginName('ada@example.com')).toEqual({ name: 'ada@example.com' })
    expect(p.loginName('é'.repeat(32))).toEqual({ name: 'é'.repeat(32) })
    expect(p.loginName('a'.repeat(33))).toHaveProperty('error')
    expect(p.loginName('')).toHaveProperty('error')
    expect(p.loginName('a'.repeat(33), { flavor: 'percona' })).toHaveProperty('error')
  })
  it("takes MariaDB's 80 characters when told the server is MariaDB", () => {
    expect(p.loginName('a'.repeat(80), { flavor: 'mariadb' })).toEqual({ name: 'a'.repeat(80) })
    expect(p.loginName('a'.repeat(81), { flavor: 'mariadb' })).toHaveProperty('error')
  })
  it('shortens a long name when asked: the same name for the same identity, and apart for others', () => {
    const upn = 'firstname.lastname@contoso.onmicrosoft.com'
    const short = p.loginName(upn, undefined, { shorten: true }) as { name: string }
    expect(short.name).toMatch(/^firstname\.lastname@cont~[0-9a-f]{8}$/)
    expect([...short.name]).toHaveLength(32)
    expect(p.loginName(upn, { flavor: 'mysql' }, { shorten: true })).toEqual(short)
    const other = p.loginName('firstname.lastname@contoso.example.org', undefined, { shorten: true })
    expect(other).not.toEqual(short)
    expect((other as { name: string }).name.startsWith('firstname.lastname@cont~')).toBe(true)
    // counted in characters, as mysql.user.User is
    expect([
      ...(p.loginName('é'.repeat(40), undefined, { shorten: true }) as { name: string }).name,
    ]).toHaveLength(32)
    // a name that fits, and MariaDB's longer limit, are left as they are
    expect(p.loginName('ada@example.com', undefined, { shorten: true })).toEqual({ name: 'ada@example.com' })
    expect(p.loginName(upn, { flavor: 'mariadb' }, { shorten: true })).toEqual({ name: upn })
    expect([
      ...(p.loginName('a'.repeat(100), { flavor: 'mariadb' }, { shorten: true }) as { name: string }).name,
    ]).toHaveLength(80)
    // what cannot be stored at all is refused either way
    expect(p.loginName('', undefined, { shorten: true })).toHaveProperty('error')
    expect(p.loginName('a\0b', undefined, { shorten: true })).toHaveProperty('error')
    expect(shortenUserName(upn, 32)).toBe(short.name)
  })
})

describe('lockLogin and unlockLogin', () => {
  it('lock and unlock the account', async () => {
    const s = fake()
    expect(await p.lockLogin(s, "a'da")).toEqual({ changed: true, terminated: null })
    expect(await p.unlockLogin(s, 'ada', 'localhost')).toEqual({ changed: true })
    expect(s.sent.filter((t) => t.startsWith('ALTER'))).toEqual([
      "ALTER USER 'a\\'da'@'%' ACCOUNT LOCK",
      "ALTER USER 'ada'@'localhost' ACCOUNT UNLOCK",
    ])
  })
})
