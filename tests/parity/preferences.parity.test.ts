import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testApp, testConfig } from '../../apps/server/test/support/app.ts'
import { getCreateTableSqlQueries } from '../../packages/metadata/src/resources.ts'
import { compareMetadataLogs } from './lib/compare.ts'
import { type Pairs, findForm, serializeForm, setPair } from './lib/form.ts'
import { GeneralLog, type LogEntry } from './lib/general-log.ts'
import { type PmaInstance, phpAvailable, startPmaInstance } from './lib/pma-instance.ts'
import { PmaClient, visibleText } from './lib/pma.ts'

/**
 * Golden parity for the user preferences (docs/features/08-settings-preferences-pmadb.md): the same
 * Settings form posts, page settings, imports, resets and two-factor changes in a private
 * phpMyAdmin instance and in BetterMyAdmin, each with its own pmadb and control user; the
 * `pma__userconfig` rows (config_data byte for byte) and the control-link writes must match, and
 * the forms must serialise to the same fields. Only f08_* databases and users are touched.
 */
const ROOT = {
  host: process.env.BMA_TEST_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_TEST_PORT ?? 3306),
  user: 'root',
  password: process.env.BMA_TEST_PASSWORD ?? 'root',
  allowPublicKeyRetrieval: true,
}
const P = { user: 'f08_pusr', ctl: 'f08_pctl', pmadb: 'f08_pmadb_p' }
const B = { user: 'f08_busr', ctl: 'f08_bctl', pmadb: 'f08_pmadb_b' }
const dbMap: Record<string, string> = {
  [P.pmadb]: 'PMADB',
  [B.pmadb]: 'PMADB',
  [P.ctl]: 'CTL',
  [B.ctl]: 'CTL',
  [P.user]: 'USER',
  [B.user]: 'USER',
}

const pmaConfig = `$cfg['blowfish_secret'] = 'f08-parity-secret-0123456789abcdef!';
$i = 1;
$cfg['Servers'][$i]['host'] = ${JSON.stringify(ROOT.host)};
$cfg['Servers'][$i]['port'] = ${JSON.stringify(String(ROOT.port))};
$cfg['Servers'][$i]['auth_type'] = 'cookie';
$cfg['Servers'][$i]['controluser'] = '${P.ctl}';
$cfg['Servers'][$i]['controlpass'] = '${P.ctl}';
$cfg['Servers'][$i]['pmadb'] = '${P.pmadb}';
$cfg['MaxTableList'] = 300;
$cfg['DBG']['simple2fa'] = true;`

const available = phpAvailable()

let root: mysql.Connection
let log: GeneralLog
let inst: PmaInstance
let pma: PmaClient
type Bma = ReturnType<typeof testApp>
let bma: Bma

// biome-ignore lint/suspicious/noExplicitAny: loosely typed API payloads in tests
type Json = Record<string, any>

async function row(x: typeof P): Promise<string | null> {
  const [rows] = (await root.query(
    `SELECT config_data FROM \`${x.pmadb}\`.pma__userconfig WHERE username = ?`,
    [x.user],
  )) as unknown as [Array<{ config_data: string }>]
  return rows[0]?.config_data ?? null
}

/** The fields a browser posts for a BetterMyAdmin form set (unchecked boxes absent, first option fallback). */
function bmaPairs(formSet: Json): Pairs {
  const out: Pairs = []
  for (const form of formSet.forms as Json[]) {
    for (const item of form.items as Json[]) {
      if (item.kind !== 'field') continue
      const f = item.field as Json
      if (f.type === 'checkbox') {
        if (f.value === true) out.push([f.id, 'on'])
      } else if (f.type === 'select') {
        const opts = f.options as Json[]
        out.push([f.id, opts.some((o) => o.value === f.value) ? f.value : (opts[0]?.value ?? '')])
      } else out.push([f.id, String(f.value)])
    }
  }
  return out
}

const HIDDEN = new Set(['token', 'server', 'tab_hash', 'check_page_refresh', 'submit_save', 'lang'])
const fieldsOnly = (p: Pairs): Pairs => p.filter(([k]) => !HIDDEN.has(k))
const record = (p: Pairs): Record<string, string> => Object.fromEntries(p)

