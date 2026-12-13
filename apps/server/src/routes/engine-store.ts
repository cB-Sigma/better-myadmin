import {
  type EngineCentralColumn,
  EngineCentralColumnAdd,
  EngineCentralColumnUpdate,
  type EngineCentralColumns,
  EngineCentralColumnsDelete,
  EngineCentralColumnsOfContainer,
  EngineCentralColumnsQuery,
  type EngineCentralColumnsResult,
  type EngineStoreOk,
  type EngineTrackedTables,
  EngineTrackingCreate,
  EngineTrackingDelete,
  EngineTrackingEntryDelete,
  type EngineTrackingPage,
  type EngineTrackingReport,
  EngineTrackingReportRequest,
  EngineTrackingToggle,
  type EngineTransformationPlugin,
  EngineTransformationSave,
  type EngineTransformations,
} from '@bettermyadmin/contracts'
import type { ChangeSet, FieldValue, ObjectRef } from '@bettermyadmin/engine-api'
import type { ContainerDescription, Scope } from '@bettermyadmin/engine-api/server'
import { sprintf } from '@bettermyadmin/i18n'
import type { LocalSharedStore, TrackingVersion } from '@bettermyadmin/metadata'
import {
  TRANSFORMATION_PLUGINS,
  type TransformationPlugin,
  applyInputTransformation,
  findTransformationPlugin,
  parseTransformationOptions,
} from '@bettermyadmin/transformations'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { type EngineCtx, withEngine } from '../engines/http.ts'
import { sharedStore, storeNames } from '../engines/tracking.ts'
import { BmaError, ForbiddenError, NotFoundError, ValidationError } from '../http/errors.ts'
import { parse, parseJson } from '../http/validate.ts'
import { phpRegex } from '../util/php-regex.ts'
import type { ServerEnv } from './server.ts'

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

/**
 * The plugins a server of the engine-neutral pages does not offer: they need a program on the
 * server, a file upload, a link to the server's wrapper of one cell (the image and download
 * plugins), or they write a value in MySQL's own notation.
 */
const NOT_NEUTRAL = new Set([
  'Output/Text_Plain_External',
  'Output/Application_Octetstream_Download',
  'Output/Image_JPEG_Inline',
  'Output/Image_JPEG_Link',
  'Output/Image_PNG_Inline',
  'Input/Image_JPEG_Upload',
  'Input/Text_Plain_FileUpload',
  'Input/Text_Plain_Iptobinary',
  // editors of the MySQL insert form
  'Input/Text_Plain_JsonEditor',
  'Input/Text_Plain_SqlEditor',
  'Input/Text_Plain_XmlEditor',
])

/** The plugins of one side that a neutral server offers. */
export function neutralPlugins(side: 'display' | 'input'): TransformationPlugin[] {
  const list = TRANSFORMATION_PLUGINS.filter((p) => !NOT_NEUTRAL.has(p.file))
  // the order of Transformations::getAvailableMimeTypes: the plugins of the side, then those of both
  return side === 'display'
    ? list.filter((p) => p.kind !== 'input')
    : [...list.filter((p) => p.kind === 'input'), ...list.filter((p) => p.kind === 'both')]
}

/**
 * The changes of a request with the input transformations of the container's columns applied to
 * the values typed for them (pma: ReplaceController, IOTransformationsPlugin::applyTransformation).
 * A value an input transformation refuses fails the request and nothing is written.
 */
