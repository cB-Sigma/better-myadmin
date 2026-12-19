import { describe, expect, it } from 'vitest'
import { applyVariables } from '../src/bookmarks.ts'
import { type MetaSessionState, Metadata } from '../src/metadata.ts'
import { emptyRelationParameters } from '../src/relation-parameters.ts'
import { LocalMetadataStore } from '../src/sqlite-driver.ts'
import { parseTrackingLog } from '../src/tracking.ts'
import { arrayWrite } from '../src/userprefs.ts'

/** Runs `f` and fails when it took longer than `ms`: the inputs below took seconds with the regexes they replace. */
function fast<T>(f: () => T, ms = 1000): T {
  const start = performance.now()
  const out = f()
  expect(performance.now() - start).toBeLessThan(ms)
  return out
}

describe('the user’s stored SQL read in linear time', () => {
  it('a bookmark of many comments with a placeholder and no end', () => {
    const query = '/*[VARIABLE1]'.repeat(2000)
    expect(fast(() => applyVariables(query, { 1: 'x' }))).toBe('/*x'.repeat(2000))
    expect(fast(() => applyVariables('/*'.repeat(50_000), {}))).toBe('/*'.repeat(50_000))
  })

  it('a bookmark unwraps the comments around its placeholders as phpMyAdmin does', () => {
    const reference = (q: string) => q.replace(/\/\*([\s\S]*?\[VARIABLE[0-9]*\][\s\S]*?)\*\//gi, '$1')
    // the reference unwraps; applyVariables then only replaces (no /* left for it to unwrap again)
    for (const q of [
      'SELECT * FROM t /* WHERE a = [VARIABLE1] */',
      '/* a */ x /* [VARIABLE1] */ y */',
      '/* [variable] */ /* [VARIABLE2] */',
      '/* [VARIABLE1] /* [VARIABLE2] */ */',
      '/* no */ /* [VARIABLE1]',
      '/*[VARIABLE]*//*[VARIABLE3]*/',
      '/* [VARIABLE1 */ [VARIABLE2] */',
    ])
      expect(applyVariables(q, {}), q).toBe(
        applyVariables(reference(q).split('/*').join('\u0001'), {}).split('\u0001').join('/*'),
      )
  })

  it('a tracking log entry with a long run of line breaks inside its statement', () => {
    const statement = `\nSELECT 1${'\n'.repeat(100_000)}x`
    const [entry] = fast(() => parseTrackingLog(`# log 2024-01-01 00:00:00 root${statement} \n\0`))
    expect(entry?.statement).toBe(statement)
  })
})

describe('names from a request reach no prototype', () => {
  it('a preference path of __proto__ or constructor', () => {
    const cfg: Record<string, unknown> = {}
    arrayWrite('__proto__/polluted', cfg, 'yes')
    arrayWrite('constructor/prototype/polluted', cfg, 'yes')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.keys(cfg)).toEqual(['__proto__', 'constructor'])
    expect(JSON.parse(JSON.stringify(cfg))).toEqual(
      JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}'),
    )
    arrayWrite('Server/hide_db', cfg, 'x')
    expect(cfg.Server).toEqual({ hide_db: 'x' })
  })

  it('the UI preferences of a table in a database named __proto__', async () => {
    const store = new LocalMetadataStore(':memory:')
    const state: MetaSessionState = {}
    const m = new Metadata({
      control: null,
      relationParameters: emptyRelationParameters(),
      local: store.driver(1),
      settings: {
        AllowSharedBookmarks: true,
        QueryHistoryDB: true,
        QueryHistoryMax: 2,
        MaxCharactersInDisplayedSQL: 1000,
        NumRecentTables: 10,
        NumFavoriteTables: 10,
        MaxTableUiprefs: 10,
        DisableIS: false,
      },
      serverIndex: 1,
      user: 'alice',
      state,
      sqlHistory: [],
      tableExists: async () => true,
    })
    const info = { isView: async () => false, createTime: async () => 'c', columns: async () => ['id'] }
    await m.uiPrefs('__proto__', 'polluted', info).setUiProp('sorted_col', '`id` ASC')
    await m.uiPrefs('db', 'constructor', info).setUiProp('sorted_col', '`id` DESC')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.keys(state.tableUiPrefs?.['1'] ?? {})).toEqual(['__proto__', 'db'])
    expect(await m.uiPrefs('__proto__', 'polluted', info).getUiProp('sorted_col')).toBe('`id` ASC')
    // nothing is read from a prototype: a table named toString has no preferences of its own
    expect(await m.uiPrefs('db', 'toString', info).getUiProp('sorted_col')).toBe(false)
    store.close()
  })
})
