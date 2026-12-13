import {
  type DesignerColumn,
  DesignerDeletePageRequest,
  type DesignerPagesResponse,
  DesignerSavePageRequest,
  type DesignerSavePageResponse,
  DesignerSettingRequest,
  type DesignerSideMenu,
  type DesignerTable,
  DesignerTableQuery,
  EngineDesignerNamesQuery,
  EngineDesignerQuery,
  EngineDesignerRelationRequest,
  type EngineDesignerResponse,
  type EngineNativeQuery,
  type EngineStatements,
} from '@bettermyadmin/contracts'
import type { NativeQuery, ObjectRef, RefSegment } from '@bettermyadmin/engine-api'
import type { ContainerDescription, RelationChange, Scope } from '@bettermyadmin/engine-api/server'
import { htmlspecialchars, sprintf } from '@bettermyadmin/i18n'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { type EngineCtx, withEngine } from '../engines/http.ts'
import { withTrackedDdl } from '../engines/tracking.ts'
import { ValidationError } from '../http/errors.ts'
import { parse, parseJson } from '../http/validate.ts'
import { localStore } from '../metadata/service.ts'
import { statements } from './engine-admin.ts'
import type { ServerEnv } from './server.ts'

/**
 * The Designer of a database of an engine-neutral server (packages/contracts/src/engine-designer.ts).
 * Tables, columns, keys and references are read through the catalog; a relation drawn on the canvas
 * is a change of the `ddl` port; pages are this application's, never the engine's.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

/** Tables read per owner; a canvas with more is not a diagram any more. */
const TABLE_LIMIT = 300
const KIND = 'designer'
/** The name the lists of the neutral pages are kept under: no login has it (routes/engine-marks.ts). */
const storeUser = (user: string): string => `\u0001engine\u0001${user}`

const SIDE_MENU: DesignerSideMenu = {
  angular_direct: true,
  snap_to_grid: false,
  pin_text: false,
  relation_lines: false,
  small_big_all: false,
  side_menu: false,
}

interface StoredTable {
  db: string
  table: string
  x: number
  y: number
  h: boolean
}
interface StoredPage {
  id: number
  name: string
  tables: StoredTable[]
}

function storedTables(text: string): StoredTable[] {
  try {
    const v: unknown = JSON.parse(text)
    if (!Array.isArray(v)) return []
    return v.flatMap((t: unknown) => {
      if (typeof t !== 'object' || t === null) return []
      const o = t as Record<string, unknown>
      if (typeof o.db !== 'string' || typeof o.table !== 'string') return []
      return [{ db: o.db, table: o.table, x: Number(o.x) || 0, y: Number(o.y) || 0, h: o.h !== false }]
    })
  } catch {
    return []
  }
}

/** Pages of one login on one server and database: the local store, else the session. */
function pagesOf(c: Ctx, db: string) {
  const server = c.get('serverIndex')
  const local = localStore(c.get('deps').cfg)
  const user = storeUser(c.get('creds').user)
  if (local !== null)
    return {
      store: 'local' as const,
      list: () => local.savedPages(server, user, KIND, db),
      get(id: number): StoredPage | null {
        const p = local.savedPage(server, user, id)
        if (p === null || p.kind !== KIND || p.scope !== db) return null
        return { id: p.id, name: p.name, tables: storedTables(p.data) }
      },
      put: (id: number | null, name: string, tables: StoredTable[]) =>
        local.putSavedPage(server, user, { id, kind: KIND, scope: db, name, data: JSON.stringify(tables) }),
      delete(id: number): boolean {
        const p = local.savedPage(server, user, id)
        return p !== null && p.kind === KIND && p.scope === db && local.deleteSavedPage(server, user, id)
      },
    }
  const session = c.get('session')
  const key = `${server}\u0000${db}`
  const mine = (): StoredPage[] => {
    session.enginePages ??= {}
    let all = session.enginePages[key]
    if (all === undefined) {
      all = []
      session.enginePages[key] = all
    }
    return all as StoredPage[]
  }
  return {
    store: 'session' as const,
    list: () =>
      mine()
        .map((p) => ({ id: p.id, name: p.name }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id)),
    get: (id: number) => mine().find((p) => p.id === id) ?? null,
    put(id: number | null, name: string, tables: StoredTable[]): number | null {
      const all = mine()
      if (all.some((p) => p.name === name && p.id !== id)) return null
      if (id === null) {
        const next = all.reduce((m, p) => Math.max(m, p.id), 0) + 1
        all.push({ id: next, name, tables })
        return next
      }
      const page = all.find((p) => p.id === id)
      if (page === undefined) return null
      page.name = name
      page.tables = tables
      return id
    },
    delete(id: number): boolean {
      const all = mine()
      const i = all.findIndex((p) => p.id === id)
      if (i < 0) return false
      all.splice(i, 1)
      return true
    },
  }
}