export function withInputTransformations(
  c: Ctx,
  ref: ObjectRef,
  changes: ChangeSet['changes'],
): ChangeSet['changes'] {
  const shared = sharedStore(c)
  if (shared === null) return changes
  const { db, key } = storeNames(ref)
  const stored = shared.transformations(db, key)
  const active = Object.entries(stored).filter(
    ([, t]) => t.inputTransformation !== '' && offered('input', t.inputTransformation),
  )
  if (active.length === 0) return changes
  const tr = c.get('tr')
  const errors: string[] = []
  const value = (fv: FieldValue, row: number): FieldValue => {
    const t = fv.field.length === 1 ? stored[fv.field[0] as string] : undefined
    if (t === undefined || typeof fv.value !== 'string' || fv.fn !== undefined || fv.useDefault === true)
      return fv
    if (t.inputTransformation === '' || !offered('input', t.inputTransformation)) return fv
    const res = applyInputTransformation(
      t.inputTransformation,
      fv.value,
      parseTransformationOptions(t.inputTransformationOptions),
      {
        t: (m) => tr.gettext(m),
        pregMatch: (pattern, subject) => {
          const re = phpRegex(pattern)
          return re === null ? null : re.test(subject)
        },
      },
    )
    if (!res.success) {
      errors.push(
        sprintf(
          tr.gettext('Row: %1$s, Column: %2$s, Error: %3$s'),
          String(row),
          fv.field[0] as string,
          // the plugin's message is written for HTML; the API's is text
          htmlspecialcharsDecode(res.error),
        ),
      )
    }
    return { ...fv, value: res.value }
  }
  const out = changes.map((ch, i) =>
    ch.op === 'insert'
      ? { ...ch, values: ch.values.map((v) => value(v, i + 1)) }
      : ch.op === 'update'
        ? { ...ch, set: ch.set.map((v) => value(v, i + 1)) }
        : ch,
  )
  if (errors.length > 0) throw new ValidationError(errors.join('\n'))
  return out
}

const htmlspecialcharsDecode = (s: string): string =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&amp;', '&')

/** Whether a stored plugin name is one a neutral server offers for that side ('' is "none"). */
function offered(side: 'display' | 'input', file: string): boolean {
  if (file === '') return true
  const p = findTransformationPlugin(file)
  return p !== null && neutralPlugins(side).some((x) => x.file === p.file)
}

class NoStore extends BmaError {
  constructor(c: Ctx) {
    super(
      'UNSUPPORTED',
      // i18n-new: API error: the feature needs BetterMyAdmin's own store (the DataDir directive)
      c
        .get('tr')
        .gettext('This needs the local store of BetterMyAdmin, which is switched off (DataDir is empty).'),
      404,
      { capability: 'store' },
    )
  }
}

/**
 * Who sets a container's transformations: what a column shows and accepts is part of its definition,
 * so it is for those who may change the container, as phpMyAdmin sets it in the column's form.
 * An engine with a form to alter this kind says who may (`alter`); one without is asked who may
 * write its records.
 */
function maySetTransformations(ctx: EngineCtx, d: ContainerDescription): boolean {
  const kinds = ctx.engine.feature('ddl')?.kinds(ctx.session) ?? []
  const alters = kinds.some((k) => k.kind === d.kind && (k.actions as readonly string[]).includes('alter'))
  if (alters) return d.features.includes('alter')
  return ['insert', 'update', 'delete'].some((f) => d.features.includes(f))
}

const needStore = (c: Ctx): LocalSharedStore => {
  const shared = sharedStore(c)
  if (shared === null) throw new NoStore(c)
  return shared
}

/** The description of the container, when the login may read its records: what tracking shows of it. */
async function readable(c: Ctx, ctx: EngineCtx, ref: ObjectRef): Promise<ContainerDescription> {
  const d = await ctx.engine.catalog.describe(ctx.session, ref)
  if (!d.features.includes('browse')) {
    throw new ForbiddenError(
      // i18n-new: API error: the tracking log of a table holds its data
      c
        .get('tr')
        .gettext('Your account may not read this table, so it may not see or change its tracking.'),
    )
  }
  return d
}

const version = (v: TrackingVersion) => ({
  version: v.version,
  createdAt: v.createdAt,
  updatedAt: v.updatedAt,
  createdBy: v.createdBy,
  structure: v.structure,
  data: v.data,
  active: v.active,
})

function snapshotOf(d: ContainerDescription): NonNullable<EngineTrackingReport['snapshot']> {
  return {
    columns: d.fields
      .filter((f) => f.path.length === 1)
      .map((f) => ({
        name: f.path[0] as string,
        type: f.nativeType,
        nullable: f.nullable,
        default: f.default,
      })),
    indexes: d.indexes.map((i) => ({
      name: i.name,
      unique: i.unique,
      columns: i.fields.map((f) => (f === null ? '…' : f.join('.'))),
    })),
  }
}