/** pma form of a page (`.config-form`, inside `#within` when given), serialised like the browser */
async function pmaForm(route: string, within?: string): Promise<Pairs> {
  let html = await pma.getPage(route)
  if (within !== undefined) html = html.slice(html.indexOf(`id="${within}"`))
  return serializeForm(findForm(html, { cls: 'config-form' }))
}

/** visible error summary of a pma settings page */
const pmaErrors = (html: string): string[] => {
  const m = html.match(/<div class="alert alert-danger config-form"[\s\S]*?<\/div>/)
  return m === null ? [] : [visibleText(m[0])]
}

async function step(name: string, pmaAct: () => Promise<unknown>, bmaAct: () => Promise<unknown>) {
  const m1 = await log.marker()
  const pr = await pmaAct()
  await log.settle(P.ctl, m1)
  const pmaLog: LogEntry[] = await log.since(P.ctl, m1)
  const m2 = await log.marker()
  const br = await bmaAct()
  const bmaLog: LogEntry[] = await log.since(B.ctl, m2)
  const cmp = compareMetadataLogs(pmaLog, bmaLog, dbMap)
  expect(cmp.problems, `${name}\n${cmp.problems.join('\n')}`).toEqual([])
  expect(await row(B), `${name}: config_data`).toBe(await row(P))
  return { pr, br }
}

/** a Settings tab: same serialised form, then the same post */
async function formStep(tab: string, change: (p: Pairs) => Pairs) {
  const pp = fieldsOnly(await pmaForm(`/preferences/${tab}`))
  const g = await bma.req('GET', `/api/servers/1/preferences/forms/${tab}`)
  expect(g.status).toBe(200)
  expect(bmaPairs(g.json.formSet as Json), `${tab}: form fields`).toEqual(pp)
  const posted = change(pp)
  return step(
    tab,
    () => pma.postPage(`/preferences/${tab}`, [...posted, ['submit_save', 'Apply'], ['tab_hash', '']]),
    async () =>
      (await bma.req('POST', `/api/servers/1/preferences/forms/${tab}`, { values: record(posted) })).json,
  )
}

