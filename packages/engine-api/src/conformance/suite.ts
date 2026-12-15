import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CAPABILITIES, type CapabilitySet, parseCapabilities } from '../capabilities.ts'
import { CAPABILITY_PORT } from '../capability-ports.ts'
import { type Cell, isCell } from '../cell.ts'
import type { Change, ChangeSet, RecordId } from '../change.ts'
import { descriptorIssues, searchKindsOf } from '../descriptor.ts'
import { isEngineError } from '../errors.ts'
import { FEATURE_KEYS, type FeatureKey, type PlanNode } from '../features.ts'
import type { Filter } from '../filter.ts'
import {
  ACCOUNT_ATTRIBUTES,
  type ApplyResult,
  type BrowsePage,
  type BrowseRequest,
  IDENTITY_KINDS,
  type RecordData,
  TYPE_EDITORS,
  type TreeNode,
  type TypeInfo,
} from '../model.ts'
import type { Scope, Session } from '../ports.ts'
import { REPRESENTATIONS, type ResultItem } from '../query.ts'
import {
  type ObjectRef,
  parseRefKey,
  refChild,
  refEquals,
  refKey,
  refParent,
  refShapeError,
  serverRef,
} from '../ref.ts'
import {
  ASTRAL_VALUE,
  CONFORMANCE_FIXTURE,
  type ConformanceTarget,
  type FixtureContainer,
  HOSTILE_CONTAINER,
  HOSTILE_FIELD,
  HOSTILE_VALUE,
  ITEM_COUNT,
  LONG_NOTE,
  type LoadedFixture,
  NEAR_TWINS,
  type TypedFixture,
} from './fixture.ts'

/**
 * The conformance suite of the engine boundary (docs/architecture/18-multi-engine.md#testing). It
 * names no engine: what it expects of a connection comes from the capabilities the engine declares
 * for it. With a capability the feature must work; without it the request must be refused cleanly,
 * so an absent capability is tested too and a declared one cannot be skipped.
 *
 * An engine package calls `engineConformance` from one test file of its database-backed tests and
 * hands it a `ConformanceTarget`: the engine, a login, and a loader for the neutral fixture.
 */

const fixtureContainer = (name: string): FixtureContainer => {
  const c = CONFORMANCE_FIXTURE.containers.find((x) => x.name === name)
  if (c === undefined) throw new Error(`No fixture container "${name}"`)
  return c
}