function parsedSnapshot(text: string): EngineTrackingReport['snapshot'] {
  try {
    const v = JSON.parse(text) as EngineTrackingReport['snapshot']
    return v !== null && typeof v === 'object' && Array.isArray(v.columns) && Array.isArray(v.indexes)
      ? v
      : null
  } catch {
    return null
  }
}

function paramsOf(text: string | null): (string | null)[] | null {
  if (text === null) return null
  try {
    const v: unknown = JSON.parse(text)
    if (!Array.isArray(v)) return null
    // a value is shown as text: bytes and tagged cells by what they are
    return v.map((x) => (x === null ? null : typeof x === 'string' ? x : JSON.stringify(x)))
  } catch {
    return null
  }
}

/**
 * The central list of columns, the transformations of a table's columns and tracking, for the
 * servers of the engine-neutral pages: kept in the local store (packages/metadata local-shared.ts),
 * shared by everyone who can open the database. Nothing here knows an engine.
 */
export function registerStoreRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  at: {
    containers: readonly string[]
    atContainer: (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>
    container: (c: Ctx) => { scope: Scope; ref: ObjectRef }
  },
): void {
  const tr = (c: Ctx) => c.get('tr')
  const databaseOf = (c: Ctx): { db: string; scope: Scope } => {
    const db = c.req.param('db') ?? ''
    return { db, scope: { level: 'namespace', path: [{ kind: 'database', name: db }] } }
  }
  /** Runs `fn` once the login has opened the database: the lists of a database are for those who can. */
  const inDatabase = <T>(c: Ctx, fn: (db: string, ctx: EngineCtx) => Promise<T> | T): Promise<T> => {
    const { db, scope } = databaseOf(c)
    return withEngine(c, scope, async (ctx) => fn(db, ctx))
  }

  // ── central columns ────────────────────────────────────────────────────────────────────────

  /** GET databases/:db/central-columns: a page of the list */
  routes.get(
    '/databases/:db/central-columns',
    neutral(async (c) => {
      const q = parse(EngineCentralColumnsQuery, c.req.query())
      const body: EngineCentralColumns = await inDatabase(c, (db) => {
        const shared = sharedStore(c)
        if (shared === null) return { available: false, columns: [], total: 0, pos: 0, limit: q.limit }
        const page = shared.centralColumns(db, { pos: q.pos, limit: q.limit, filter: q.filter })
        return { available: true, ...page, pos: q.pos, limit: q.limit }
      })
      return c.json(body)
    }),
  )

  const result = (
    ok: boolean,
    changed: string[],
    skipped: string[],
    message: string,
  ): EngineCentralColumnsResult => ({ ok, changed, skipped, message })
  const exists = (c: Ctx, names: readonly string[]) =>
    sprintf(tr(c).gettext('Could not add %1$s as they already exist in central list!'), names.join(','))

  /** POST databases/:db/central-columns: one column, written by hand */
  routes.post(
    '/databases/:db/central-columns',
    neutral(async (c) => {
      const req = await parseJson(c, EngineCentralColumnAdd)
      const body = await inDatabase(c, (db) => {
        const r = needStore(c).addCentralColumns(db, [req.column])
        return r.added.length > 0
          ? result(true, r.added, [], tr(c).gettext('Success!'))
          : result(false, [], r.existing, exists(c, r.existing))
      })
      return c.json(body)
    }),
  )

  /** POST databases/:db/central-columns/update: a column of the list, maybe under a new name */
  routes.post(
    '/databases/:db/central-columns/update',
    neutral(async (c) => {
      const req = await parseJson(c, EngineCentralColumnUpdate)
      const body = await inDatabase(c, (db) => {
        const r = needStore(c).updateCentralColumn(db, req.original, req.column)
        // i18n-new: API error (phpMyAdmin has no JSON API)
        // i18n-new: the tracking version or entry asked for does not exist
        if (r === 'missing') throw new NotFoundError(tr(c).gettext('Not found.'))
        return r === 'taken'
          ? result(false, [], [req.column.name], exists(c, [req.column.name]))
          : result(true, [req.column.name], [], tr(c).gettext('Success!'))
      })
      return c.json(body)
    }),
  )

  /** POST databases/:db/central-columns/delete */
  routes.post(
    '/databases/:db/central-columns/delete',
    neutral(async (c) => {
      const req = await parseJson(c, EngineCentralColumnsDelete)
      const body = await inDatabase(c, (db) => {
        const gone = needStore(c).deleteCentralColumns(db, req.names)
        const missing = req.names.filter((n) => !gone.includes(n))
        return result(
          gone.length > 0,
          gone,
          missing,
          gone.length > 0
            ? tr(c).gettext('Success!')
            : sprintf(
                tr(c).gettext("Couldn't remove Column(s) %1$s as they don't exist in central columns list!"),
                missing.join(','),
              ),
        )
      })
      return c.json(body)
    }),
  )

  /** A column of a container as the list keeps it. */
  const centralOf = (f: ContainerDescription['fields'][number]): EngineCentralColumn => ({
    name: f.path[0] as string,
    type: f.nativeType,
    nullable: f.nullable === true,
    default: f.default,
    collation: typeof f.native.collation === 'string' ? f.native.collation : '',
    extra: f.identity ? 'identity' : f.generated ? 'generated' : '',
  })

  for (const CONTAINER of at.containers) {
    /** POST <container>/central-columns: columns of the container go on the list, or off it */
    routes.post(
      `${CONTAINER}/central-columns`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineCentralColumnsOfContainer)
        const body = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          const { db } = storeNames(ref)
          const d = await ctx.engine.catalog.describe(ctx.session, ref)
          const wanted = new Set(req.columns)
          const fields = d.fields.filter((f) => f.path.length === 1 && wanted.has(f.path[0] as string))
          if (req.action === 'remove') {
            const gone = shared.deleteCentralColumns(
              db,
              fields.map((f) => f.path[0] as string),
            )
            const missing = req.columns.filter((n) => !gone.includes(n))
            return result(
              missing.length === 0,
              gone,
              missing,
              missing.length === 0
                ? tr(c).gettext('Success!')
                : sprintf(
                    tr(c).gettext(
                      "Couldn't remove Column(s) %1$s as they don't exist in central columns list!",
                    ),
                    missing.join(','),
                  ),
            )
          }
          const r = shared.addCentralColumns(db, fields.map(centralOf))
          return result(
            r.existing.length === 0,
            r.added,
            r.existing,
            r.existing.length === 0 ? tr(c).gettext('Success!') : exists(c, r.existing),
          )
        })
        return c.json(body)
      }),
    )

    // ── transformations ──────────────────────────────────────────────────────────────────────

    const plugin = (c: Ctx, p: TransformationPlugin): EngineTransformationPlugin => ({
      file: p.file,
      label: `${p.mimetype}: ${p.label}`,
      mimetype: p.mimetype,
      info: tr(c).gettext(p.info),
    })

    /** GET <container>/transformations: what is stored per column, and what can be chosen */
    routes.get(
      `${CONTAINER}/transformations`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const body: EngineTransformations = await withEngine(c, scope, async (ctx) => {
          const d = await ctx.engine.catalog.describe(ctx.session, ref)
          const fields = d.fields
            .filter((f) => f.path.length === 1)
            .map((f) => ({ name: f.path[0] as string, type: f.nativeType }))
          const shared = sharedStore(c)
          const { db, key } = storeNames(ref)
          const display = neutralPlugins('display')
          const input = neutralPlugins('input')
          const columns: EngineTransformations['columns'] = {}
          if (shared !== null) {
            const known = new Set(fields.map((f) => f.name))
            for (const [name, t] of Object.entries(shared.transformations(db, key))) {
              // what was stored for a column that is gone is not this table's any more
              if (!known.has(name)) continue
              columns[name] = {
                ...t,
                // a plugin this server does not offer is shown as stored and never applied
                transformation: offered('display', t.transformation) ? t.transformation : '',
                inputTransformation: offered('input', t.inputTransformation) ? t.inputTransformation : '',
                options: parseTransformationOptions(t.transformationOptions),
                inputOptions: parseTransformationOptions(t.inputTransformationOptions),
              }
            }
          }
          const mimeTypes: string[] = []
          for (const p of [...display, ...input])
            if (!mimeTypes.includes(p.mimetype)) mimeTypes.push(p.mimetype)
          return {
            available: shared !== null,
            editable: maySetTransformations(ctx, d),
            enabled: c.get('deps').cfg.BrowseMIME,
            columns,
            fields,
            mimeTypes,
            display: display.map((p) => plugin(c, p)),
            input: input.map((p) => plugin(c, p)),
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/transformations: one column's */
    routes.post(
      `${CONTAINER}/transformations`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTransformationSave)
        if (!offered('display', req.transformation) || !offered('input', req.inputTransformation)) {
          // i18n-new: API error: a transformation that is not on this server's list was sent
          throw new ValidationError(tr(c).gettext('This transformation is not available on this server.'))
        }
        const body: EngineStoreOk = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          const d = await ctx.engine.catalog.describe(ctx.session, ref)
          if (!maySetTransformations(ctx, d)) {
            throw new ForbiddenError(
              // i18n-new: API error: transformations of a table's columns are set by those who may alter the table
              tr(c).gettext('Your account may not change this table, so it may not set its transformations.'),
            )
          }
          const names = d.fields.filter((f) => f.path.length === 1).map((f) => f.path[0] as string)
          // i18n-new: API error (phpMyAdmin has no JSON API)
          // i18n-new: the tracking version or entry asked for does not exist
          if (!names.includes(req.column)) throw new NotFoundError(tr(c).gettext('Not found.'))
          const { db, key } = storeNames(ref)
          shared.pruneTransformations(db, key, names)
          const { column, ...t } = req
          shared.setTransformation(db, key, column, {
            ...t,
            // stored the way phpMyAdmin stores a media type: lower case, `_` for `/`
            mimetype: t.mimetype.toLowerCase().replaceAll('/', '_'),
          })
          return { ok: true as const, message: tr(c).gettext('Success!') }
        })
        return c.json(body)
      }),
    )

    // ── tracking ─────────────────────────────────────────────────────────────────────────────

    const label = (ref: ObjectRef) => storeNames(ref).names.join('.')

    /** GET <container>/tracking: the versions of the table */
    routes.get(
      `${CONTAINER}/tracking`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const body: EngineTrackingPage = await withEngine(c, scope, async (ctx) => {
          await readable(c, ctx, ref)
          const shared = sharedStore(c)
          const { db, key } = storeNames(ref)
          const versions = shared === null ? [] : shared.trackingVersions(db, key)
          return {
            available: shared !== null,
            tracked: versions[0]?.active === true,
            versions: versions.map(version),
            console: ctx.engine.feature('queryLanguage')?.changes !== undefined,
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/tracking/versions: a new version, with the table as it is now */
    routes.post(
      `${CONTAINER}/tracking/versions`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTrackingCreate, {})
        const body: EngineStoreOk = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          const d = await readable(c, ctx, ref)
          let definition = ''
          const definitions = ctx.engine.feature('definitions')
          if (definitions !== null && ctx.caps.has('structure.definitions')) {
            // a table whose statements cannot be written still gets its version and its snapshot
            definition = await definitions
              .definition(ctx.session, d.ref, {})
              .then((x) => x.query.text)
              .catch(() => '')
          }
          const { db, key } = storeNames(ref)
          const n = shared.createTrackingVersion(db, key, {
            structure: req.structure,
            data: req.data,
            snapshot: JSON.stringify(snapshotOf(d)),
            definition,
            user: c.get('creds').user,
          })
          return {
            ok: true as const,
            message: sprintf(
              tr(c).gettext('Version %1$s was created, tracking for %2$s is active.'),
              String(n),
              label(ref),
            ),
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/tracking/toggle: a version records, or stops */
    routes.post(
      `${CONTAINER}/tracking/toggle`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTrackingToggle)
        const body: EngineStoreOk = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          await readable(c, ctx, ref)
          const { db, key } = storeNames(ref)
          // i18n-new: API error (phpMyAdmin has no JSON API)
          if (!shared.setTrackingActive(db, key, req.version, req.active))
            // i18n-new: the tracking version or entry asked for does not exist
            throw new NotFoundError(tr(c).gettext('Not found.'))
          return {
            ok: true as const,
            message: sprintf(
              req.active
                ? tr(c).gettext('Tracking for %1$s was activated at version %2$s.')
                : tr(c).gettext('Tracking for %1$s was deactivated at version %2$s.'),
              label(ref),
              String(req.version),
            ),
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/tracking/versions/delete: a version and its log */
    routes.post(
      `${CONTAINER}/tracking/versions/delete`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTrackingDelete)
        const body: EngineStoreOk = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          await readable(c, ctx, ref)
          const { db, key } = storeNames(ref)
          // i18n-new: API error (phpMyAdmin has no JSON API)
          if (shared.deleteTracking(db, key, req.version) === 0)
            // i18n-new: the tracking version or entry asked for does not exist
            throw new NotFoundError(tr(c).gettext('Not found.'))
          return {
            ok: true as const,
            message: sprintf(
              tr(c).gettext('Version %1$s of %2$s was deleted.'),
              String(req.version),
              label(ref),
            ),
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/tracking/report: the log of a version, filtered, with its snapshot */
    routes.post(
      `${CONTAINER}/tracking/report`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTrackingReportRequest)
        const body: EngineTrackingReport = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          await readable(c, ctx, ref)
          const { db, key } = storeNames(ref)
          const v = shared.trackingVersion(db, key, req.version)
          // i18n-new: API error (phpMyAdmin has no JSON API)
          // i18n-new: the tracking version or entry asked for does not exist
          if (v === null) throw new NotFoundError(tr(c).gettext('Not found.'))
          const users = req.users
            .split(',')
            .map((u) => u.trim())
            .filter((u) => u !== '' && u !== '*')
          const entries = shared.trackingEntries(db, key, req.version, {
            ...(req.kind !== 'both' ? { kind: req.kind } : {}),
            from: req.from,
            to: req.to,
            users,
          })
          return {
            version: version(v),
            entries: entries.map((e) => ({ ...e, params: paramsOf(e.params) })),
            snapshot: parsedSnapshot(v.snapshot),
            definition: v.definition,
          }
        })
        return c.json(body)
      }),
    )

    /** POST <container>/tracking/entries/delete: one line of a version's log */
    routes.post(
      `${CONTAINER}/tracking/entries/delete`,
      at.atContainer(async (c) => {
        const { scope, ref } = at.container(c)
        const req = await parseJson(c, EngineTrackingEntryDelete)
        const body: EngineStoreOk = await withEngine(c, scope, async (ctx) => {
          const shared = needStore(c)
          await readable(c, ctx, ref)
          const { db, key } = storeNames(ref)
          // i18n-new: API error (phpMyAdmin has no JSON API)
          if (!shared.deleteTrackingEntry(db, key, req.version, req.id))
            // i18n-new: the tracking version or entry asked for does not exist
            throw new NotFoundError(tr(c).gettext('Not found.'))
          return { ok: true as const, message: tr(c).gettext('Success!') }
        })
        return c.json(body)
      }),
    )
  }

  /** GET databases/:db/tracking: the tables of the database that have a version, with their newest */
  routes.get(
    '/databases/:db/tracking',
    neutral(async (c) => {
      const body: EngineTrackedTables = await inDatabase(c, (db) => {
        const shared = sharedStore(c)
        if (shared === null) return { available: false, tables: [] }
        return {
          available: true,
          tables: shared.trackedContainers(db).map((t) => ({ ...version(t), names: t.names })),
        }
      })
      return c.json(body)
    }),
  )
}