describe.skipIf(!available)('parity: user preferences (pma__userconfig)', () => {
  beforeAll(async () => {
    root = await mysql.createConnection({ ...ROOT, multipleStatements: true })
    log = await GeneralLog.open(ROOT)
    for (const x of [P, B]) {
      await root.query(`DROP DATABASE IF EXISTS \`${x.pmadb}\``)
      await root.query(`CREATE DATABASE \`${x.pmadb}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
      await root.query(`USE \`${x.pmadb}\``)
      for (const sql of Object.values(getCreateTableSqlQueries({}))) await root.query(sql)
      for (const u of [x.user, x.ctl]) {
        await root.query(`DROP USER IF EXISTS '${u}'@'%'; CREATE USER '${u}'@'%' IDENTIFIED BY '${u}'`)
      }
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${x.pmadb}\`.* TO '${x.ctl}'@'%'`)
    }
    inst = await startPmaInstance(pmaConfig)
    pma = new PmaClient(inst.url)
    await pma.login(P.user, P.user)
    bma = testApp(
      testConfig(
        { DataDir: '', MaxTableList: 300, DBG: { simple2fa: true } },
        { controluser: B.ctl, controlpass: B.ctl, pmadb: B.pmadb },
      ),
    )
    const r = await bma.login(B.user, B.user)
    expect(r.status).toBe(200)
  })

  afterAll(async () => {
    await bma?.close()
    await inst?.stop()
    for (const x of [P, B]) {
      await root?.query(`DROP DATABASE IF EXISTS \`${x.pmadb}\``)
      for (const u of [x.user, x.ctl]) await root?.query(`DROP USER IF EXISTS '${u}'@'%'`)
    }
    await root?.end()
    await log?.close()
  })

  it('[p08-9b4f97] Features: defaults are not stored, changes are, 2fa re-persisted [p08-0b1f72]', async () => {
    await formStep('features', (p) =>
      setPair(
        p.filter(([k]) => k !== 'NaturalOrder'),
        'MaxTableList',
        '100',
      ),
    )
  })

  it('[p08-ee115b] SQL queries: an upper bound error keeps everything unsaved [p08-8ef8d5] [p08-a42fac]', async () => {
    const { pr, br } = await formStep('sql', (p) => setPair(p, 'QueryHistoryMax', '500'))
    expect((br as Json).saved).toBe(false)
    const errs = ((br as Json).formSet.errorList as Json[]).flatMap((e) => [e.name, ...e.errors])
    expect(pmaErrors(String(pr))[0]).toBe(
      visibleText(`Cannot save settings, submitted form contains errors! ${errs.join(' ')}`),
    )
  })

  it('[p08-84b620] Features: hide_db is validated as a PCRE body (Q78)', async () => {
    const pp = fieldsOnly(await pmaForm('/preferences/features'))
    const g = await bma.req('GET', '/api/servers/1/preferences/forms/features')
    expect(bmaPairs(g.json.formSet as Json), 'features: form fields').toEqual(pp)
    const before = await row(P)
    expect(await row(B)).toBe(before)
    const posted = setPair(pp, 'Servers-1-hide_db', 'ab(')
    const br = (
      await bma.req('POST', '/api/servers/1/preferences/forms/features', { values: record(posted) })
    ).json
    expect((br as Json).saved).toBe(false)
    const errs = ((br as Json).formSet.errorList as Json[]).flatMap((e) => [e.name, ...e.errors])
    expect(errs).toContain('Compilation failed: missing closing parenthesis at offset 3')
    expect(await row(B)).toBe(before)
    // Q78: phpMyAdmin's ErrorHandler::handleError returns true (9ca910ebf2), so the preg_match()
    // warning never reaches error_get_last() and Validator::validateRegex lets the pattern through:
    // phpMyAdmin stores it. BetterMyAdmin keeps refusing it; phpMyAdmin's row is put back after.
    const pr = await pma.postPage('/preferences/features', [
      ...posted,
      ['submit_save', 'Apply'],
      ['tab_hash', ''],
    ])
    expect(pmaErrors(String(pr))).toEqual([])
    expect(await row(P)).toContain('"Server\\/hide_db":"ab("')
    await pma.postPage('/preferences/features', [...pp, ['submit_save', 'Apply'], ['tab_hash', '']])
    expect(await row(P)).toBe(before)
  })

  it('[p08-5102df] Features: hide_db saved as Server/hide_db', async () => {
    await formStep('features', (p) => setPair(p, 'Servers-1-hide_db', '^test'))
  })

  it('[p08-ee115b] Navigation panel', async () => {
    await formStep('navigation', (p) => setPair(p, 'NavigationTreeDbSeparator', '__'))
  })

  it('[p08-ee115b] Main panel: saved unchanged', async () => {
    await formStep('main-panel', (p) => setPair(p, 'MaxRows', '50'))
  })

  it('[p08-ee115b] Export and Import tabs', async () => {
    await formStep('export', (p) => setPair(p, 'Export-format', 'csv'))
    await formStep('import', (p) => setPair(p, 'Import-csv_terminated', ';'))
  })

  it('[p08-69a15f] page settings (Sql group on the server SQL page) save like a form [p09-efe138]', async () => {
    const pp = fieldsOnly(await pmaForm('/server/sql', 'page_settings_modal'))
    const g = await bma.req('GET', '/api/servers/1/preferences/page/Sql')
    expect(bmaPairs(g.json.formSet as Json), 'page settings fields').toEqual(pp)
    const posted = setPair(pp, 'MaxCharactersInDisplayedSQL', '2000')
    await step(
      'page settings',
      () => pma.postPage('/server/sql', [...posted, ['submit_save', 'Sql']]),
      async () =>
        (await bma.req('POST', '/api/servers/1/preferences/page/Sql', { values: record(posted) })).json,
    )
  })

  // phpMyAdmin's "Save as PHP file" is not offered, and the file is named BetterMyAdmin-config-… (X57)
  it('[p08-1c37f1] exports the same JSON file', async () => {
    const host = new URL(inst.url).host
    const bmaDownload = (type: string) =>
      bma.app.request(`/api/servers/1/preferences/manage/export?type=${type}`, {
        headers: { cookie: [...bma.jar].map(([k, v]) => `${k}=${v}`).join('; '), host },
      })
    for (const [type, exportType] of [['json', 'text_file']] as const) {
      let pmaHeaders: Headers | undefined
      const body = await pma.postPage(
        '/preferences/manage',
        [
          ['submit_export', 'Go'],
          ['export_type', exportType],
        ],
        {
          binary: true,
          onHeaders: (_s, h) => {
            pmaHeaders = h
          },
        },
      )
      const res = await bmaDownload(type)
      expect(Buffer.from(await res.arrayBuffer()).toString('latin1'), type).toBe(body)
      expect(res.headers.get('content-disposition'), type).toBe(
        pmaHeaders?.get('content-disposition')?.replace('phpMyAdmin-config-', 'BetterMyAdmin-config-'),
      )
      expect(res.headers.get('content-type'), type).toBe(pmaHeaders?.get('content-type'))
    }
  })

  it('[p08-f18efc] import: values of every type, merge, a bad value with the two-step question', async () => {
    /** the `<dl><dt>name</dt><dd>error</dd></dl>` list of preferences/manage/error.twig ([] when saved) */
    const pmaImportErrors = (html: string): string[] => {
      if (!html.includes('Configuration contains incorrect data for some fields.')) return []
      const m = html.match(/<div class="config-form">([\s\S]*?)<\/div>\s*<form/)
      return [...(m?.[1] ?? '').matchAll(/<dt>([\s\S]*?)<\/dt>([\s\S]*?)<\/dl>/g)].map(
        (x) =>
          `${visibleText(x[1] as string)}: ${[...(x[2] as string).matchAll(/<dd>([\s\S]*?)<\/dd>/g)].map((d) => visibleText(d[1] as string)).join(' | ')}`,
      )
    }
    const bmaImportErrors = (r: Json): string[] =>
      r.status === 'errors'
        ? (r.errorList as Json[]).map(
            (e) => `${visibleText(e.name)}: ${(e.errors as string[]).map((x) => visibleText(x)).join(' | ')}`,
          )
        : []
    const importBoth = async (name: string, conf: Json, flags: { merge?: boolean; fix?: boolean } = {}) => {
      const json = JSON.stringify(conf)
      const { pr, br } = await step(
        name,
        () =>
          pma.postPage('/preferences/manage', [
            ['submit_import', 'Go'],
            ['import_type', 'text_file'],
            ['json', json],
            ...(flags.merge === true ? ([['import_merge', '1']] as Pairs) : []),
            ...(flags.fix === true ? ([['fix_errors', '1']] as Pairs) : []),
          ]),
        async () =>
          (
            await bma.req('POST', '/api/servers/1/preferences/manage/import', {
              json,
              ...(flags.merge === true ? { merge: true } : {}),
              ...(flags.fix === true ? { fixErrors: true } : {}),
            })
          ).json,
      )
      expect(String(pr), name).not.toContain('TypeError')
      return { p: String(pr), b: br as Json }
    }
    // integers posted for selects (MaxRows, FirstDayOfCalendar), a string select, a boolean, a list
    // that starts with null (DefaultTransformations/TextImageLink) and an empty list: all saved
    const first = await importBoth('import', {
      TabsMode: 'text',
      MaxRows: 50,
      FirstDayOfCalendar: 3,
      ShowHint: false,
      'DefaultTransformations/TextImageLink': [null, 120, 60],
      'DefaultTransformations/Inline': [80, 80],
    })
    expect(first.b.status).toBe('saved')
    expect(pmaImportErrors(first.p)).toEqual([])
    expect(JSON.parse((await row(B)) as string)).toMatchObject({
      TabsMode: 'text',
      MaxRows: 50,
      FirstDayOfCalendar: 3,
    })
    // the defaults posted for the fields the file lacks are no errors and are not stored
    const second = await importBoth('import defaults only', { NavigationWidth: 300 })
    expect(second.b.status).toBe('saved')
    expect(JSON.parse((await row(B)) as string)).not.toHaveProperty('FirstDayOfCalendar')
    // merge keeps the stored values
    const merged = await importBoth('import merged', { MaxRows: 100 }, { merge: true })
    expect(merged.b.status).toBe('saved')
    expect(JSON.parse((await row(B)) as string)).toMatchObject({ NavigationWidth: 300, MaxRows: 100 })
    // a value that is no option of its select, and a number out of range: nothing saved, the same
    // error list and the question "Do you want to import remaining settings?"
    const bad = await importBoth('import with errors', {
      MaxRows: 51,
      FirstDayOfCalendar: 9,
      LimitChars: -1,
      TabsMode: 'icons',
    })
    expect(bad.b.status).toBe('errors')
    expect(bmaImportErrors(bad.b)).toEqual(pmaImportErrors(bad.p))
    expect(pmaImportErrors(bad.p)[0]).toContain('Incorrect value')
    expect(visibleText(bad.p)).toContain('Do you want to import remaining settings?')
    // "Yes": the bad values are reverted, the rest is imported
    const fixed = await importBoth(
      'import remaining settings',
      { MaxRows: 51, FirstDayOfCalendar: 9, LimitChars: -1, TabsMode: 'icons' },
      { fix: true },
    )
    expect(fixed.b.status).toBe('saved')
    expect(JSON.parse((await row(B)) as string)).toMatchObject({ TabsMode: 'icons' })
    expect(JSON.parse((await row(B)) as string)).not.toHaveProperty('MaxRows')
  })

  it('[p08-47e665] two-factor: simple backend configure and remove', async () => {
    await step(
      'configure simple',
      () => pma.postPage('/preferences/two-factor', [['2fa_configure', 'simple']]),
      async () =>
        (await bma.req('POST', '/api/servers/1/preferences/two-factor/configure', { backend: 'simple' }))
          .json,
    )
    const { br } = await step(
      'remove without confirmation',
      () => pma.postPage('/preferences/two-factor', [['2fa_remove', '1']]),
      async () => (await bma.req('POST', '/api/servers/1/preferences/two-factor/remove', {})).json,
    )
    expect((br as Json).status).toBe('confirm')
    await step(
      'remove',
      () =>
        pma.postPage('/preferences/two-factor', [
          ['2fa_remove', '1'],
          ['2fa_confirm', '1'],
        ]),
      async () =>
        (
          await bma.req('POST', '/api/servers/1/preferences/two-factor/remove', {
            fields: { '2fa_confirm': '1' },
          })
        ).json,
    )
  })

  it('[p08-e23faa] reset keeps 2fa only', async () => {
    await step(
      'reset',
      () => pma.postPage('/preferences/manage', [['submit_clear', 'Reset']]),
      async () => (await bma.req('POST', '/api/servers/1/preferences/manage/reset', {})).json,
    )
  })

  it('[p08-32e135] a stored LoginCookieValidity below 1 is ignored by both', async () => {
    const before = { p: await row(P), b: await row(B) }
    const store = async (x: typeof P, data: string | null) => {
      await root.query(`DELETE FROM \`${x.pmadb}\`.pma__userconfig WHERE username = ?`, [x.user])
      if (data === null) return
      await root.query(`INSERT INTO \`${x.pmadb}\`.pma__userconfig (username, config_data) VALUES (?, ?)`, [
        x.user,
        data,
      ])
    }
    try {
      for (const [stored, shown] of [
        ['0', '1440'],
        ['""', '1440'],
        ['-3', '1440'],
        ['"abc"', '1440'],
        ['600', '600'],
      ] as const) {
        const data = `{"LoginCookieValidity":${stored},"MaxRows":50}`
        await store(P, data)
        await store(B, data)
        // the preferences are read once per session: a new login on each side
        const p2 = new PmaClient(inst.url)
        await p2.login(P.user, P.user)
        const b2 = testApp(
          testConfig(
            { DataDir: '', MaxTableList: 300, DBG: { simple2fa: true } },
            { controluser: B.ctl, controlpass: B.ctl, pmadb: B.pmadb },
          ),
        )
        try {
          expect((await b2.login(B.user, B.user)).status).toBe(200)
          for (const tab of ['features', 'main-panel']) {
            const pp = fieldsOnly(
              serializeForm(findForm(await p2.getPage(`/preferences/${tab}`), { cls: 'config-form' })),
            )
            const g = await b2.req('GET', `/api/servers/1/preferences/forms/${tab}`)
            expect(bmaPairs(g.json.formSet as Json), `${tab} with ${stored}`).toEqual(pp)
            if (tab === 'features') expect(record(pp).LoginCookieValidity, stored).toBe(shown)
            else expect(record(pp).MaxRows).toBe('50')
          }
        } finally {
          await b2.close()
        }
      }
    } finally {
      await store(P, before.p)
      await store(B, before.b)
    }
  })
})