/** Designer::getColumnTypes: the icon of a column by its type's name. */
function columnIcon(type: string, key: boolean | null): string {
  if (key === true) return 'designer/FieldKey_small'
  const t = type.toLowerCase()
  let icon = 'designer/Field_small'
  if (t.includes('char') || t.includes('text')) icon += '_char'
  else if (['int', 'float', 'double', 'decimal', 'numeric', 'real', 'serial'].some((x) => t.includes(x)))
    icon += '_int'
  else if (['date', 'time', 'year', 'interval'].some((x) => t.includes(x))) icon += '_date'
  return icon
}

/** DesignerPage.getRandom: where a table without a saved place lands. */
const random = (max: number, min: number) => Math.floor(Math.random() * (max - min) + min)

export function registerDesignerRoutes(routes: Hono<ServerEnv>, neutral: Neutral): void {
  const database = (c: Ctx): { db: string; ref: ObjectRef; scope: Scope } => {
    const db = c.req.param('db') ?? ''
    const path: RefSegment[] = [{ kind: 'database', name: db }]
    return { db, ref: { server: c.get('serverIndex'), path }, scope: { level: 'namespace', path } }
  }

  /** The level below the database that owns tables (a schema), or null when tables are the database's. */
  const ownerKind = (ctx: EngineCtx): string | null =>
    (ctx.engine.descriptor.namespaces as readonly string[])[1] ?? null

  const ownerRef = (ctx: EngineCtx, dbRef: ObjectRef, owner: string): ObjectRef => {
    const kind = ownerKind(ctx)
    return kind === null ? dbRef : { server: dbRef.server, path: [...dbRef.path, { kind, name: owner }] }
  }

  async function owners(ctx: EngineCtx, dbRef: ObjectRef): Promise<string[]> {
    const kind = ownerKind(ctx)
    if (kind === null) return [dbRef.path[0]?.name ?? '']
    const nodes = await ctx.engine.catalog.children(ctx.session, dbRef, {
      kinds: [kind],
      pos: 0,
      limit: 1000,
    })
    return nodes.filter((n) => n.kind === kind).map((n) => n.label)
  }

  async function tableRefs(
    ctx: EngineCtx,
    dbRef: ObjectRef,
    owner: string,
  ): Promise<{ refs: ObjectRef[]; more: boolean }> {
    const nodes = await ctx.engine.catalog.children(ctx.session, ownerRef(ctx, dbRef, owner), {
      kinds: ['table'],
      pos: 0,
      limit: TABLE_LIMIT + 1,
    })
    const tables = nodes.filter((n) => n.kind === 'table')
    return { refs: tables.slice(0, TABLE_LIMIT).map((n) => n.ref), more: tables.length > TABLE_LIMIT }
  }

  const nameOf = (ref: ObjectRef): { owner: string; table: string } => {
    const table = ref.path[ref.path.length - 1]?.name ?? ''
    const owner = ref.path[ref.path.length - 2]?.name ?? ''
    return { owner, table }
  }

  function tableOf(d: ContainerDescription, canRelate: boolean): DesignerTable {
    const { owner, table } = nameOf(d.ref)
    const unique = new Set<string>()
    for (const k of d.keys) for (const f of k.fields) if (f.length === 1) unique.add(f[0] as string)
    for (const i of d.indexes) if (i.unique) for (const f of indexFields(i)) unique.add(f)
    const indexed = new Set<string>()
    for (const i of d.indexes) for (const f of indexFields(i)) indexed.add(f)
    const columns: DesignerColumn[] = d.fields
      .filter((f) => f.path.length === 1)
      .map((f) => {
        const name = f.path[0] as string
        const key = unique.has(name) ? true : indexed.has(name) ? false : null
        return { name, type: f.nativeType, icon: columnIcon(f.nativeType, key), key }
      })
    return {
      db: owner,
      table,
      supportsFk: canRelate,
      displayField: null,
      columns,
      x: random(700, 20),
      y: random(550, 20),
      onPage: false,
    }
  }

  routes.get(
    '/databases/:db/designer',
    neutral(async (c) => {
      const q = parse(EngineDesignerQuery, c.req.query())
      const { db, ref, scope } = database(c)
      const pages = pagesOf(c, db)
      const body = await withEngine(c, scope, async (ctx): Promise<EngineDesignerResponse> => {
        const ddl = ctx.engine.feature('ddl')
        const canRelate =
          ddl?.relationChange !== undefined &&
          ctx.caps.has('objects.foreignKey') &&
          ctx.caps.has('structure.alter')
        const list = q.schema !== undefined && ownerKind(ctx) !== null ? [q.schema] : await owners(ctx, ref)
        let truncated = false
        const descriptions: ContainerDescription[] = []
        for (const owner of list) {
          const { refs, more } = await tableRefs(ctx, ref, owner)
          truncated ||= more
          for (const t of refs) descriptions.push(await ctx.engine.catalog.describe(ctx.session, t))
        }
        const tables = descriptions.map((d) => tableOf(d, canRelate))
        const shown = new Set(tables.map((t) => `${t.db}.${t.table}`))
        const relations: EngineDesignerResponse['relations'] = []
        for (const d of descriptions) {
          const from = nameOf(d.ref)
          for (const r of d.relations) {
            const to = nameOf(r.target)
            if (!shown.has(`${to.owner}.${to.table}`)) continue
            for (const [i, field] of r.fields.entries()) {
              const targetField = r.targetFields[i]
              if (field.length !== 1 || targetField === undefined || targetField.length !== 1) continue
              relations.push({
                constraint: r.name ?? '',
                masterTable: `${from.owner}.${from.table}`,
                masterField: field[0] as string,
                foreignTable: `${to.owner}.${to.table}`,
                foreignField: targetField[0] as string,
              })
            }
          }
        }
        // the page asked for, else the first saved one, else a new one (Designer::getLoadingPage)
        let page = q.page !== undefined ? Number.parseInt(q.page, 10) || 0 : (pages.list()[0]?.id ?? -1)
        const saved = page === -1 ? null : pages.get(page)
        if (saved === null) page = q.page !== undefined ? page : -1
        if (saved !== null) {
          const at = new Map(saved.tables.map((t) => [`${t.db}.${t.table}`, t]))
          for (const t of tables) {
            const p = at.get(`${t.db}.${t.table}`)
            if (p === undefined) continue
            t.x = p.x
            t.y = p.y
            t.onPage = p.h
          }
        }
        return {
          db,
          displayPage: saved === null && q.page === undefined ? -1 : page,
          selectedPage: saved?.name ?? null,
          visualBuilder: false,
          tablesEnabled: true,
          sideMenu: { ...SIDE_MENU, ...settingsOf(c) },
          tables,
          relations,
          codemirror: false,
          relationRules: canRelate ? [...(ddl?.relationRules?.(ctx.session) ?? [])] : [],
          relationsEditable: canRelate,
          pageStore: pages.store,
          truncated,
        }
      })
      return c.json(body)
    }),
  )

  routes.get(
    '/databases/:db/designer/pages',
    neutral(async (c) => {
      const body: DesignerPagesResponse = { pdfwork: true, pages: pagesOf(c, database(c).db).list() }
      return c.json(body)
    }),
  )

  routes.get(
    '/databases/:db/designer/table',
    neutral(async (c) => {
      const q = parse(DesignerTableQuery, c.req.query())
      const { ref, scope } = database(c)
      const body = await withEngine(c, scope, async (ctx): Promise<DesignerTable[]> => {
        const ddl = ctx.engine.feature('ddl')
        const canRelate =
          ddl?.relationChange !== undefined &&
          ctx.caps.has('objects.foreignKey') &&
          ctx.caps.has('structure.alter')
        const owner = ownerRef(ctx, ref, q.db)
        const table: ObjectRef = {
          server: ref.server,
          path: [...owner.path, { kind: 'table', name: q.table }],
        }
        return [tableOf(await ctx.engine.catalog.describe(ctx.session, table), canRelate)]
      })
      return c.json(body)
    }),
  )

  routes.get(
    '/databases/:db/designer/names',
    neutral(async (c) => {
      const q = parse(EngineDesignerNamesQuery, c.req.query())
      const { ref, scope } = database(c)
      const names = await withEngine(c, scope, async (ctx) =>
        q.owner === ''
          ? owners(ctx, ref)
          : (await tableRefs(ctx, ref, q.owner)).refs.map((t) => nameOf(t).table),
      )
      return c.json({ names })
    }),
  )

  routes.post(
    '/databases/:db/designer/save-page',
    neutral(async (c) => {
      const req = await parseJson(c, DesignerSavePageRequest)
      const tr = c.get('tr')
      const pages = pagesOf(c, database(c).db)
      const tables: StoredTable[] = req.tables.map((t) => ({
        db: t.db,
        table: t.table,
        x: Number.parseInt(t.x, 10) || 0,
        y: Number.parseInt(t.y, 10) || 0,
        h: t.h,
      }))
      let body: DesignerSavePageResponse
      if (req.save_page === 'same') {
        const id = Number.parseInt(req.selected_page, 10) || 0
        const page = pages.get(id)
        body = { success: page !== null && pages.put(id, page.name, tables) !== null }
      } else {
        // Relation::createPage
        const name = req.selected_value !== '' ? req.selected_value : tr.gettext('no description')
        const id = pages.put(null, name, tables)
        body =
          id === null
            ? {
                success: false,
                message: sprintf(
                  tr.gettext('There already exists a page named "%s" please rename it to something else.'),
                  htmlspecialchars(name),
                ),
              }
            : { success: true, id }
      }
      return c.json(body)
    }),
  )

  routes.post(
    '/databases/:db/designer/delete-page',
    neutral(async (c) => {
      const req = await parseJson(c, DesignerDeletePageRequest)
      return c.json({
        success: pagesOf(c, database(c).db).delete(Number.parseInt(req.selected_page, 10) || 0),
      })
    }),
  )

  routes.post(
    '/databases/:db/designer/setting',
    neutral(async (c) => {
      const req = await parseJson(c, DesignerSettingRequest)
      saveSetting(c, req.index, req.value)
      return c.json({ success: true })
    }),
  )

  routes.post(
    '/databases/:db/designer/relation',
    neutral(async (c) => {
      const req = await parseJson(c, EngineDesignerRelationRequest)
      const { ref, scope } = database(c)
      const body = await withEngine(c, scope, async (ctx) => {
        ctx.need('objects.foreignKey')
        if (req.apply) ctx.need('structure.alter')
        else ctx.need('ddl.preview')
        const port = ctx.port('ddl')
        if (port.relationChange === undefined)
          // i18n-new: Designer of an engine-neutral server (phpMyAdmin has one engine)
          throw new ValidationError(c.get('tr').gettext('Relations cannot be changed on this server.'))
        const table = (owner: string, name: string): ObjectRef => ({
          server: ref.server,
          path: [...ownerRef(ctx, ref, owner).path, { kind: 'table', name }],
        })
        const relation: RelationChange =
          req.action === 'add'
            ? {
                action: 'add',
                source: table(req.source.owner, req.source.table),
                fields: [req.source.field],
                target: table(req.target.owner, req.target.table),
                targetFields: [req.target.field],
                ...(req.onDelete !== undefined ? { onDelete: req.onDelete } : {}),
                ...(req.onUpdate !== undefined ? { onUpdate: req.onUpdate } : {}),
              }
            : { action: 'drop', source: table(req.owner, req.table), name: req.constraint }
        const change = await port.relationChange(ctx.session, relation)
        return statements(
          req.apply
            ? await withTrackedDdl(
                c,
                ctx,
                () => port.script(ctx.session, change),
                () => port.apply(ctx.session, change),
              )
            : await port.script(ctx.session, change),
        )
      })
      return c.json(body)
    }),
  )
}