/** Why a value is not plain JSON; null when it is (what crosses a process boundary unchanged). */
export function notPlainJson(value: unknown, path = '$'): string | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${path} is not a finite number`
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const issue = notPlainJson(item, `${path}[${i}]`)
      if (issue !== null) return issue
    }
    return null
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown
    if (proto !== Object.prototype && proto !== null) return `${path} is an instance of a class`
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const issue = notPlainJson(v, `${path}.${k}`)
      if (issue !== null) return issue
    }
    return null
  }
  return `${path} is ${typeof value}`
}

const plain = (value: unknown): void => expect(notPlainJson(value)).toBeNull()

/** Whether a tree lists a reference. */
const lists = (nodes: readonly TreeNode[], r: ObjectRef) => nodes.some((n) => refEquals(n.ref, r))

async function collect(items: AsyncIterable<ResultItem>): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of items) out.push(item)
  return out
}

export interface ConformanceOptions {
  /**
   * Tests this engine is known to fail, by title, each with what the engine does instead. Such a
   * test must fail: once the engine is put right it turns red until its entry is removed, so the
   * list cannot outlive the faults it names.
   */
  violations?: Readonly<Record<string, string>>
}

export function engineConformance(
  name: string,
  setup: () => Promise<ConformanceTarget>,
  opts: ConformanceOptions = {},
): void {
  const violations = opts.violations ?? {}
  const titles = new Set<string>()
  const check = (title: string, fn: () => void | Promise<void>, timeout?: number): void => {
    titles.add(title)
    if (violations[title] === undefined) it(title, fn, timeout)
    else it.fails(`${title} [known violation: ${violations[title]}]`, fn, timeout)
  }

  describe(`engine conformance: ${name}`, () => {
    let target: ConformanceTarget
    let loaded: LoadedFixture
    let caps: CapabilitySet
    let scope: Scope

    const engine = () => target.engine
    const ref = (container: string): ObjectRef => {
      const r = loaded.containers[container]
      if (r === undefined) throw new Error(`The loader did not place "${container}"`)
      return r
    }
    const session = () => engine().connector.open(target.request(scope))
    async function using<T>(fn: (s: Session) => Promise<T>): Promise<T> {
      const s = await session()
      try {
        return await fn(s)
      } finally {
        s.release()
      }
    }
    /** The kind of error a failed request ended with, thrown or reported; null when it did not fail. */
    async function failure(fn: () => Promise<ApplyResult | unknown>): Promise<string | null> {
      let result: unknown
      try {
        result = await fn()
      } catch (e) {
        const error = engine().connector.normaliseError(e)
        // an error the connector cannot put in neutral form is a fault of the engine, not a refusal
        expect(error, `not a neutral error: ${String(e)}`).not.toBeNull()
        return error?.kind ?? 'other'
      }
      const results = (result as Partial<ApplyResult> | null)?.results
      const failed = Array.isArray(results) ? results.find((r) => r.error !== undefined) : undefined
      if (failed?.error === undefined) return null
      expect(isEngineError(failed.error)).toBe(true)
      return failed.error.kind
    }

    const page = (offset: number, limit: number): BrowseRequest['page'] => ({ offset, limit })
    /** Every record of a browse request, page by page. */
    async function all(
      s: Session,
      req: Omit<BrowseRequest, 'page'>,
      size = 7,
    ): Promise<{ records: RecordData[]; pages: BrowsePage[] }> {
      const records: RecordData[] = []
      const pages: BrowsePage[] = []
      if (caps.has('paging.offset')) {
        for (let offset = 0; offset < 10_000; offset += size) {
          const p = await engine().data.browse(s, { ...req, page: page(offset, size) })
          pages.push(p)
          records.push(...p.records)
          if (p.records.length < size) break
        }
      } else {
        let after: string | null = null
        for (let n = 0; n < 2000; n++) {
          const p: BrowsePage = await engine().data.browse(s, { ...req, page: { after, limit: size } })
          pages.push(p)
          records.push(...p.records)
          after = p.next
          if (after === null) break
        }
      }
      return { records, pages }
    }
    const browseAll = async (s: Session, container: string, filter: Filter | null = null) =>
      (await all(s, { container: ref(container), filter, sort: [] }, 50)).records
    const cells = (r: RecordData): Cell[] => {
      expect(Array.isArray(r.values)).toBe(true)
      return r.values as Cell[]
    }
    /** The record of `items` with this id value. */
    async function item(s: Session, id: string): Promise<RecordData> {
      const p = await engine().data.browse(s, {
        container: ref('items'),
        filter: { field: ['id'], op: 'eq', value: id },
        sort: [],
        page: caps.has('paging.offset') ? page(0, 5) : { after: null, limit: 5 },
      })
      expect(p.records).toHaveLength(1)
      return p.records[0] as RecordData
    }
    const idOf = (r: RecordData): RecordId => {
      expect(r.id).not.toBeNull()
      return r.id as RecordId
    }
    const change = (container: string, ...changes: Change[]): ChangeSet => ({
      container: ref(container),
      changes,
    })
    const exactCount = async (s: Session, container: string, filter: Filter | null = null) =>
      (await engine().data.count(s, { container: ref(container), filter, mode: 'exact' })).value

    beforeAll(async () => {
      target = await setup()
      loaded = await target.load(CONFORMANCE_FIXTURE)
      scope = { level: 'namespace', path: loaded.namespace.path }
      caps = await using((s) => engine().capabilities(s))
    }, 120_000)

    afterAll(async () => {
      if (target === undefined) return
      await target.unload().catch(() => {})
      await engine().connector.closeAll()
    }, 120_000)

    // ── The engine object ──────────────────────────────────────────────────────────────────────

    describe('engine object and capabilities', () => {
      check('has a valid descriptor and answers every feature key with a port or null', () => {
        const e = engine()
        expect(descriptorIssues(e.descriptor)).toEqual([])
        expect(e.id).toBe(e.descriptor.id)
        for (const key of FEATURE_KEYS) {
          const port = e.feature(key)
          expect(port === null || typeof port === 'object').toBe(true)
        }
        expect(() => e.feature('no-such-port' as FeatureKey)).toThrow()
        expect(e.descriptor.languages.map((l) => l.id)).toContain(target.native.language)
      })

      check('declares only capabilities of the vocabulary, each with its feature port behind it', () => {
        const keys = caps.toJSON()
        expect(parseCapabilities(keys).toJSON()).toEqual(keys)
        for (const key of keys) {
          expect(CAPABILITIES).toContain(key)
          const port = CAPABILITY_PORT[key]
          if (port !== undefined) {
            expect(engine().feature(port), `"${key}" is on without the ${port} port`).not.toBeNull()
          }
        }
        for (const key of engine().descriptor.staticCapabilities) expect(CAPABILITIES).toContain(key)
      })

      check('has the optional members of a port exactly when their capability is on', () => {
        const language = engine().feature('sqlLanguage')
        if (language !== null) {
          expect(typeof language.format === 'function').toBe(caps.has('query.format'))
          expect(typeof language.lint === 'function').toBe(caps.has('query.lint'))
        } else {
          expect(caps.any('query.sql', 'query.format', 'query.lint')).toBe(false)
        }
        const activity = engine().feature('activity')
        if (activity !== null && caps.has('activity')) {
          expect(typeof activity.cancel === 'function').toBe(caps.has('activity.cancel'))
          expect(typeof activity.terminate === 'function').toBe(caps.has('activity.terminate'))
        }
        const settings = engine().feature('settings')
        if (settings !== null && caps.has('settings')) {
          expect(typeof settings.set === 'function').toBe(caps.has('settings.write'))
        }
        const status = engine().feature('status')
        if (status !== null && caps.has('status') && typeof status.advise === 'function') {
          expect(caps.has('status.advisor')).toBe(true)
        }
        const dump = engine().feature('nativeDump')
        if (dump !== null) {
          // a member behind a capability that is on is there (revision 6: `exportFile`)
          if (caps.has('export.file')) expect(typeof dump.exportFile).toBe('function')
          if (caps.has('export.bulk')) expect(typeof dump.bulkExport).toBe('function')
          if (caps.has('import.bulk')) expect(typeof dump.bulkImport).toBe('function')
        } else {
          expect(caps.any('export.nativeDump', 'import.nativeDump', 'export.file')).toBe(false)
        }
        const ddl = engine().feature('ddl')
        if (ddl !== null) {
          const copies = [ddl.copyOptions, ddl.copyScript, ddl.copy].map((m) => typeof m === 'function')
          expect(copies).toEqual(Array(3).fill(caps.has('structure.duplicate')))
          const empties = [ddl.emptyScript, ddl.empty].map((m) => typeof m === 'function')
          expect(empties).toEqual(Array(2).fill(caps.has('structure.empty')))
          // only an engine whose connection is to one database has another to reach into
          if (ddl.copiesBetweenDatabases === true) {
            expect(caps.has('structure.duplicate')).toBe(true)
            expect(engine().descriptor.namespaces[0]).toBe('database')
            expect(engine().descriptor.namespaces.length).toBeGreaterThan(1)
          }
        }
      })

      check('agrees with its descriptor about namespaces, paging and counting', () => {
        expect(caps.has('schemas')).toBe(engine().descriptor.namespaces.includes('schema'))
        expect(caps.any('paging.offset', 'paging.cursor')).toBe(true)
        expect(caps.any('count.exact', 'count.estimate')).toBe(true)
        expect(refShapeError(loaded.namespace, engine().descriptor.namespaces)).toBeNull()
        expect(loaded.namespace.path).toHaveLength(engine().descriptor.namespaces.length)
        if (caps.has('edit.keyless') || caps.has('edit.unset') || caps.has('edit.replace')) {
          expect(caps.has('edit.rows')).toBe(true)
        }
        const data = engine().data
        const replaces = [data.replacePreview, data.replaceText].map((m) => typeof m === 'function')
        expect(replaces[0]).toBe(replaces[1])
        if (caps.has('edit.findReplace')) expect(replaces[0] && caps.has('edit.rows')).toBe(true)
        if (caps.has('edit.findReplaceRegex')) expect(caps.has('edit.findReplace')).toBe(true)
      })

      check('describes a session in plain data', async () => {
        await using(async (s) => {
          const req = target.request(scope)
          expect(s.server.index).toBe(req.server.index)
          expect(s.server.engine).toBe(engine().id)
          expect(s.scope).toEqual(scope)
          expect(s.identity.flavor).not.toBe('')
          expect(s.identity.version).not.toBe('')
          expect(s.identity.versionInt).toBeGreaterThan(0)
          plain(s.identity)
          plain(s.target)
          plain(s.settings)
          for (const v of Object.values(s.settings)) expect(typeof v).toBe('string')
          if (caps.has('query.transactionStatus')) expect(s.transaction).not.toBeNull()
          else expect(s.transaction).toBeNull()
        })
      })

      check(
        'probes the server identity and refuses wrong credentials as an authentication error',
        async () => {
          const req = target.request(scope)
          const identity = await engine().connector.probe(req.server, req.creds)
          plain(identity)
          expect(identity.versionInt).toBeGreaterThan(0)
          if (engine().descriptor.authentication === 'none') {
            // no accounts: there is nothing to refuse, and what is given as credentials is not read
            expect(target.wrongCredentials).toBeUndefined()
            expect(engine().descriptor.rootAccounts ?? []).toEqual([])
            const other = await engine().connector.probe(req.server, { user: 'anyone', password: 'x' })
            expect(other).toEqual(identity)
            return
          }
          const wrong = target.wrongCredentials
          if (wrong === undefined) throw new Error('The target has no credentials the server refuses')
          let thrown: unknown = null
          await engine()
            .connector.probe(req.server, wrong)
            .catch((e: unknown) => {
              thrown = e
            })
          expect(thrown).not.toBeNull()
          expect(engine().connector.normaliseError(thrown)?.kind).toBe('auth')
        },
      )
    })

    // ── Status ─────────────────────────────────────────────────────────────────────────────────

    describe('status', () => {
      check('charts values of the snapshot, and advises in plain findings', async () => {
        const status = engine().feature('status')
        if (status === null || !caps.has('status')) return
        await using(async (s) => {
          const snap = await status.snapshot(s)
          plain(snap)
          const charts = status.charts?.(s) ?? []
          plain(charts)
          expect(new Set(charts.map((c) => c.id)).size).toBe(charts.length)
          for (const c of charts) {
            expect(c.series.length).toBeGreaterThan(0)
            for (const series of c.series) {
              expect(series.kind === 'ratio').toBe(series.of !== undefined)
            }
          }
          // most of what the charts draw is in a snapshot (an area the server lacks draws nothing)
          const keys = charts.flatMap((c) => c.series.map((x) => x.key))
          if (keys.length > 0) {
            const found = keys.filter((k) => snap.values[k] !== undefined)
            expect(found.length * 2).toBeGreaterThanOrEqual(keys.length)
          }
          if (status.advise !== undefined && caps.has('status.advisor')) {
            const findings = await status.advise(s)
            plain(findings)
            const order = { critical: 0, warning: 1, info: 2 }
            const ranks = findings.map((f) => order[f.severity])
            expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
            for (const f of findings) {
              expect(f.id).toMatch(/^[a-z0-9-]+$/)
              expect(f.justification).not.toBe('')
              expect(f.recommendation).not.toBe('')
            }
          }
        })
      })
    })

    // ── Settings ───────────────────────────────────────────────────────────────────────────────

    describe('settings', () => {
      check('lists its settings in plain data on a connection to a database', async () => {
        const settings = engine().feature('settings')
        if (settings === null || !caps.has('settings')) return
        // revision 6: settings of the server or of each database; both are read inside a database
        expect([undefined, 'server', 'database']).toContain(settings.level)
        await using(async (s) => {
          const rows = await settings.list(s)
          plain(rows)
          expect(new Set(rows.map((r) => r.name)).size).toBe(rows.length)
          for (const r of rows) expect(typeof r.editable).toBe('boolean')
        })
      })
    })

    // ── Transfer ───────────────────────────────────────────────────────────────────────────────

    describe('transfer', () => {
      const dedicated = async <T>(fn: (s: Session) => Promise<T>): Promise<T> => {
        const s = await engine().connector.openDedicated(target.request(scope))
        try {
          return await fn(s)
        } finally {
          s.release()
        }
      }
      const sink = () => {
        const pieces: Uint8Array[] = []
        const encoder = new TextEncoder()
        return {
          pieces,
          out: {
            write: async (c: string | Uint8Array) =>
              void pieces.push(typeof c === 'string' ? encoder.encode(c) : c),
          },
          text: () => new TextDecoder().decode(Buffer.concat(pieces)),
        }
      }

      check('dumps the namespace as a script that names its containers', async () => {
        const dump = engine().feature('nativeDump')
        if (dump === null || !caps.has('export.nativeDump')) return
        await dedicated(async (s) => {
          for (const o of dump.exportOptions(s)) plain(o)
          const out = sink()
          await dump.export(s, { objects: [], options: {} }, out.out)
          const name = ref('items').path.at(-1)?.name ?? ''
          expect(out.text()).toContain(name)
        })
      })

      check('writes the records of a container in a bulk format of its own', async () => {
        const dump = engine().feature('nativeDump')
        if (dump?.bulkExport === undefined || !caps.has('export.bulk')) return
        await dedicated(async (s) => {
          const format = (dump.bulkFormats?.(s) ?? []).find(
            (f) => f.exportOnly !== true && f.needs === undefined,
          )
          if (format === undefined) return
          const out = sink()
          await dump.bulkExport!(s, { source: { container: ref('items') }, format: format.id }, out.out)
          expect(out.text().length).toBeGreaterThan(0)
        })
      })

      check('reads back the records it writes in its bulk format, into a copy of the container', async () => {
        const dump = engine().feature('nativeDump')
        const ddl = engine().feature('ddl')
        if (dump?.bulkExport === undefined || dump.bulkImport === undefined) return
        if (!caps.has('export.bulk') || !caps.has('import.bulk') || !caps.has('structure.duplicate')) return
        if (ddl?.copy === undefined) return
        const source = ref('items')
        const parent = refParent(source)
        const kind = source.path.at(-1)?.kind ?? ''
        if (parent === null) throw new Error('A container placed at the server')
        const copy = refChild(parent, kind, `items_bulk_${Date.now() % 1_000_000}`)
        await dedicated(async (s) => {
          const format = (dump.bulkFormats?.(s) ?? []).find(
            (f) => f.exportOnly !== true && f.needs === undefined,
          )
          if (format === undefined) return
          const count = async (r: ObjectRef) =>
            (await engine().data.count(s, { container: r, filter: null, mode: 'exact' })).value
          try {
            await ddl.copy!(s, { source, target: copy, content: 'structure' })
            const out = sink()
            await dump.bulkExport!(s, { source: { container: source }, format: format.id }, out.out)
            const bytes = Buffer.concat(out.pieces)
            const input = (async function* () {
              yield new Uint8Array(bytes)
            })()
            const stored = await dump.bulkImport!(s, input, { container: copy, format: format.id })
            expect(typeof stored === 'number' ? stored : stored.records).toBe(ITEM_COUNT)
            expect(await count(copy)).toBe(ITEM_COUNT)
          } finally {
            const before = await ddl.properties(s, copy).catch(() => null)
            if (before !== null) await ddl.apply(s, { ref: copy, before, after: null }).catch(() => {})
          }
        })
      })

      check('copies the database as its own file, or has no such copy', async () => {
        const dump = engine().feature('nativeDump')
        if (!caps.has('export.file')) {
          expect(caps.has('export.file') && typeof dump?.exportFile === 'function').toBe(false)
          return
        }
        await dedicated(async (s) => {
          const out = sink()
          await dump!.exportFile!(s, out.out)
          expect(out.pieces.reduce((n, p) => n + p.byteLength, 0)).toBeGreaterThan(0)
          // the session is still usable: the copy leaves no transaction open
          expect(s.transaction === 'open').toBe(false)
        })
      })
    })

    // ── Accounts ───────────────────────────────────────────────────────────────────────────────

    describe('accounts', () => {
      check(
        'names its account attributes and grantees as plain data, and masks passwords in previews',
        async () => {
          const accounts = engine().feature('accounts')
          if (accounts === null || !caps.has('accounts')) return
          // revision 6: the attributes are those of the pages' role model
          for (const a of accounts.attributes ?? []) expect(ACCOUNT_ATTRIBUTES).toContain(a)
          await using(async (s) => {
            const list = await accounts.list(s)
            plain(list)
            for (const a of list) expect(typeof a.name).toBe('string')
            if (accounts.grantees !== undefined) {
              const grantees = await accounts.grantees(s)
              plain(grantees)
              expect(new Set(grantees).size).toBe(grantees.length)
              for (const g of grantees) expect(typeof g).toBe('string')
            }
            const may = (await accounts.changeKindsFor?.(s)) ?? accounts.changeKinds ?? []
            for (const k of may) expect(accounts.changeKinds ?? []).toContain(k)
            const attributes = accounts.attributes ?? ACCOUNT_ATTRIBUTES
            if (
              accounts.previewChange !== undefined &&
              may.includes('create-role') &&
              attributes.includes('password')
            ) {
              const secret = 'Conformance-Secret-4711!'
              const preview = await accounts.previewChange(s, {
                kind: 'create-role',
                role: { name: 'bma_conformance_masked', login: true, password: secret },
              })
              plain(preview)
              expect(preview.length).toBeGreaterThan(0)
              for (const q of preview) expect(q.text).not.toContain(secret)
            }
            const target = accounts.targetOf?.(loaded.namespace) ?? null
            if (accounts.privileges !== undefined && target !== null) {
              const report = await accounts.privileges(s, target)
              plain(report)
              expect(typeof (report.deny ?? false)).toBe('boolean')
            }
          })
        },
      )
    })

    // ── Jobs ───────────────────────────────────────────────────────────────────────────────────

    describe('jobs', () => {
      check('lists its jobs and their runs as plain data, with the model its pages edit', async () => {
        const jobs = engine().feature('jobs')
        if (jobs === null || !caps.has('jobs')) return
        // revision 6: one command on one schedule (pg_cron) or steps and schedules (SQL Server Agent)
        expect(['command', 'steps']).toContain(jobs.model ?? 'command')
        if (jobs.model === 'steps') expect(jobs.detail).toBeDefined()
        await using(async (s) => {
          const list = await jobs.list(s)
          plain(list)
          const runs = await jobs.runs(s, { job: null, offset: 0, limit: 5 })
          plain(runs)
          expect(runs.runs.length).toBeLessThanOrEqual(5)
          if (jobs.notice !== undefined) {
            const notice = await jobs.notice(s)
            expect(notice === null || typeof notice === 'string').toBe(true)
          }
          const first = list[0]
          if (first !== undefined && jobs.detail !== undefined) {
            const d = await jobs.detail(s, first.id)
            plain(d)
            expect(d.job.id).toBe(first.id)
          }
        })
      })
    })

    // ── Copies ─────────────────────────────────────────────────────────────────────────────────

    describe('copies', () => {
      check('copies a record container with its records, or its structure only', async () => {
        if (!caps.has('structure.duplicate')) return
        const ddl = engine().feature('ddl')
        if (ddl?.copy === undefined || ddl.copyScript === undefined || ddl.copyOptions === undefined) {
          throw new Error('structure.duplicate without the copy members of the ddl port')
        }
        const source = ref('items')
        const kind = source.path[source.path.length - 1]?.kind ?? ''
        const parent = refParent(source)
        if (parent === null) throw new Error('A container placed at the server')
        const stamp = String(Date.now() % 1_000_000)
        const full = refChild(parent, kind, `items_copy_${stamp}`)
        const empty = refChild(parent, kind, `items_shape_${stamp}`)
        await using(async (s) => {
          for (const o of await ddl.copyOptions!(s, source)) plain(o)
          const script = await ddl.copyScript!(s, { source, target: full, content: 'structure_and_data' })
          expect(script.length).toBeGreaterThan(0)
          // the script is only words: nothing exists until the copy runs
          expect(await failure(() => engine().catalog.describe(s, full))).toBe('not-found')
          try {
            await ddl.copy!(s, { source, target: full, content: 'structure_and_data' })
            await ddl.copy!(s, { source, target: empty, content: 'structure' })
            const d = await engine().catalog.describe(s, full)
            const fields = (await engine().catalog.describe(s, source)).fields.map((f) => f.path.join('.'))
            expect(d.fields.map((f) => f.path.join('.'))).toEqual(fields)
            const count = async (r: ObjectRef) =>
              (await engine().data.count(s, { container: r, filter: null, mode: 'exact' })).value
            expect(await count(full)).toBe(ITEM_COUNT)
            expect(await count(empty)).toBe(0)
            // records only, into the container that is there
            await ddl.copy!(s, { source, target: empty, content: 'data' })
            expect(await count(empty)).toBe(ITEM_COUNT)
            // a copy onto a name that is taken is refused, not merged
            expect(
              await failure(() => ddl.copy!(s, { source, target: full, content: 'structure' })),
            ).not.toBeNull()
          } finally {
            for (const r of [full, empty]) {
              const before = await ddl.properties(s, r).catch(() => null)
              if (before !== null) await ddl.apply(s, { ref: r, before, after: null }).catch(() => {})
            }
          }
        })
      })
    })

    describe('copies into another database, and emptying', () => {
      check('copies a record container into another database by itself, where it says it does', async () => {
        const ddl = engine().feature('ddl')
        if (ddl?.copiesBetweenDatabases !== true) return
        const other = loaded.otherDatabase
        expect(other, 'the loader gives a second database for `copiesBetweenDatabases`').toBeDefined()
        if (other === undefined || ddl.copy === undefined || ddl.copyScript === undefined) return
        const source = ref('items')
        const kind = source.path[source.path.length - 1]?.kind ?? ''
        // the same way down from the other database: every namespace below it by the name it has here
        const made: ObjectRef = {
          server: source.server,
          path: [
            ...other.path,
            ...source.path.slice(1, -1),
            { kind, name: `items_far_${Date.now() % 1_000_000}` },
          ],
        }
        const copy = { source, target: made, content: 'structure_and_data' as const }
        const there = async <T>(fn: (s: Session) => Promise<T>): Promise<T> => {
          const s = await engine().connector.open(target.request({ level: 'namespace', path: other.path }))
          try {
            return await fn(s)
          } finally {
            s.release()
          }
        }
        await using(async (s) => {
          const script = await ddl.copyScript!(s, copy)
          plain(script)
          expect(script.length).toBeGreaterThan(0)
        })
        expect(await there((s) => failure(() => engine().catalog.describe(s, made)))).toBe('not-found')
        try {
          await using((s) => ddl.copy!(s, copy))
          await there(async (s) => {
            const fields = (await engine().catalog.describe(s, made)).fields.map((f) => f.path.join('.'))
            expect(fields).toEqual(fixtureContainer('items').fields.map((f) => f.name))
            expect(
              (await engine().data.count(s, { container: made, filter: null, mode: 'exact' })).value,
            ).toBe(ITEM_COUNT)
          })
          // the session of the source is as it was: it reaches what a new session of its database
          // reaches (SQLite's attached file is gone again; SQL Server names any database anyway)
          const fresh = await engine()
            .connector.openDedicated(target.request(scope))
            .then(async (s) => {
              try {
                return await failure(() => engine().catalog.describe(s, made))
              } finally {
                s.release()
              }
            })
          await using(async (s) => {
            expect(await failure(() => engine().catalog.describe(s, made))).toBe(fresh)
            expect(
              (await engine().data.count(s, { container: source, filter: null, mode: 'exact' })).value,
            ).toBe(ITEM_COUNT)
          })
        } finally {
          await there(async (s) => {
            const before = await ddl.properties(s, made).catch(() => null)
            if (before !== null) await ddl.apply(s, { ref: made, before, after: null }).catch(() => {})
          })
        }
      })

      check(
        'empties a record container: the statements first, then every record and nothing else',
        async () => {
          if (!caps.has('structure.empty')) return
          const ddl = engine().feature('ddl')
          if (ddl?.empty === undefined || ddl.emptyScript === undefined) {
            throw new Error('structure.empty without the empty members of the ddl port')
          }
          // tried on a copy, where the engine can make one
          if (!caps.has('structure.duplicate') || ddl.copy === undefined) return
          const source = ref('items')
          const kind = source.path[source.path.length - 1]?.kind ?? ''
          const parent = refParent(source)
          if (parent === null) throw new Error('A container placed at the server')
          const copy = refChild(parent, kind, `items_empty_${Date.now() % 1_000_000}`)
          await using(async (s) => {
            const count = async (r: ObjectRef) =>
              (await engine().data.count(s, { container: r, filter: null, mode: 'exact' })).value
            try {
              await ddl.copy!(s, { source, target: copy, content: 'structure_and_data' })
              const script = await ddl.emptyScript!(s, copy)
              plain(script)
              expect(script.length).toBeGreaterThan(0)
              // the script is only words
              expect(await count(copy)).toBe(ITEM_COUNT)
              const ran = await ddl.empty!(s, copy)
              expect(ran).toEqual(script)
              expect(await count(copy)).toBe(0)
              const fields = (await engine().catalog.describe(s, source)).fields.map((f) => f.path.join('.'))
              expect((await engine().catalog.describe(s, copy)).fields.map((f) => f.path.join('.'))).toEqual(
                fields,
              )
              expect(await count(source)).toBe(ITEM_COUNT)
              // what is no record container has nothing to empty
              expect(await failure(() => ddl.empty!(s, parent))).not.toBeNull()
            } finally {
              const before = await ddl.properties(s, copy).catch(() => null)
              if (before !== null) await ddl.apply(s, { ref: copy, before, after: null }).catch(() => {})
            }
          })
        },
      )
    })

    // ── Normalization ──────────────────────────────────────────────────────────────────────────

    describe('normalization', () => {
      check('finds the key, writes the statements of a step, and runs one all or nothing', async () => {
        if (!caps.has('structure.normalize')) return
        const norm = engine().feature('normalization')
        const ddl = engine().feature('ddl')
        if (norm === null) throw new Error('structure.normalize without the normalization port')
        const source = ref('items')
        const parent = refParent(source)
        const kind = source.path[source.path.length - 1]?.kind ?? ''
        if (parent === null) throw new Error('A container placed at the server')
        const stamp = String(Date.now() % 1_000_000)
        await using(async (s) => {
          expect(await norm.primaryKey(s, source)).toEqual(['id'])
          // a key of one field has no part
          const partial = await norm.partialDependencies(s, source)
          plain(partial)
          expect(partial).toEqual([])
          const target = `items_qty_${stamp}`
          const step = { kind: 'split' as const, container: source, key: ['id'], dependents: ['qty'], target }
          const script = await norm.script(s, step)
          plain(script)
          expect(script.length).toBeGreaterThan(0)
          expect(await failure(() => engine().catalog.describe(s, refChild(parent, kind, target)))).toBe(
            'not-found',
          )
          // running a step is tried on a copy, where the engine can make one
          if (!caps.has('structure.duplicate') || ddl?.copy === undefined || ddl.properties === undefined)
            return
          const copy = refChild(parent, kind, `items_norm_${stamp}`)
          const made = refChild(parent, kind, `${target}_copy`)
          try {
            await ddl.copy(s, { source, target: copy, content: 'structure_and_data' })
            const fieldsOf = async (r: ObjectRef) =>
              (await engine().catalog.describe(s, r)).fields.map((f) => f.path.join('.'))
            // a key with a null in it cannot key the new container: nothing changes
            expect(
              await failure(() =>
                norm.apply(s, { ...step, container: copy, key: ['name'], target: `${target}_copy` }),
              ),
            ).not.toBeNull()
            expect(await failure(() => engine().catalog.describe(s, made))).toBe('not-found')
            expect(await fieldsOf(copy)).toContain('qty')
            const ran = await norm.apply(s, { ...step, container: copy, target: `${target}_copy` })
            expect(ran.length).toBeGreaterThan(0)
            expect(await fieldsOf(copy)).not.toContain('qty')
            expect(await fieldsOf(made)).toEqual(['id', 'qty'])
            expect(await norm.primaryKey(s, made)).toEqual(['id'])
            expect(
              (await engine().data.count(s, { container: made, filter: null, mode: 'exact' })).value,
            ).toBe(ITEM_COUNT)
          } finally {
            for (const r of [copy, made]) {
              const before = await ddl.properties(s, r).catch(() => null)
              if (before !== null) await ddl.apply(s, { ref: r, before, after: null }).catch(() => {})
            }
          }
        })
      })
    })

    // ── Find and replace ───────────────────────────────────────────────────────────────────────

    describe('find and replace', () => {
      check('previews and replaces text in one field, literally or by a regular expression', async () => {
        if (!caps.has('edit.findReplace')) return
        const data = engine().data
        if (data.replacePreview === undefined || data.replaceText === undefined) {
          throw new Error('edit.findReplace without the replace members of the data port')
        }
        const req = (find: string, replaceWith: string, regex = false) => ({
          container: ref('items'),
          field: ['name'],
          find,
          replaceWith,
          regex,
        })
        await using(async (s) => {
          const preview = await data.replacePreview!(s, req('item-05', 'changed'))
          plain(preview)
          expect(preview).toEqual([{ original: 'item-05', replaced: 'changed', count: 1 }])
          // the text is matched as it is: a wildcard of the engine's pattern language is a character
          expect(await data.replacePreview!(s, req('_', 'x'))).toEqual([])
          expect(await data.replacePreview!(s, req('%', 'x'))).toEqual([])
          if (caps.has('edit.findReplaceRegex')) {
            const regex = await data.replacePreview!(s, req('item-0[12]$', 'x', true))
            expect(regex.map((r) => [r.original, r.replaced])).toEqual([
              ['item-01', 'x'],
              ['item-02', 'x'],
            ])
          } else {
            // an engine without regular expressions says so instead of matching the pattern as text
            expect(await failure(() => data.replacePreview!(s, req('item-0[12]$', 'x', true)))).not.toBeNull()
            expect(await failure(() => data.replaceText!(s, req('item-0[12]$', 'x', true)))).not.toBeNull()
          }
          try {
            const done = await data.replaceText!(s, req('item-05', 'changed'))
            plain(done)
            expect(done.affected).toBe(1)
            expect(done.executed.length).toBeGreaterThan(0)
            expect(cells(await item(s, '5'))[1]).toBe('changed')
            expect((await data.replaceText!(s, req('no such text', 'x'))).affected).toBe(0)
          } finally {
            await data.replaceText!(s, req('changed', 'item-05'))
          }
          expect(cells(await item(s, '5'))[1]).toBe('item-05')
        })
      })
    })

    // ── Catalogue ──────────────────────────────────────────────────────────────────────────────

    describe('catalogue', () => {
      const list = { pos: 0, limit: 500 }

      check('lists the way from the server down to the fixture, one level at a time', async () => {
        await using(async (s) => {
          let parent: ObjectRef | null = null
          for (let depth = 1; depth <= loaded.namespace.path.length; depth++) {
            const expected: ObjectRef = {
              server: loaded.namespace.server,
              path: loaded.namespace.path.slice(0, depth),
            }
            const leaf = expected.path[depth - 1] as { kind: string; name: string }
            const nodes: TreeNode[] = await engine().catalog.children(s, parent, {
              ...list,
              search: leaf.name,
            })
            plain(nodes)
            const found = nodes.find((n) => refEquals(n.ref, expected))
            expect(found, `no ${leaf.kind} "${leaf.name}" among the children`).toBeDefined()
            expect(found?.kind).toBe(leaf.kind)
            expect(found?.label).toBe(leaf.name)
            expect(found?.hasChildren).toBe(true)
            parent = expected
          }
        })
      })

      check(
        'lists the containers of the fixture with their exact names, in pages that fit together',
        async () => {
          await using(async (s) => {
            const nodes = await engine().catalog.children(s, loaded.namespace, list)
            plain(nodes)
            for (const c of CONFORMANCE_FIXTURE.containers) {
              const found = nodes.find((n) => refEquals(n.ref, ref(c.name)))
              expect(found, `"${c.name}" is not listed`).toBeDefined()
              expect(found?.label).toBe(c.name)
              expect(engine().descriptor.containers).toContain(found?.kind)
            }
            for (const n of nodes) {
              expect(refShapeError(n.ref, engine().descriptor.namespaces)).toBeNull()
              expect(parseRefKey(refKey(n.ref))).toEqual(n.ref)
              expect(n.ref.server).toBe(loaded.namespace.server)
              expect(typeof n.icon).toBe('string')
              expect(Array.isArray(n.features)).toBe(true)
              // a node that stands for another object names one that could be opened
              if (n.target != null) expect(n.target.path.length).toBeGreaterThan(0)
            }
            // two pages of two are the first four of the whole list, in its order
            const first = await engine().catalog.children(s, loaded.namespace, { pos: 0, limit: 2 })
            const second = await engine().catalog.children(s, loaded.namespace, { pos: 2, limit: 2 })
            expect([...first, ...second].map((n) => refKey(n.ref))).toEqual(
              nodes.slice(0, 4).map((n) => refKey(n.ref)),
            )
            for (const n of first) {
              if (n.page === undefined) continue
              expect(n.page.pos).toBe(0)
              if (n.page.total !== null) expect(n.page.total).toBe(nodes.length)
            }
          })
        },
      )

      check('filters children by kind and by name', async () => {
        await using(async (s) => {
          const kind = engine().descriptor.containers[0] as string
          const ofKind = await engine().catalog.children(s, loaded.namespace, { ...list, kinds: [kind] })
          expect(ofKind.length).toBeGreaterThan(0)
          for (const n of ofKind) expect(n.kind).toBe(kind)
          expect(await engine().catalog.children(s, loaded.namespace, { ...list, kinds: [] })).toEqual([])
          const named = await engine().catalog.children(s, loaded.namespace, { ...list, search: 'item' })
          expect(lists(named, ref('items'))).toBe(true)
          expect(lists(named, ref('tags'))).toBe(false)
          // the characters of a pattern language are text in a name filter
          const literal = await engine().catalog.children(s, loaded.namespace, { ...list, search: '%_' })
          expect(literal.map((n) => n.label)).toEqual([HOSTILE_CONTAINER])
        })
      })

      check('says what exists', async () => {
        await using(async (s) => {
          expect(await engine().catalog.exists(s, serverRef(loaded.namespace.server))).toBe(true)
          expect(await engine().catalog.exists(s, loaded.namespace)).toBe(true)
          for (const c of CONFORMANCE_FIXTURE.containers) {
            expect(await engine().catalog.exists(s, ref(c.name))).toBe(true)
          }
          const kind = ref('items').path[ref('items').path.length - 1]?.kind as string
          expect(
            await engine().catalog.exists(s, refChild(loaded.namespace, kind, 'no_such_container')),
          ).toBe(false)
          expect(await engine().catalog.exists(s, refChild(loaded.namespace, 'no-such-kind', 'items'))).toBe(
            false,
          )
        })
      })

      check('describes a container: fields in order, representations, keys', async () => {
        await using(async (s) => {
          const d = await engine().catalog.describe(s, ref('items'))
          plain(d)
          expect(refEquals(d.ref, ref('items'))).toBe(true)
          expect(engine().descriptor.containers).toContain(d.kind)
          expect(d.provenance).toBe('declared')
          expect(d.fields.map((f) => f.path)).toEqual([['id'], ['name'], ['qty'], ['note']])
          expect(d.fields.map((f) => f.rep)).toEqual(['integer', 'text', 'integer', 'text'])
          expect(d.fields.map((f) => f.nullable)).toEqual([false, true, true, true])
          for (const f of d.fields) {
            expect(f.nativeType).not.toBe('')
            expect(f.generated).toBe(false)
          }
          expect(d.keys.filter((k) => k.primary).map((k) => k.fields)).toEqual([[['id']]])
          const keyless = await engine().catalog.describe(s, ref('tags'))
          expect(keyless.keys).toEqual([])
          expect(keyless.fields.map((f) => f.path)).toEqual([['label'], ['weight']])
        })
      })

      check('describes names no statement could carry unquoted', async () => {
        await using(async (s) => {
          const d = await engine().catalog.describe(s, ref(HOSTILE_CONTAINER))
          expect(d.fields.map((f) => f.path)).toEqual([['id'], [HOSTILE_FIELD]])
          expect(parseRefKey(refKey(d.ref))).toEqual(d.ref)
          const leaf = d.ref.path[d.ref.path.length - 1]
          expect(leaf?.name).toBe(HOSTILE_CONTAINER)
        })
      })

      check('fails to describe what is not there with a not-found error', async () => {
        await using(async (s) => {
          const kind = ref('items').path[ref('items').path.length - 1]?.kind as string
          const missing = refChild(loaded.namespace, kind, 'no_such_container')
          expect(await failure(() => engine().catalog.describe(s, missing))).toBe('not-found')
        })
      })

      check('describes references in both directions', async () => {
        await using(async (s) => {
          const parts = await engine().catalog.describe(s, ref('parts'))
          const items = await engine().catalog.describe(s, ref('items'))
          if (!caps.has('objects.foreignKey')) {
            expect(parts.relations).toEqual([])
            expect(items.referencedBy).toEqual([])
            return
          }
          expect(parts.relations).toHaveLength(1)
          const rel = parts.relations[0]
          expect(rel?.fields).toEqual([['item_id']])
          expect(rel !== undefined && refEquals(rel.target, ref('items'))).toBe(true)
          expect(rel?.targetFields).toEqual([['id']])
          const back = items.referencedBy.filter(
            (r) => r.source !== undefined && refEquals(r.source, ref('parts')),
          )
          expect(back).toHaveLength(1)
          expect(back[0]?.fields).toEqual([['item_id']])
        })
      })

      check(
        'describes a reference of several fields with each field beside the one it pairs with',
        async () => {
          await using(async (s) => {
            const notes = await engine().catalog.describe(s, ref('pair_notes'))
            const pairs = await engine().catalog.describe(s, ref('pairs'))
            if (!caps.has('objects.foreignKey')) {
              expect(notes.relations).toEqual([])
              return
            }
            expect(notes.relations).toHaveLength(1)
            const rel = notes.relations[0]
            expect(rel !== undefined && refEquals(rel.target, ref('pairs'))).toBe(true)
            expect(rel?.fields).toHaveLength(2)
            expect(rel?.targetFields).toHaveLength(2)
            // the order of the pairs is the engine's; which field goes with which is not
            const paired = new Map(rel?.fields.map((f, i) => [f.join('.'), rel.targetFields[i]?.join('.')]))
            expect(paired.get('pair_region')).toBe('region')
            expect(paired.get('pair_no')).toBe('no')
            const back = pairs.referencedBy.filter(
              (r) => r.source !== undefined && refEquals(r.source, ref('pair_notes')),
            )
            expect(back).toHaveLength(1)
            expect(back[0]?.fields).toHaveLength(2)
          })
        },
      )

      check(
        'describes a reference that leaves its namespace by the whole address of its target',
        async () => {
          await using(async (s) => {
            if (loaded.outside === undefined) return
            expect(caps.has('objects.foreignKey')).toBe(true)
            const outside = await engine().catalog.describe(s, loaded.outside)
            expect(outside.relations).toHaveLength(1)
            const rel = outside.relations[0]
            expect(rel?.fields).toEqual([['item_id']])
            expect(rel?.targetFields).toEqual([['id']])
            // the target is addressed in full: nothing of the referencing container's namespace is assumed
            expect(rel !== undefined && refEquals(rel.target, ref('items'))).toBe(true)
            expect(refShapeError(rel?.target as ObjectRef, engine().descriptor.namespaces)).toBeNull()
            const items = await engine().catalog.describe(s, ref('items'))
            const back = items.referencedBy.filter(
              (r) => r.source !== undefined && refEquals(r.source, loaded.outside as ObjectRef),
            )
            expect(back).toHaveLength(1)
          })
        },
      )

      check('finds the record a reference names by equality on the fields of its target', async () => {
        await using(async (s) => {
          if (!caps.has('objects.foreignKey')) return
          /** The records of a relation's target that the referencing values name. */
          const follow = async (container: ObjectRef, values: ReadonlyMap<string, Cell>) => {
            const d = await engine().catalog.describe(s, container)
            const rel = d.relations[0]
            if (rel === undefined) throw new Error('no relation')
            // every type a reference can be made of declares equality
            const target = await engine().catalog.describe(s, rel.target)
            for (const path of rel.targetFields) {
              const field = target.fields.find((f) => f.path.join('.') === path.join('.'))
              expect(field).toBeDefined()
              const info = await engine().types.describe(s, loaded.namespace, field?.nativeType ?? '')
              expect(info.operators.map((o) => o.op)).toContain('eq')
            }
            const tests: Filter[] = rel.fields.map((f, i) => ({
              field: rel.targetFields[i] as readonly string[],
              op: 'eq',
              value: values.get(f.join('.')) ?? null,
            }))
            const p = await engine().data.browse(s, {
              container: rel.target,
              filter: tests.length === 1 ? (tests[0] as Filter) : { and: tests },
              sort: [],
              page: caps.has('paging.offset') ? page(0, 5) : { after: null, limit: 5 },
            })
            return { records: p.records, columns: p.columns?.map((c) => c.name) ?? [] }
          }
          const one = await follow(ref('parts'), new Map([['item_id', '2']]))
          expect(one.records.map((r) => cells(r)[0])).toEqual(['2'])
          const two = await follow(
            ref('pair_notes'),
            new Map([
              ['pair_region', 'north'],
              ['pair_no', '2'],
            ]),
          )
          expect(two.records).toHaveLength(1)
          expect(cells(two.records[0] as RecordData)[two.columns.indexOf('title')]).toBe('second of north')
          if (loaded.outside !== undefined) {
            const far = await follow(loaded.outside, new Map([['item_id', '2']]))
            expect(far.records.map((r) => cells(r)[0])).toEqual(['2'])
          }
        })
      })

      check('searches the kinds its descriptor names and no others', async () => {
        await using(async (s) => {
          const d = engine().descriptor
          const offered = searchKindsOf(d, caps)
          for (const kind of offered) {
            expect(d.containers).not.toContain(kind)
            // a kind the form offers is one the search takes, and answers with nothing else
            const hits = await engine().catalog.search(s, loaded.namespace, {
              text: 'item',
              kinds: [kind],
              limit: 20,
            })
            plain(hits)
            for (const n of hits) expect(n.kind).toBe(kind)
          }
          const containerKind = ref('items').path[ref('items').path.length - 1]?.kind as string
          const only = await engine().catalog.search(s, loaded.namespace, {
            text: 'item',
            kinds: [containerKind],
            limit: 20,
          })
          expect(lists(only, ref('items'))).toBe(true)
          for (const n of only) expect(n.kind).toBe(containerKind)
          // an object a search of every kind finds in a namespace is of a kind the form can name
          // (the parts of a container, its columns, are below it and have no box of their own)
          const every = await engine().catalog.search(s, loaded.namespace, { text: 'item', limit: 50 })
          const known = new Set([...d.containers, ...(d.searchKinds ?? [])])
          for (const n of every) {
            if (n.ref.path.length !== loaded.namespace.path.length + 1) continue
            expect(known.has(n.kind), `a ${n.kind} was found`).toBe(true)
          }
        })
      })

      check('lists the kinds its descriptor names beside the containers, each on its own', async () => {
        await using(async (s) => {
          const d = engine().descriptor
          for (const kind of searchKindsOf(d, caps)) {
            // the list of one such kind is asked for by that kind: the containers are not in it
            const nodes = await engine().catalog.children(s, loaded.namespace, { ...list, kinds: [kind] })
            plain(nodes)
            for (const n of nodes) {
              expect(d.containers, `a ${n.kind} in the list of ${kind}`).not.toContain(n.kind)
              if (n.kind !== kind) continue
              expect(n.ref.path.slice(0, -1)).toEqual(loaded.namespace.path)
              expect(n.ref.path[n.ref.path.length - 1]).toEqual({ kind, name: n.label })
              // what is listed is there
              expect(await engine().catalog.exists(s, n.ref)).toBe(true)
            }
            const missing = refChild(loaded.namespace, kind, 'no_such_object_zz')
            expect(await engine().catalog.exists(s, missing)).toBe(false)
          }
        })
      })

      check('describes triggers as a list, or not at all', async () => {
        await using(async (s) => {
          const d = await engine().catalog.describe(s, ref('items'))
          // absent: the engine does not say; the fixture's table has none
          if (d.triggers !== undefined) expect(d.triggers).toEqual([])
        })
      })

      check('searches names and completes them', async () => {
        await using(async (s) => {
          const hits = await engine().catalog.search(s, loaded.namespace, { text: 'item', limit: 20 })
          plain(hits)
          expect(lists(hits, ref('items'))).toBe(true)
          expect(
            (await engine().catalog.search(s, loaded.namespace, { text: 'a', limit: 1 })).length,
          ).toBeLessThanOrEqual(1)
          expect(
            await engine().catalog.search(s, loaded.namespace, { text: 'no_such_name_zz', limit: 20 }),
          ).toEqual([])
          const schema = await engine().catalog.completion(s, loaded.namespace)
          plain(schema)
          const items = schema.containers.find((c) => refEquals(c.ref, ref('items')))
          expect(items?.fields).toEqual(['id', 'name', 'qty', 'note'])
          const hostile = schema.containers.find((c) => refEquals(c.ref, ref(HOSTILE_CONTAINER)))
          expect(hostile?.fields).toEqual(['id', HOSTILE_FIELD])
        })
      })
    })

    // ── Query plans ────────────────────────────────────────────────────────────────────────────

    describe('query plans', () => {
      const walk = (node: PlanNode): PlanNode[] => [node, ...node.children.flatMap(walk)]

      check('plans a statement without running it, where the connection has plans', async () => {
        const port = engine().feature('explain')
        if (port === null || !caps.has('query.explain')) {
          expect(caps.any('query.explain', 'query.explain.visual', 'query.explain.analyze')).toBe(false)
          return
        }
        await using(async (s) => {
          const before = await exactCount(s, 'tags')
          const q = { language: target.native.language, text: target.native.removeTags }
          const result = await port.explain(s, q, { analyze: false })
          plain(result)
          expect(['tree', 'table', 'json']).toContain(result.format)
          if (result.format === 'tree') {
            expect(result.plan.statement).not.toBe('')
            const nodes = walk(result.plan.root)
            for (const n of nodes) {
              expect(n.type).not.toBe('')
              // nothing ran: there is nothing that happened to report
              expect(n.actual).toBeNull()
              expect(n.exclusiveMs).toBeNull()
            }
            expect(result.plan.executionMs).toBeNull()
          }
          expect(await exactCount(s, 'tags')).toBe(before)
          const sent = port.statement?.(s, q, { analyze: false })
          if (sent !== undefined) {
            plain(sent)
            expect(engine().descriptor.languages.map((l) => l.id)).toContain(sent.language)
            expect(sent.text).not.toBe('')
          }
          expect(port.options === undefined || Array.isArray(port.options(s))).toBe(true)
          const bad = { language: target.native.language, text: target.native.syntaxError }
          expect(await failure(() => port.explain(s, bad, { analyze: false }))).toBe('syntax')
        })
      })

      check(
        'measures a plan only where the connection can, and leaves nothing of the statement',
        async () => {
          const port = engine().feature('explain')
          if (port === null || !caps.has('query.explain')) return
          await using(async (s) => {
            const before = await exactCount(s, 'tags')
            const q = { language: target.native.language, text: target.native.removeTags }
            if (!caps.has('query.explain.analyze')) {
              // never the plan alone in place of the measured one
              expect(await failure(() => port.explain(s, q, { analyze: true }))).not.toBeNull()
              expect(await exactCount(s, 'tags')).toBe(before)
              return
            }
            const result = await port.explain(s, q, { analyze: true })
            plain(result)
            if (result.format === 'tree')
              expect(walk(result.plan.root).some((n) => n.actual !== null)).toBe(true)
            // the statement ran, and what it changed is gone
            expect(await exactCount(s, 'tags')).toBe(before)
            expect(before).toBeGreaterThan(0)
          })
        },
      )
    })

    // ── Reading records ────────────────────────────────────────────────────────────────────────

    describe('browsing and counting', () => {
      const items = fixtureContainer('items')
      const ids = items.records.map((r) => r[0] as string)

      check('pages through every record exactly once, sorted and unsorted', async () => {
        await using(async (s) => {
          const sorted = await all(s, {
            container: ref('items'),
            filter: null,
            sort: [{ field: ['id'], dir: 'asc' }],
          })
          plain(sorted.pages)
          expect(sorted.records.map((r) => cells(r)[0])).toEqual(ids)
          expect(sorted.pages.length).toBeGreaterThan(3)
          const unsorted = await all(s, { container: ref('items'), filter: null, sort: [] })
          expect(
            unsorted.records.map((r) => cells(r)[0] as string).sort((a, b) => Number(a) - Number(b)),
          ).toEqual(ids)
          const down = await all(s, {
            container: ref('items'),
            filter: { field: ['name'], op: 'isNotNull' },
            sort: [{ field: ['name'], dir: 'desc' }],
          })
          expect(cells(down.records[0] as RecordData)[1]).toBe(`item-${ITEM_COUNT}`)
          expect(down.records).toHaveLength(ITEM_COUNT - 1)
          // a page that ends the result may say the total; when it does, it is right
          const last = sorted.pages[sorted.pages.length - 1] as BrowsePage
          if (last.count !== null) expect(last.count).toEqual({ value: ITEM_COUNT, quality: 'exact' })
          // an order that was asked for, or that a key gives, is never called unstable
          for (const p of [...sorted.pages, ...unsorted.pages, ...down.pages])
            expect(p.unstableOrder ?? false).toBe(false)
          const keyless = await all(s, { container: ref('tags'), filter: null, sort: [] }, 50)
          for (const p of keyless.pages) expect(['undefined', 'boolean']).toContain(typeof p.unstableOrder)
          const ordered = await all(
            s,
            { container: ref('tags'), filter: null, sort: [{ field: ['weight'], dir: 'asc' }] },
            50,
          )
          for (const p of ordered.pages) expect(p.unstableOrder ?? false).toBe(false)
        })
      })

      check('describes the columns of a page and gives every cell as text', async () => {
        await using(async (s) => {
          const p = (
            await all(s, { container: ref('items'), filter: null, sort: [{ field: ['id'], dir: 'asc' }] }, 50)
          ).pages[0] as BrowsePage
          expect(p.columns?.map((c) => c.name)).toEqual(['id', 'name', 'qty', 'note'])
          expect(p.columns?.map((c) => c.rep)).toEqual(['integer', 'text', 'integer', 'text'])
          for (const c of p.columns ?? []) {
            expect(c.source !== null && refEquals(c.source.container, ref('items'))).toBe(true)
            expect(c.source?.field).toBe(c.name)
          }
          expect(p.records.map((r) => cells(r))).toEqual(items.records)
          for (const r of p.records) for (const c of cells(r)) expect(isCell(c)).toBe(true)
        })
      })

      check('filters with the operators the type catalogue declares', async () => {
        await using(async (s) => {
          const d = await engine().catalog.describe(s, ref('items'))
          const opsOf = async (field: string) => {
            const f = d.fields.find((x) => x.path[0] === field)
            const info = await engine().types.describe(s, loaded.namespace, f?.nativeType ?? '')
            return new Set(info.operators.map((o) => o.op))
          }
          const number = await opsOf('id')
          const text = await opsOf('name')
          for (const op of ['eq', 'ne', 'in', 'lt', 'ge', 'isNull', 'isNotNull']) expect(number).toContain(op)
          for (const op of ['eq', 'isNull', 'contains', 'startsWith']) expect(text).toContain(op)
          const found = async (filter: Filter) =>
            (await browseAll(s, 'items', filter))
              .map((r) => cells(r)[0] as string)
              .sort((a, b) => Number(a) - Number(b))
          expect(await found({ field: ['id'], op: 'eq', value: '5' })).toEqual(['5'])
          expect(await found({ field: ['id'], op: 'in', values: ['3', '1', '2'] })).toEqual(['1', '2', '3'])
          expect(await found({ field: ['name'], op: 'isNull' })).toEqual(['7'])
          expect(await found({ field: ['qty'], op: 'isNull' })).toEqual(['9'])
          expect(await found({ field: ['name'], op: 'eq', value: 'item-12' })).toEqual(['12'])
          expect(await found({ field: ['name'], op: 'startsWith', value: 'item-2' })).toEqual(
            ids.filter((i) => i.startsWith('2') && i.length === 2),
          )
          expect(await found({ field: ['name'], op: 'contains', value: 'tem-0' })).toEqual(
            ids.filter((i) => Number(i) < 10 && i !== '7'),
          )
          // a pattern character in the text is text
          expect(await found({ field: ['name'], op: 'contains', value: '%' })).toEqual([])
          expect(await found({ field: ['name'], op: 'contains', value: '_' })).toEqual([])
          expect(
            await found({
              and: [
                { field: ['qty'], op: 'ge', value: '100' },
                { not: { field: ['id'], op: 'eq', value: '10' } },
              ],
            }),
          ).toEqual(ids.filter((i) => Number(i) >= 11))
          expect(
            await found({
              or: [
                { field: ['id'], op: 'lt', value: '3' },
                { field: ['name'], op: 'eq', value: 'item-30' },
              ],
            }),
          ).toEqual(['1', '2', '30'])
          expect(await found({ and: [] })).toEqual(ids)
          expect(await found({ or: [] })).toEqual([])
          expect(await found({ field: ['id'], op: 'ne', value: '1' })).toEqual(ids.slice(1))
        })
      })

      check('refuses a filter it cannot compile', async () => {
        await using(async (s) => {
          const attempt = (filter: Filter) => failure(() => browseAll(s, 'items', filter))
          expect(await attempt({ field: ['id'], op: 'no-such-operator', value: '1' })).not.toBeNull()
          expect(await attempt({ field: ['no_such_field'], op: 'eq', value: '1' })).not.toBeNull()
          expect(await attempt({ field: ['id'], op: 'eq' })).not.toBeNull()
          expect(await attempt({ field: ['id'], op: 'in', values: [] })).not.toBeNull()
          expect(
            await failure(() =>
              all(s, {
                container: ref('items'),
                filter: null,
                sort: [{ field: ['no_such_field'], dir: 'asc' }],
              }),
            ),
          ).not.toBeNull()
        })
      })

      check('takes a raw filter with the capability and refuses it without', async () => {
        await using(async (s) => {
          const raw: Filter = { raw: { language: target.native.language, text: target.native.rawFilter } }
          if (!caps.has('filter.raw')) {
            expect(await failure(() => browseAll(s, 'items', raw))).not.toBeNull()
            return
          }
          const expected = ids.filter((i) => Number(i) * 10 > 250 && i !== '9')
          expect((await browseAll(s, 'items', raw)).map((r) => cells(r)[0])).toHaveLength(expected.length)
          const both = await browseAll(s, 'items', { and: [raw, { field: ['id'], op: 'eq', value: '30' }] })
          expect(both.map((r) => cells(r)[0])).toEqual(['30'])
          // text that does not end where it should must not swallow the rest of the statement
          for (const text of [`${target.native.rawFilter})`, `(${target.native.rawFilter}`, "'", '']) {
            expect(
              await failure(() => browseAll(s, 'items', { raw: { language: target.native.language, text } })),
              `raw filter ${JSON.stringify(text)}`,
            ).not.toBeNull()
          }
          expect(
            await failure(() =>
              browseAll(s, 'items', { raw: { language: 'no-such-language', text: target.native.rawFilter } }),
            ),
          ).not.toBeNull()
        })
      })

      check(
        'looks for a text in several fields at once with the capability and refuses it without',
        async () => {
          await using(async (s) => {
            const text = (t: string, ...fields: string[]): Filter => ({
              text: t,
              fields: fields.map((f) => [f]),
            })
            if (!caps.has('filter.text')) {
              expect(await failure(() => browseAll(s, 'items', text('item', 'name')))).not.toBeNull()
              return
            }
            const found = async (container: string, filter: Filter, column = 0) =>
              (await browseAll(s, container, filter))
                .map((r) => cells(r)[column] as string)
                .sort((a, b) => Number(a) - Number(b))
            // a part of a text, whatever the case of its letters
            expect(await found('items', text('ITEM-2', 'name'))).toEqual(
              ids.filter((i) => Number(i) >= 20 && Number(i) <= 29),
            )
            // digits find a number: the value is looked at as text
            expect(await found('items', text('30', 'id'))).toEqual(['30'])
            expect(await found('items', text('30', 'qty'))).toEqual(['3', '13', '23', '30'])
            // any of the fields; a null matches nothing
            expect(await found('items', text('17', 'id', 'name', 'qty'))).toEqual(['17'])
            expect(await found('items', text('item-07', 'id', 'name'))).toEqual([])
            expect(await found('items', text('no such text zz', 'id', 'name', 'note'))).toEqual([])
            // nothing in the text is a pattern
            const regions = async (t: string) =>
              (await browseAll(s, 'pairs', text(t, 'region', 'title'))).map((r) => cells(r)[0]).sort()
            expect(await regions('%')).toEqual(['50%_off'])
            expect(await regions('_')).toEqual(['50%_off'])
            expect(await regions('0%_o')).toEqual(['50%_off'])
            expect(await regions("'")).toEqual([])
            expect(await found('glyphs', text('𝄞y☃', 'text'))).toEqual(['1'])
            // a condition like any other
            expect(
              await found('items', {
                and: [text('item-1', 'name'), { field: ['id'], op: 'gt', value: '17' }],
              }),
            ).toEqual(['18', '19'])
            const count = await engine().data.count(s, {
              container: ref('items'),
              filter: text('item-1', 'name'),
              mode: 'exact',
            })
            if (caps.has('count.exact')) expect(count).toEqual({ value: 10, quality: 'exact' })
            expect(await failure(() => browseAll(s, 'items', text('x', 'no_such_field')))).not.toBeNull()
          })
        },
      )

      check('projects fields in the order asked', async () => {
        await using(async (s) => {
          const p = (
            await all(
              s,
              {
                container: ref('items'),
                filter: { field: ['id'], op: 'eq', value: '4' },
                sort: [],
                projection: [['name'], ['id']],
              },
              50,
            )
          ).pages[0] as BrowsePage
          expect(p.columns?.map((c) => c.name)).toEqual(['name', 'id'])
          expect(cells(p.records[0] as RecordData)).toEqual(['item-04', '4'])
        })
      })

      check('counts exactly, and estimates without claiming more than it knows', async () => {
        await using(async (s) => {
          const container = ref('items')
          const exact = await engine().data.count(s, { container, filter: null, mode: 'exact' })
          plain(exact)
          expect(exact.value).toBe(ITEM_COUNT)
          if (caps.has('count.exact')) expect(exact.quality).toBe('exact')
          const filtered = await engine().data.count(s, {
            container,
            filter: { field: ['id'], op: 'le', value: '10' },
            mode: 'exact',
          })
          expect(filtered.value).toBe(10)
          const estimate = await engine().data.count(s, { container, filter: null, mode: 'estimate' })
          expect(['exact', 'estimated', 'unknown']).toContain(estimate.quality)
          expect(Number.isInteger(estimate.value) && estimate.value >= 0).toBe(true)
          const auto = await engine().data.count(s, { container, filter: null })
          expect(['exact', 'estimated', 'unknown']).toContain(auto.quality)
          if (auto.quality === 'exact') expect(auto.value).toBe(ITEM_COUNT)
        })
      })

      check('addresses a record by its identity and fetches it whole', async () => {
        await using(async (s) => {
          const r = await item(s, '5')
          const got = await engine().data.get(s, ref('items'), idOf(r))
          plain(got)
          expect(got !== null && cells(got)).toEqual(['5', 'item-05', '50', 'note 5'])
          expect(typeof r.id).toBe('string')
        })
      })

      check(
        'cuts long values on request and says which, keeping the whole value one request away',
        async () => {
          await using(async (s) => {
            const p = await engine().data.browse(s, {
              container: ref('items'),
              filter: { field: ['id'], op: 'le', value: '2' },
              sort: [{ field: ['id'], dir: 'asc' }],
              page: caps.has('paging.offset') ? page(0, 5) : { after: null, limit: 5 },
              truncate: 20,
            })
            const [long, short] = p.records as [RecordData, RecordData]
            expect(long.truncated).toEqual([['note']])
            expect(cells(long)[3]).toBe(Array.from(LONG_NOTE).slice(0, 20).join(''))
            expect(short.truncated).toBeUndefined()
            expect(cells(short)[3]).toBe('note 2')
            const whole = await engine().data.get(s, ref('items'), idOf(long))
            expect(whole !== null && cells(whole)[3]).toBe(LONG_NOTE)
            expect(whole?.truncated).toBeUndefined()
          })
        },
      )

      check('cuts a value between characters, never inside one', async () => {
        await using(async (s) => {
          const chars = Array.from(ASTRAL_VALUE)
          // 2: the cut falls behind a character of two UTF-16 code units; 6 and 7: between two of them
          for (const truncate of [1, 2, 3, 6, 7]) {
            const p = await engine().data.browse(s, {
              container: ref('glyphs'),
              filter: null,
              sort: [],
              page: caps.has('paging.offset') ? page(0, 5) : { after: null, limit: 5 },
              truncate,
            })
            const r = p.records[0] as RecordData
            expect(cells(r)[1], `cut at ${truncate}`).toBe(chars.slice(0, truncate).join(''))
            expect(r.truncated).toEqual([['text']])
          }
          const whole = await browseAll(s, 'glyphs')
          expect(cells(whole[0] as RecordData)[1]).toBe(ASTRAL_VALUE)
        })
      })

      check('describes the insert form of a container', async () => {
        await using(async (s) => {
          const form = await engine().data.insertForm(s, ref('items'))
          plain(form)
          expect(form.fields.map((f) => f.path)).toEqual([['id'], ['name'], ['qty'], ['note']])
          const [id, name] = form.fields
          expect(id?.nullable).toBe(false)
          expect(id?.initial).toBe('value')
          expect(name?.initial).toBe('null')
          for (const f of form.fields) {
            expect(f.editable).toBe(true)
            expect(f.generated).toBe(false)
            expect([null, ...IDENTITY_KINDS]).toContain(f.identity)
          }
        })
      })
    })

    // ── Changing records ───────────────────────────────────────────────────────────────────────

    describe('change sets', () => {
      beforeEach(async () => {
        loaded = await target.load(CONFORMANCE_FIXTURE)
      }, 120_000)

      check('refuses every change without edit.rows', async () => {
        if (caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '5')
          if (r.id !== null) {
            expect(
              await failure(() =>
                engine().data.apply(
                  s,
                  change('items', {
                    op: 'update',
                    id: r.id as RecordId,
                    set: [{ field: ['name'], value: 'x' }],
                  }),
                ),
              ),
            ).not.toBeNull()
          }
          expect(
            await failure(() =>
              engine().data.apply(
                s,
                change('items', { op: 'insert', values: [{ field: ['id'], value: '99' }] }),
              ),
            ),
          ).not.toBeNull()
          expect(await exactCount(s, 'items')).toBe(ITEM_COUNT)
          expect(cells(await item(s, '5'))[1]).toBe('item-05')
        })
      })

      check('previews the statements of a change set without running them', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '5')
          const cs = change(
            'items',
            { op: 'update', id: idOf(r), set: [{ field: ['name'], value: 'previewed' }] },
            { op: 'delete', id: idOf(r) },
            { op: 'insert', values: [{ field: ['id'], value: '99' }] },
          )
          const statements = await engine().data.preview(s, cs)
          plain(statements)
          expect(statements).toHaveLength(3)
          const languages = engine().descriptor.languages.map((l) => l.id)
          for (const q of statements) {
            expect(languages).toContain(q.language)
            expect(q.text).not.toBe('')
          }
          expect(cells(await item(s, '5'))[1]).toBe('item-05')
          expect(await exactCount(s, 'items')).toBe(ITEM_COUNT)
        })
      })

      check('updates one record and returns the identity it has afterwards', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '5')
          const res = await engine().data.apply(
            s,
            change('items', {
              op: 'update',
              id: idOf(r),
              set: [
                { field: ['name'], value: HOSTILE_VALUE },
                { field: ['qty'], value: null },
              ],
            }),
          )
          plain(res)
          expect(['all', 'each']).toContain(res.atomicity)
          expect(res.results).toHaveLength(1)
          expect(res.results[0]?.error).toBeUndefined()
          expect(res.results[0]?.affected).toBe(1)
          expect(res.executed).toHaveLength(1)
          const after = await engine().data.get(s, ref('items'), res.results[0]?.id as RecordId)
          expect(after !== null && cells(after)).toEqual(['5', HOSTILE_VALUE, null, 'note 5'])
          expect(cells(await item(s, '6'))).toEqual(['6', 'item-06', '60', 'note 6'])
          // writing a record's own values back changes nothing and is not a conflict
          const same = await engine().data.apply(
            s,
            change('items', {
              op: 'update',
              id: res.results[0]?.id as RecordId,
              set: [{ field: ['name'], value: HOSTILE_VALUE }],
            }),
          )
          expect(same.results[0]?.error).toBeUndefined()
          expect(same.results[0]?.affected).toBe(1)
        })
      })

      check('follows a record whose key changes', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '30')
          const res = await engine().data.apply(
            s,
            change('items', { op: 'update', id: idOf(r), set: [{ field: ['id'], value: '300' }] }),
          )
          expect(res.results[0]?.error).toBeUndefined()
          const moved = await engine().data.get(s, ref('items'), res.results[0]?.id as RecordId)
          expect(moved !== null && cells(moved)[0]).toBe('300')
          expect(await engine().data.get(s, ref('items'), idOf(r))).toBeNull()
        })
      })

      check('inserts records: given values, absent fields, the record as stored', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const res = await engine().data.apply(
            s,
            change(
              'items',
              {
                op: 'insert',
                values: [
                  { field: ['id'], value: '31' },
                  { field: ['name'], value: 'new' },
                  { field: ['qty'], value: '-5' },
                ],
              },
              { op: 'insert', values: [{ field: ['id'], value: '32' }] },
            ),
            { returning: true },
          )
          expect(res.results.map((r) => r.error)).toEqual([undefined, undefined])
          expect(res.results.map((r) => r.affected)).toEqual([1, 1])
          const first = await engine().data.get(s, ref('items'), res.results[0]?.id as RecordId)
          expect(first !== null && cells(first)).toEqual(['31', 'new', '-5', null])
          const second = await engine().data.get(s, ref('items'), res.results[1]?.id as RecordId)
          expect(second !== null && cells(second)).toEqual(['32', null, null, null])
          if (caps.has('edit.returning')) {
            expect(res.results[0]?.record !== undefined && cells(res.results[0].record)).toEqual([
              '31',
              'new',
              '-5',
              null,
            ])
          }
          expect(await exactCount(s, 'items')).toBe(ITEM_COUNT + 2)
        })
      })

      check('deletes one record', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '12')
          const res = await engine().data.apply(s, change('items', { op: 'delete', id: idOf(r) }))
          expect(res.results[0]?.error).toBeUndefined()
          expect(res.results[0]?.affected).toBe(1)
          expect(res.results[0]?.id).toBeNull()
          expect(await engine().data.get(s, ref('items'), idOf(r))).toBeNull()
          expect(await exactCount(s, 'items')).toBe(ITEM_COUNT - 1)
        })
      })

      check(
        'reports a constraint the server enforces, and what took effect is what the atomicity says',
        async () => {
          if (!caps.has('edit.rows')) return
          await using(async (s) => {
            const r = await item(s, '1')
            const res = await engine().data.apply(
              s,
              change(
                'items',
                { op: 'update', id: idOf(r), set: [{ field: ['name'], value: 'changed first' }] },
                { op: 'insert', values: [{ field: ['id'], value: '2' }] },
                { op: 'insert', values: [{ field: ['id'], value: '50' }] },
              ),
            )
            plain(res)
            expect(res.results).toHaveLength(3)
            const error = res.results[1]?.error
            expect(error?.kind).toBe('constraint')
            expect(error?.engine).toBe(engine().id)
            expect(res.results[2]?.error).toBeUndefined()
            // nothing runs after a failure
            expect(await exactCount(s, 'items', { field: ['id'], op: 'eq', value: '50' })).toBe(0)
            const name = cells(await item(s, '1'))[1]
            if (res.atomicity === 'all') {
              expect(name).toBe('item-01')
              expect(res.results[0]?.affected).toBe(0)
            } else {
              expect(name).toBe('changed first')
              expect(res.results[0]?.affected).toBe(1)
            }
            expect(await exactCount(s, 'items')).toBe(ITEM_COUNT)
          })
        },
      )

      check('detects a record that was removed after it was read', async () => {
        if (!caps.has('edit.rows')) return
        await using(async (s) => {
          const r = await item(s, '3')
          await engine().data.apply(s, change('items', { op: 'delete', id: idOf(r) }))
          const update = change('items', {
            op: 'update',
            id: idOf(r),
            set: [{ field: ['name'], value: 'ghost' }],
          })
          expect(await failure(() => engine().data.apply(s, update))).toBe('conflict')
          expect(
            await failure(() => engine().data.apply(s, change('items', { op: 'delete', id: idOf(r) }))),
          ).toBe('conflict')
          expect(await exactCount(s, 'items')).toBe(ITEM_COUNT - 1)
          expect(await exactCount(s, 'items', { field: ['name'], op: 'eq', value: 'ghost' })).toBe(0)
        })
      })

      check(
        'refuses an identity it did not issue, a field it does not have and a function it does not know',
        async () => {
          if (!caps.has('edit.rows')) return
          await using(async (s) => {
            const r = await item(s, '4')
            const id = idOf(r)
            const tampered = [
              'not-an-identity',
              '',
              `${id}!`,
              id.slice(0, Math.max(1, Math.floor(id.length / 2))),
              btoa(JSON.stringify({ sql: "1' OR '1'='1" })).replace(/=+$/, ''),
            ]
            for (const bad of tampered) {
              expect(
                await failure(() =>
                  engine().data.apply(
                    s,
                    change('items', { op: 'update', id: bad, set: [{ field: ['name'], value: 'tampered' }] }),
                  ),
                ),
                `identity ${JSON.stringify(bad)}`,
              ).not.toBeNull()
              expect(
                await failure(() => engine().data.apply(s, change('items', { op: 'delete', id: bad }))),
              ).not.toBeNull()
            }
            expect(
              await failure(() =>
                engine().data.apply(
                  s,
                  change('items', { op: 'update', id, set: [{ field: ['no_such_field'], value: 'x' }] }),
                ),
              ),
            ).not.toBeNull()
            expect(
              await failure(() =>
                engine().data.apply(
                  s,
                  change('items', {
                    op: 'update',
                    id,
                    set: [{ field: ['name'], value: 'x', fn: 'no_such_function(); DROP' }],
                  }),
                ),
              ),
            ).not.toBeNull()
            if (!caps.has('edit.replace')) {
              expect(
                await failure(() =>
                  engine().data.apply(s, change('items', { op: 'replace', id, record: { name: 'x' } })),
                ),
              ).not.toBeNull()
            }
            expect(await exactCount(s, 'items')).toBe(ITEM_COUNT)
            expect(await exactCount(s, 'items', { field: ['name'], op: 'eq', value: 'tampered' })).toBe(0)
            expect(cells(await item(s, '4'))).toEqual(['4', 'item-04', '40', 'note 4'])
          })
        },
      )

      check('edits records of a container without a key, one record at a time', async () => {
        await using(async (s) => {
          const rows = await browseAll(s, 'tags')
          expect(rows).toHaveLength(7)
          const where = (label: string | null) => rows.find((r) => cells(r)[0] === label) as RecordData
          if (!caps.has('edit.rows') || !caps.has('edit.keyless')) {
            const red = where('red')
            if (red.id !== null) {
              expect(
                await failure(() =>
                  engine().data.apply(
                    s,
                    change('tags', {
                      op: 'update',
                      id: red.id as RecordId,
                      set: [{ field: ['weight'], value: '100' }],
                    }),
                  ),
                ),
              ).not.toBeNull()
            }
            expect(await exactCount(s, 'tags', { field: ['weight'], op: 'eq', value: '100' })).toBe(0)
            return
          }
          for (const r of rows) expect(r.id).not.toBeNull()
          const labelled = (label: string) =>
            exactCount(s, 'tags', { field: ['label'], op: 'eq', value: label })
          const weighing = (weight: string) =>
            exactCount(s, 'tags', { field: ['weight'], op: 'eq', value: weight })

          // one record among different ones
          const red = await engine().data.apply(
            s,
            change('tags', {
              op: 'update',
              id: idOf(where('red')),
              set: [{ field: ['weight'], value: '100' }],
            }),
          )
          expect(red.results[0]?.error).toBeUndefined()
          expect(await weighing('100')).toBe(1)
          expect(await labelled('red')).toBe(1)
          // the identity the record has now addresses it; the one it had does not any more
          const again = await engine().data.get(s, ref('tags'), red.results[0]?.id as RecordId)
          expect(again !== null && cells(again)).toEqual(['red', '100'])
          expect(
            await failure(() =>
              engine().data.apply(
                s,
                change('tags', {
                  op: 'update',
                  id: idOf(where('red')),
                  set: [{ field: ['weight'], value: '200' }],
                }),
              ),
            ),
          ).toBe('conflict')
          expect(await weighing('200')).toBe(0)

          // one of two records that are equal in every field
          const twin = await engine().data.apply(
            s,
            change('tags', {
              op: 'update',
              id: idOf(where('twin')),
              set: [{ field: ['label'], value: 'solo' }],
            }),
          )
          expect(twin.results[0]?.error).toBeUndefined()
          expect(await labelled('solo')).toBe(1)
          expect(await labelled('twin')).toBe(1)

          // a record with a null among its values
          const nameless = await engine().data.apply(
            s,
            change('tags', {
              op: 'update',
              id: idOf(where(null)),
              set: [{ field: ['label'], value: 'named' }],
            }),
          )
          expect(nameless.results[0]?.error).toBeUndefined()
          expect(await labelled('named')).toBe(1)
          expect(await exactCount(s, 'tags', { field: ['label'], op: 'isNull' })).toBe(0)

          const gone = await engine().data.apply(s, change('tags', { op: 'delete', id: idOf(where('blue')) }))
          expect(gone.results[0]?.error).toBeUndefined()
          expect(await labelled('blue')).toBe(0)
          expect(await exactCount(s, 'tags')).toBe(6)

          const added = await engine().data.apply(
            s,
            change('tags', {
              op: 'insert',
              values: [
                { field: ['label'], value: 'fresh' },
                { field: ['weight'], value: '11' },
              ],
            }),
          )
          expect(added.results[0]?.error).toBeUndefined()
          expect(await labelled('fresh')).toBe(1)
          expect(await exactCount(s, 'tags')).toBe(7)
        })
      })

      check('edits exactly the keyless record it was given, not one that only compares equal', async () => {
        if (!caps.has('edit.rows') || !caps.has('edit.keyless')) return
        await using(async (s) => {
          const state = async () =>
            Object.fromEntries(
              (await browseAll(s, 'echoes')).map((r) => [cells(r)[0] as string, cells(r)[1]]),
            )
          let n = 1
          for (const word of NEAR_TWINS) {
            n++
            const rows = await browseAll(s, 'echoes')
            expect(rows).toHaveLength(NEAR_TWINS.length)
            const record = rows.find((r) => cells(r)[0] === word)
            expect(record, `the record ${JSON.stringify(word)} is read back as written`).toBeDefined()
            const before = await state()
            const res = await engine().data.apply(
              s,
              change('echoes', {
                op: 'update',
                id: idOf(record as RecordData),
                set: [{ field: ['n'], value: String(n) }],
              }),
            )
            expect(res.results[0]?.error).toBeUndefined()
            expect(await state(), `after the edit of ${JSON.stringify(word)}`).toEqual({
              ...before,
              [word]: String(n),
            })
          }
          // the same for a delete: the last one goes, the other two stay
          const last = NEAR_TWINS[NEAR_TWINS.length - 1] as string
          const rows = await browseAll(s, 'echoes')
          const gone = await engine().data.apply(
            s,
            change('echoes', {
              op: 'delete',
              id: idOf(rows.find((r) => cells(r)[0] === last) as RecordData),
            }),
          )
          expect(gone.results[0]?.error).toBeUndefined()
          expect(Object.keys(await state()).sort()).toEqual(NEAR_TWINS.filter((w) => w !== last).sort())
        })
      })

      check('takes a value for a field numbered on request only in an insert that says so', async () => {
        if (!caps.has('edit.explicitIdentity')) {
          expect(loaded.numbered).toBeUndefined()
          return
        }
        expect(caps.has('edit.rows')).toBe(true)
        const numbered = loaded.numbered as ObjectRef
        expect(numbered, 'the loader makes a numbered container').toBeDefined()
        await using(async (s) => {
          const form = await engine().data.insertForm(s, numbered)
          const id = form.fields.find((f) => f.path[0] === 'id')
          expect(id?.identity).toBe('on-request')
          expect(id?.initial).toBe('default')
          const insert = (values: Record<string, string>, explicitIdentity?: boolean) =>
            engine().data.apply(
              s,
              {
                container: numbered,
                changes: [
                  {
                    op: 'insert',
                    values: Object.entries(values).map(([k, value]) => ({ field: [k], value })),
                    ...(explicitIdentity === undefined ? {} : { explicitIdentity }),
                  },
                ],
              },
              { returning: true },
            )
          const first = await insert({ name: 'numbered by the engine' })
          expect(first.results[0]?.error).toBeUndefined()
          expect(first.results[0]?.id).not.toBeNull()
          expect(await failure(() => insert({ id: '4711', name: 'not asked for' }))).toBe('invalid-value')
          const given = await insert({ id: '4711', name: 'asked for' }, true)
          expect(given.results[0]?.error).toBeUndefined()
          const got = await engine().data.get(s, numbered, given.results[0]?.id as RecordId)
          expect(got !== null && cells(got).slice(0, 2)).toEqual(['4711', 'asked for'])
          // the switch is the insert's alone: the next one is numbered by the engine again
          const next = await insert({ name: 'numbered again' })
          expect(next.results[0]?.error).toBeUndefined()
          expect(
            (await engine().data.count(s, { container: numbered, filter: null, mode: 'exact' })).value,
          ).toBe(3)
        })
      })

      check('applies a change made on a version of a record only to that version', async () => {
        await using(async (s) => {
          if (!caps.has('edit.version')) {
            expect(loaded.versioned).toBeUndefined()
            for (const r of await browseAll(s, 'items')) expect(r.version).toBeUndefined()
            return
          }
          const versioned = loaded.versioned as ObjectRef
          expect(versioned, 'the loader makes a versioned container').toBeDefined()
          const read = async () =>
            (await all(s, { container: versioned, filter: null, sort: [] }, 50)).records[0] as RecordData
          const before = await read()
          expect(typeof before.version).toBe('string')
          expect(before.version).not.toBe('')
          const update = (version: string, name: string) =>
            engine().data.apply(s, {
              container: versioned,
              changes: [{ op: 'update', id: idOf(before), version, set: [{ field: ['name'], value: name }] }],
            })
          const ok = await update(before.version as string, 'second')
          expect(ok.results[0]?.error).toBeUndefined()
          const after = await read()
          expect(after.version).not.toBe(before.version)
          // the version that was read first is no longer the record's
          expect(await failure(() => update(before.version as string, 'third'))).toBe('conflict')
          expect(
            await failure(() =>
              engine().data.apply(s, {
                container: versioned,
                changes: [{ op: 'delete', id: idOf(before), version: before.version as string }],
              }),
            ),
          ).toBe('conflict')
          const still = await read()
          expect(cells(still)[1]).toBe('second')
          // without a version the change is unconditional, as everywhere else
          const plainUpdate = await engine().data.apply(s, {
            container: versioned,
            changes: [{ op: 'update', id: idOf(before), set: [{ field: ['name'], value: 'fourth' }] }],
          })
          expect(plainUpdate.results[0]?.error).toBeUndefined()
          const whole = await engine().data.get(s, versioned, idOf(before))
          expect(whole?.version).toBe((await read()).version)
        })
      })

      check(
        'reads, filters and writes through names and values no statement could carry unquoted',
        async () => {
          await using(async (s) => {
            const rows = await browseAll(s, HOSTILE_CONTAINER, {
              field: [HOSTILE_FIELD],
              op: 'eq',
              value: HOSTILE_VALUE,
            })
            expect(rows.map((r) => cells(r))).toEqual([['1', HOSTILE_VALUE]])
            const sorted = await all(s, {
              container: ref(HOSTILE_CONTAINER),
              filter: { field: [HOSTILE_FIELD], op: 'isNull' },
              sort: [{ field: [HOSTILE_FIELD], dir: 'desc' }],
            })
            expect(sorted.records.map((r) => cells(r)[0])).toEqual(['2'])
            if (!caps.has('edit.rows')) return
            const next = `${HOSTILE_VALUE}\n\t\u0001' OR ''='`
            const res = await engine().data.apply(
              s,
              change(HOSTILE_CONTAINER, {
                op: 'update',
                id: idOf(rows[0] as RecordData),
                set: [{ field: [HOSTILE_FIELD], value: next }],
              }),
            )
            expect(res.results[0]?.error).toBeUndefined()
            const after = await engine().data.get(s, ref(HOSTILE_CONTAINER), res.results[0]?.id as RecordId)
            expect(after !== null && cells(after)).toEqual(['1', next])
            expect(await exactCount(s, HOSTILE_CONTAINER)).toBe(2)
          })
        },
      )
    })

    // ── Types ──────────────────────────────────────────────────────────────────────────────────

    describe('type catalogue and cell fidelity', () => {
      let typed: TypedFixture
      let listed: string[]
      let infos: Map<string, TypeInfo>

      beforeAll(async () => {
        await using(async (s) => {
          const groups = await engine().types.list(s, loaded.namespace)
          plain(groups)
          listed = [...new Set(groups.flatMap((g) => g.types.map((t) => t.nativeType)))]
          infos = new Map()
          for (const t of listed) infos.set(t, await engine().types.describe(s, loaded.namespace, t))
        })
        typed = await target.loadTyped(listed)
      }, 180_000)

      check('lists types in labelled groups and describes each of them', () => {
        expect(listed.length).toBeGreaterThan(5)
        for (const [nativeType, info] of infos) {
          plain(info)
          expect(info.nativeType, nativeType).toBe(nativeType)
          expect(REPRESENTATIONS).toContain(info.rep)
          expect(TYPE_EDITORS).toContain(info.editor)
          expect(new Set(info.operators.map((o) => o.op)).size).toBe(info.operators.length)
          for (const o of info.operators) {
            expect(o.op).not.toBe('')
            expect(o.label).not.toBe('')
            expect([0, 1, 2, 'list']).toContain(o.operands)
          }
          for (const f of info.functions) {
            expect(f.name).not.toBe('')
            expect(typeof f.takesValue).toBe('boolean')
          }
          expect(typeof info.alignRight).toBe('boolean')
        }
      })

      check('describes a type it has never heard of as opaque, without failing', async () => {
        await using(async (s) => {
          const info = await engine().types.describe(s, loaded.namespace, 'no_such_type_zz')
          expect(info.rep).toBe('opaque')
          expect(info.editor).toBe('text')
          expect((await engine().types.describe(s, loaded.namespace, '')).rep).toBe('opaque')
        })
      })

      check('has a field or a stated reason for every listed type', () => {
        const covered = new Set([...typed.fields.map((f) => f.listed), ...typed.skipped.map((x) => x.listed)])
        expect(listed.filter((t) => !covered.has(t))).toEqual([])
        for (const x of typed.skipped) expect(x.reason).not.toBe('')
        for (const f of typed.fields) expect(f.samples.length).toBeGreaterThan(0)
        // the skip-list is the coverage number: it is printed with the run
        console.info(
          `[conformance:${name}] ${typed.fields.length} of ${listed.length} listed types written and read back` +
            (typed.skipped.length > 0
              ? `; skipped: ${typed.skipped.map((x) => `${x.listed} (${x.reason})`).join(', ')}`
              : ''),
        )
      })

      check(
        'gives the same representation for a field in the catalogue, in a page and in the type catalogue',
        async () => {
          await using(async (s) => {
            const d = await engine().catalog.describe(s, typed.container)
            const p = await engine().data.browse(s, {
              container: typed.container,
              filter: null,
              sort: [],
              page: caps.has('paging.offset') ? page(0, 1) : { after: null, limit: 1 },
            })
            for (const f of typed.fields) {
              const field = d.fields.find((x) => x.path.length === 1 && x.path[0] === f.field)
              expect(field, `field ${f.field}`).toBeDefined()
              const column = p.columns?.find((c) => c.name === f.field)
              expect(column?.rep, `page column of ${f.listed}`).toBe(field?.rep)
              expect(column?.nativeType, `page column of ${f.listed}`).toBe(field?.nativeType)
              const info = await engine().types.describe(s, loaded.namespace, field?.nativeType ?? '')
              expect(info.rep, `type catalogue for ${field?.nativeType} (${f.listed})`).toBe(field?.rep)
            }
          })
        },
      )

      check('describes a field of a user-defined type as the type it is made of', async () => {
        await using(async (s) => {
          const d = await engine().catalog.describe(s, typed.container)
          for (const f of typed.fields) {
            if (f.userType === undefined) continue
            const field = d.fields.find((x) => x.path.length === 1 && x.path[0] === f.field)
            expect(field?.nativeType, `the catalogue names the type of ${f.field}`).toBe(f.userType)
            const info = await engine().types.describe(s, loaded.namespace, f.userType)
            const base = infos.get(f.listed) as TypeInfo
            expect(info.nativeType).toBe(f.userType)
            expect(info.rep, `${f.userType} over ${f.listed}`).toBe(base.rep)
            expect(info.rep).not.toBe('opaque')
            expect(info.editor).toBe(base.editor)
            expect(info.operators.map((o) => o.op)).toEqual(base.operators.map((o) => o.op))
          }
        })
      })

      check('has a sample of every approximate number that six digits cannot print', () => {
        // a value printed with a fixed number of digits (the %g of C, six of them) reads back as
        // another number: the loader must offer one sample per such type that would show it
        const needsMore = (text: string) => {
          const v = Number(text)
          return Number.isFinite(v) && Number(v.toPrecision(6)) !== v
        }
        for (const f of typed.fields) {
          if (infos.get(f.listed)?.rep !== 'float') continue
          const texts = f.samples.map((x) => x.value).filter((v): v is string => typeof v === 'string')
          expect(texts.some(needsMore), `${f.listed}: no sample with more than six significant digits`).toBe(
            true,
          )
        }
      })

      // The two matrices below collect every failing row before they fail: a run shows the whole
      // picture of an engine, not its first gap.
      const show = (c: unknown) => JSON.stringify(c)
      const reason = (e: unknown) => engine().connector.normaliseError(e)?.message ?? String(e)

      check(
        'writes every sample of every type and reads the server text back unchanged',
        async () => {
          if (!caps.has('edit.rows')) return
          const failures: string[] = []
          await using(async (s) => {
            const form = await engine().data.insertForm(s, typed.container)
            let key = 0
            for (const f of typed.fields) {
              const index = form.fields.findIndex((x) => x.path[0] === f.field)
              for (const sample of f.samples) {
                key++
                const at = `${f.listed} ← ${show(sample.value)}`
                const expected = sample.stored === undefined ? sample.value : sample.stored
                try {
                  const res = await engine().data.apply(s, {
                    container: typed.container,
                    changes: [
                      {
                        op: 'insert',
                        values: [
                          { field: [typed.key], value: String(key) },
                          { field: [f.field], value: sample.value },
                        ],
                      },
                    ],
                  })
                  const result = res.results[0]
                  if (result?.error !== undefined) {
                    failures.push(`${at}: ${result.error.message}`)
                    continue
                  }
                  if (result?.id == null) {
                    failures.push(`${at}: the inserted record has no identity`)
                    continue
                  }
                  const got = await engine().data.get(s, typed.container, result.id)
                  const whole = got === null ? undefined : cells(got)[index]
                  if (show(whole) !== show(expected)) {
                    failures.push(`${at}: read back ${show(whole)}, expected ${show(expected)}`)
                  }
                  if (whole !== undefined && !isCell(whole)) failures.push(`${at}: not a cell`)
                  const p = await engine().data.browse(s, {
                    container: typed.container,
                    filter: { field: [typed.key], op: 'eq', value: String(key) },
                    sort: [],
                    page: caps.has('paging.offset') ? page(0, 2) : { after: null, limit: 2 },
                    projection: [[f.field]],
                  })
                  const paged = p.records[0] === undefined ? undefined : cells(p.records[0])[0]
                  if (show(paged) !== show(expected)) {
                    failures.push(`${at}: a page shows ${show(paged)}, expected ${show(expected)}`)
                  }
                } catch (e) {
                  failures.push(`${at}: ${reason(e)}`)
                }
              }
            }
            expect(key).toBeGreaterThan(0)
          })
          expect(failures).toEqual([])
        },
        600_000,
      )

      check(
        'compiles every operator a type declares, and finds a record by its own value',
        async () => {
          if (!caps.has('edit.rows')) return
          // an empty container again: a type whose values are unique takes its sample once
          typed = await target.loadTyped(listed)
          const failures: string[] = []
          await using(async (s) => {
            const d = await engine().catalog.describe(s, typed.container)
            let key = 100_000
            for (const f of typed.fields) {
              const field = d.fields.find((x) => x.path[0] === f.field)
              const info = await engine().types.describe(s, loaded.namespace, field?.nativeType ?? '')
              const sample = f.samples[0]
              if (sample === undefined) continue
              key++
              const inserted = await failure(() =>
                engine().data.apply(s, {
                  container: typed.container,
                  changes: [
                    {
                      op: 'insert',
                      values: [
                        { field: [typed.key], value: String(key) },
                        { field: [f.field], value: sample.value },
                      ],
                    },
                  ],
                }),
              )
              if (inserted !== null) {
                failures.push(`${f.listed}: the sample could not be written (${inserted})`)
                continue
              }
              for (const o of info.operators) {
                const given = f.operands?.[o.op]
                const one = (given !== undefined && !Array.isArray(given) ? given : sample.value) as Cell
                const many = (Array.isArray(given) ? given : [sample.value, sample.value]) as Cell[]
                const test: Filter =
                  o.operands === 0
                    ? { field: [f.field], op: o.op }
                    : o.operands === 1
                      ? { field: [f.field], op: o.op, value: one }
                      : { field: [f.field], op: o.op, values: o.operands === 2 ? many.slice(0, 2) : many }
                const at = `${f.listed} ${o.op}`
                try {
                  const { records } = await all(
                    s,
                    {
                      container: typed.container,
                      filter: { and: [test, { field: [typed.key], op: 'eq', value: String(key) }] },
                      sort: [],
                    },
                    10,
                  )
                  const found = records.length
                  if (o.op === 'eq' && sample.inexact !== true && given === undefined && found !== 1) {
                    failures.push(`${at}: does not find the record by the value written`)
                  }
                  if (o.op === 'isNotNull' && found !== 1) failures.push(`${at}: found ${found}`)
                  if (o.op === 'isNull' && found !== 0) failures.push(`${at}: found ${found}`)
                } catch (e) {
                  failures.push(`${at}: ${reason(e)}`)
                }
              }
            }
          })
          expect(failures).toEqual([])
        },
        600_000,
      )
    })

    // ── Native queries, errors, cancel ─────────────────────────────────────────────────────────

    describe('native queries and errors', () => {
      check(
        'runs a native query and yields columns, rows and an end, in order and as plain data',
        async () => {
          await using(async (s) => {
            const items = await collect(
              s.execute({ language: target.native.language, text: target.native.selectOne }),
            )
            plain(items)
            expect(items.map((i) => i.kind)).toEqual(['columns', 'rows', 'done'])
            const rows = items.find((i) => i.kind === 'rows')
            expect(rows?.kind === 'rows' && rows.rows).toEqual([['1']])
            const columns = items.find((i) => i.kind === 'columns')
            expect(columns?.kind === 'columns' && columns.columns).toHaveLength(1)
          })
        },
      )

      check('yields a statement that fails as an error item, never as a rejection', async () => {
        await using(async (s) => {
          const items = await collect(
            s.execute({ language: target.native.language, text: target.native.syntaxError }),
          )
          plain(items)
          const last = items[items.length - 1]
          expect(last?.kind).toBe('error')
          if (last?.kind !== 'error') return
          expect(isEngineError(last.error)).toBe(true)
          expect(last.error.kind).toBe('syntax')
          expect(last.error.engine).toBe(engine().id)
          expect(last.error.message).not.toBe('')
        })
      })

      check('names the containers a statement would change, where the language can tell', async () => {
        const lang = engine().feature('queryLanguage')
        const samples = target.native.changing?.(ref('items'))
        if (lang?.changes === undefined) {
          // absent, never a member that answers nothing for everything
          expect(samples).toBeUndefined()
          return
        }
        expect(samples, 'the target gives statements for `changes`').toBeDefined()
        const names = (r: ObjectRef) => r.path.map((p) => p.name)
        await using(async (s) => {
          const changes = lang.changes as NonNullable<typeof lang.changes>
          for (const sample of samples ?? []) {
            const found = await changes(sample.text, s)
            plain(found)
            expect(found, sample.text).toHaveLength(1)
            expect(found[0]?.effect, sample.text).toBe(sample.effect)
            expect(found[0]?.operation, sample.text).toMatch(/^[A-Z][A-Z ]*$/)
            expect(names(found[0]?.container as ObjectRef), sample.text).toEqual(names(ref('items')))
            expect(found[0]?.container.server).toBe(ref('items').server)
          }
          // a statement that reads changes nothing, and one that cannot be read is not a rejection
          expect(await changes(target.native.selectOne, s)).toEqual([])
          expect(await changes(target.native.syntaxError, s)).toEqual([])
          expect(await changes('', s)).toEqual([])
        })
      })

      check('names the line a statement failed on, where the server names a place', async () => {
        await using(async (s) => {
          const syntax = await collect(
            s.execute({ language: target.native.language, text: target.native.syntaxError }),
          )
          const failed = syntax[syntax.length - 1]
          if (failed?.kind === 'error') {
            const { line, position } = failed.error
            expect(line === null || (Number.isInteger(line) && line >= 1)).toBe(true)
            expect(position === null || (Number.isInteger(position) && position >= 0)).toBe(true)
          }
          const sample = target.native.failsOnLine
          if (sample === undefined) return
          const items = await collect(s.execute({ language: target.native.language, text: sample.text }))
          const last = items[items.length - 1]
          expect(last?.kind).toBe('error')
          if (last?.kind !== 'error') return
          const at =
            last.error.line ??
            (last.error.position === null
              ? null
              : sample.text.slice(0, last.error.position).split('\n').length)
          expect(at).toBe(sample.line)
        })
      })

      check('binds parameters as text, as null and as bytes', async () => {
        const echo = target.native.echo
        if (echo === undefined) return
        await using(async (s) => {
          const one = async (text: string, param: Cell) => {
            const items = await collect(
              s.execute({ language: target.native.language, text, params: [param] }),
            )
            const error = items.find((i) => i.kind === 'error')
            expect(error, JSON.stringify(error)).toBeUndefined()
            const rows = items.flatMap((i) => (i.kind === 'rows' ? i.rows : []))
            expect(rows).toHaveLength(1)
            return (rows[0] as Cell[])[0]
          }
          expect(await one(echo.text, HOSTILE_VALUE)).toBe(HOSTILE_VALUE)
          expect(await one(echo.text, null)).toBeNull()
          const bytes: Cell = { b64: 'AAH/Jw==', bytes: 4 }
          expect(await one(echo.bytes, bytes)).toEqual(bytes)
          // a cell that is not one value cannot be bound: an error of the input, thrown or yielded
          let kind: string | null = null
          try {
            const items = await collect(
              s.execute({ language: target.native.language, text: echo.text, params: [{ list: ['a'] }] }),
            )
            const last = items[items.length - 1]
            if (last?.kind === 'error') kind = last.error.kind
          } catch (e) {
            kind = engine().connector.normaliseError(e)?.kind ?? null
          }
          expect(kind).toBe('invalid-value')
        })
      })

      check('rejects a query in a language the engine does not have', async () => {
        await using(async (s) => {
          await expect(collect(s.execute({ language: 'no-such-language', text: 'x' }))).rejects.toBeDefined()
        })
      })

      check('normalises only database errors', () => {
        expect(engine().connector.normaliseError(new Error('not a database error'))).toBeNull()
        expect(engine().connector.normaliseError('text')).toBeNull()
        expect(engine().connector.normaliseError(null)).toBeNull()
        expect(engine().connector.normaliseError(undefined)).toBeNull()
      })

      check('fails to open a session in a namespace that is not there with a not-found error', async () => {
        const missing: Scope = {
          level: 'namespace',
          path: loaded.namespace.path.map((seg, i) =>
            i === 0 ? { kind: seg.kind, name: 'no_such_namespace_zz' } : seg,
          ),
        }
        let thrown: unknown = null
        const s = await engine()
          .connector.open(target.request(missing))
          .catch((e: unknown) => {
            thrown = e
            return null
          })
        s?.release()
        expect(thrown).not.toBeNull()
        expect(engine().connector.normaliseError(thrown)?.kind).toBe('not-found')
      })

      check('runs a read-only statement that reads, and leaves no transaction open', async () => {
        if (!caps.has('query.readOnly')) return
        await using(async (s) => {
          const items = await collect(
            s.execute(
              { language: target.native.language, text: target.native.selectOne },
              { readOnly: true },
            ),
          )
          plain(items)
          expect(items.map((i) => i.kind)).toEqual(['columns', 'rows', 'done'])
          const rows = items.find((i) => i.kind === 'rows')
          expect(rows?.kind === 'rows' && rows.rows).toEqual([['1']])
          expect(s.transaction === null || s.transaction === 'idle').toBe(true)
        })
      })

      check('refuses the change of a read-only statement and changes nothing', async () => {
        if (!caps.has('query.readOnly')) return
        await using(async (s) => {
          const before = await exactCount(s, 'tags')
          expect(before).toBeGreaterThan(0)
          const items = await collect(
            s.execute(
              { language: target.native.language, text: target.native.removeTags },
              { readOnly: true },
            ),
          )
          plain(items)
          const last = items[items.length - 1]
          expect(last?.kind).toBe('error')
          if (last?.kind !== 'error') return
          expect(isEngineError(last.error)).toBe(true)
          expect(last.error.kind).toBe('permission')
          expect(s.transaction === null || s.transaction === 'idle').toBe(true)
          expect(await exactCount(s, 'tags')).toBe(before)
          // the session is what it was: the next statement, not asked to be read-only, is not
          const next = await collect(
            s.execute({ language: target.native.language, text: target.native.selectOne }),
          )
          expect(next.map((i) => i.kind)).toEqual(['columns', 'rows', 'done'])
        })
      })

      check('runs nothing of a read-only text that holds more than one statement', async () => {
        if (!caps.has('query.readOnly')) return
        const text = target.native.readThenRemove
        expect(text, 'an engine with query.readOnly gives native.readThenRemove').toBeDefined()
        if (text === undefined) return
        await using(async (s) => {
          const before = await exactCount(s, 'tags')
          const items = await collect(
            s.execute({ language: target.native.language, text }, { readOnly: true }),
          )
          expect(items.map((i) => i.kind)).toEqual(['error'])
          expect(await exactCount(s, 'tags')).toBe(before)
          // the text is two statements: the first alone does run
          const first = engine().feature('queryLanguage')?.split(text, s)[0]?.text
          if (first !== undefined) {
            const alone = await collect(
              s.execute({ language: target.native.language, text: first }, { readOnly: true }),
            )
            expect(alone.map((i) => i.kind)).toEqual(['columns', 'rows', 'done'])
          }
        })
      })

      check('runs nothing read-only on a connection that cannot keep a statement from changing', async () => {
        if (caps.has('query.readOnly')) return
        await using(async (s) => {
          const before = await exactCount(s, 'tags')
          for (const text of [target.native.removeTags, target.native.selectOne]) {
            const items = await collect(
              s.execute({ language: target.native.language, text }, { readOnly: true }),
            )
            plain(items)
            expect(items.map((i) => i.kind)).toEqual(['error'])
            const only = items[0]
            expect(only?.kind === 'error' && isEngineError(only.error)).toBe(true)
          }
          expect(await exactCount(s, 'tags')).toBe(before)
        })
      })

      check(
        'cancels a running statement while it is being read',
        async () => {
          if (!caps.has('query.cancel')) return
          const req = target.request(scope)
          const s = await engine().connector.openDedicated(req)
          try {
            const started = Date.now()
            const running = collect(s.execute({ language: target.native.language, text: target.native.slow }))
            await new Promise((resolve) => setTimeout(resolve, 700))
            await engine().connector.cancel(req, s.target)
            const items = await running
            expect(Date.now() - started).toBeLessThan(12_000)
            const last = items[items.length - 1]
            expect(last?.kind).toBe('error')
            expect(last?.kind === 'error' && last.error.kind).toBe('cancelled')
          } finally {
            s.destroy()
          }
        },
        30_000,
      )
    })

    it('declares as known violations only tests of this suite', () => {
      expect(Object.keys(violations).filter((title) => !titles.has(title))).toEqual([])
    })
  })
}