/** The rows of a pma settings form: `[field id, disabled]` for every input row. */
function pmaRows(html: string): Array<[string, boolean]> {
  const out: Array<[string, boolean]> = []
  for (const m of html.matchAll(/<tr( class="([^"]*)")?>\s*<th>\s*<label for="([^"]+)"/g)) {
    out.push([m[3] as string, (m[2] ?? '').split(/\s+/).includes('disabled-field')])
  }
  return out
}

function bmaRows(formSet: Json): Array<[string, boolean]> {
  return (formSet.forms as Json[]).flatMap((f) =>
    (f.items as Json[]).flatMap((i) =>
      i.kind === 'field' ? [[i.field.id, i.field.disabled] as [string, boolean]] : [],
    ),
  )
}

const SESSION_NOTICE =
  'Your preferences will be saved for current session only. Storing them permanently requires phpMyAdmin configuration storage.'

describe.skipIf(!available)('parity: preferences without pmadb, UserprefsDisallow', () => {
  const S = { user: 'f08_susr' }
  let sinst: PmaInstance
  let spma: PmaClient
  let sbma: Bma
  let sroot: mysql.Connection

  beforeAll(async () => {
    sroot = await mysql.createConnection({ ...ROOT, multipleStatements: true })
    await sroot.query(
      `DROP USER IF EXISTS '${S.user}'@'%'; CREATE USER '${S.user}'@'%' IDENTIFIED BY '${S.user}'`,
    )
    sinst = await startPmaInstance(`$cfg['blowfish_secret'] = 'f08-parity-secret-0123456789abcdef!';
$i = 1;
$cfg['Servers'][$i]['host'] = ${JSON.stringify(ROOT.host)};
$cfg['Servers'][$i]['port'] = ${JSON.stringify(String(ROOT.port))};
$cfg['Servers'][$i]['auth_type'] = 'cookie';
$cfg['Servers'][$i]['pmadb'] = 'f08_no_storage';
$cfg['ZeroConf'] = false;
$cfg['UserprefsDisallow'] = ['TabsMode', 'MaxRows'];`)
    spma = new PmaClient(sinst.url)
    await spma.login(S.user, S.user)
    sbma = testApp(
      testConfig(
        { DataDir: '', ZeroConf: false, UserprefsDisallow: ['TabsMode', 'MaxRows'] },
        { pmadb: 'f08_no_storage' },
      ),
    )
    expect((await sbma.login(S.user, S.user)).status).toBe(200)
  })

  afterAll(async () => {
    await sbma?.close()
    await sinst?.stop()
    await sroot?.query(`DROP USER IF EXISTS '${S.user}'@'%'`)
    await sroot?.end()
  })

  it('[p08-3ef43d] the session-only notice and the disabled rows [p08-8fd8fd]', async () => {
    const html = await spma.getPage('/preferences/main-panel')
    expect(visibleText(html).replace(/\s+\./g, '.')).toContain(SESSION_NOTICE)
    const g = (await sbma.req('GET', '/api/servers/1/preferences/forms/main-panel')).json as Json
    expect(g.hasConfigStorage).toBe(false)
    expect(bmaRows(g.formSet)).toEqual(pmaRows(html))
    expect(bmaRows(g.formSet).filter(([, d]) => d)).toEqual([
      ['MaxRows', true],
      ['TabsMode', true],
    ])
  })

  it('[p08-1383bd] a save is kept for the session: the same form values afterwards', async () => {
    const pp = fieldsOnly(
      serializeForm(findForm(await spma.getPage('/preferences/main-panel'), { cls: 'config-form' })),
    )
    const posted = setPair(setPair(pp, 'TabsMode', 'text'), 'ShowStats', '')
    const noStats = posted.filter(([k]) => k !== 'ShowStats')
    await spma.postPage('/preferences/main-panel', [...noStats, ['submit_save', 'Apply'], ['tab_hash', '']])
    await sbma.req('POST', '/api/servers/1/preferences/forms/main-panel', { values: record(noStats) })
    const after = fieldsOnly(
      serializeForm(findForm(await spma.getPage('/preferences/main-panel'), { cls: 'config-form' })),
    )
    const g = (await sbma.req('GET', '/api/servers/1/preferences/forms/main-panel')).json as Json
    expect(bmaPairs(g.formSet)).toEqual(after)
    expect(after.find(([k]) => k === 'ShowStats')).toBeUndefined()
    // TabsMode is disallowed: stored, but phpMyAdmin keeps rendering icons and text
    const pills = await spma.getPage('/preferences/manage')
    expect(pills).toContain('class="icon ic_b_tblops">&nbsp;Features')
    expect(((await sbma.req('GET', '/api/meta/config-public')).json as Json).TabsMode).toBe('both')
  })
})