const indexFields = (i: ContainerDescription['indexes'][number]): string[] => {
  return i.fields.flatMap((f) => (f !== null && f.length === 1 ? [f[0] as string] : []))
}

/** The side menu's buttons as the session last left them (Designer::returnClassNamesFromMenuButtons). */
function settingsOf(c: Ctx): Partial<DesignerSideMenu> {
  const s = c.get('session').engineDesigner ?? {}
  return {
    ...(s.angular_direct !== undefined ? { angular_direct: s.angular_direct === 'angular' } : {}),
    ...(s.snap_to_grid !== undefined ? { snap_to_grid: s.snap_to_grid === 'on' } : {}),
    ...(s.pin_text !== undefined ? { pin_text: s.pin_text === 'true' } : {}),
    ...(s.relation_lines !== undefined ? { relation_lines: s.relation_lines === 'false' } : {}),
    ...(s.small_big_all !== undefined ? { small_big_all: s.small_big_all === 'v' } : {}),
    ...(s.side_menu !== undefined ? { side_menu: s.side_menu === 'true' } : {}),
  }
}

const SETTINGS = new Set([
  'angular_direct',
  'snap_to_grid',
  'pin_text',
  'relation_lines',
  'small_big_all',
  'side_menu',
  'full_screen',
])

function saveSetting(c: Ctx, index: string, value: string): void {
  if (!SETTINGS.has(index)) return
  const session = c.get('session')
  session.engineDesigner ??= {}
  session.engineDesigner[index] = value.slice(0, 16)
}
