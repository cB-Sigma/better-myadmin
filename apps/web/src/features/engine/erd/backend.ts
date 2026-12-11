import type {
  DesignerActionResponse,
  DesignerPagesResponse,
  DesignerSavePageResponse,
  DesignerTable,
  EngineDesignerRelationRequest,
  EngineDesignerResponse,
  EngineStatements,
} from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { z } from 'zod'
import { call } from '../../../lib/api'
import { refHref, refNames, scopeRef } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import type { DesignerBackend, DesignerHandle } from '../../database/designer/backend'
import { saveFile } from '../../database/diagram/exportImage.ts'
import { autoLayout } from './layout'
import { type DiagramTheme, snapshotBounds, snapshotSvg } from './svg'

/** A relation change as the server takes it, without whether it is to be run. */
export type RelationAsk = z.input<typeof EngineDesignerRelationRequest> extends infer R
  ? R extends unknown
    ? Omit<R, 'apply'>
    : never
  : never

const enc = encodeURIComponent
const qs = (q: Record<string, string | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, v)
  const s = p.toString()
  return s === '' ? '' : `?${s}`
}

/** The calls of the Designer of an engine-neutral server (packages/contracts/src/engine-designer.ts). */
export const erdApi = {
  designer: (server: number, db: string, q: { page?: string; schema?: string }) =>
    call<EngineDesignerResponse>('GET', `/servers/${server}/databases/${enc(db)}/designer${qs(q)}`),
  relation: (server: number, db: string, apply: boolean, ask: RelationAsk) =>
    call<EngineStatements>('POST', `/servers/${server}/databases/${enc(db)}/designer/relation`, {
      ...ask,
      apply,
    }),
}

const unsupported = (): Promise<never> => Promise.reject(new Error('unsupported'))

/** What a "create relationship" of the canvas asks for: the first column picked is the referenced one. */
export function addAsk(body: {
  DB1: string
  T1: string
  F1: string
  DB2: string
  T2: string
  F2: string
  on_delete?: string
  on_update?: string
}): RelationAsk {
  const rule = (v: string | undefined) => (v === undefined || v === 'nix' || v === '' ? undefined : v)
  const onDelete = rule(body.on_delete)
  const onUpdate = rule(body.on_update)
  return {
    action: 'add',
    source: { owner: body.DB2, table: body.T2, field: body.F2 },
    target: { owner: body.DB1, table: body.T1, field: body.F1 },
    ...(onDelete !== undefined ? { onDelete } : {}),
    ...(onUpdate !== undefined ? { onUpdate } : {}),
  }
}

/**
 * What deleting a relation line asks for: the constraint the line belongs to, on its referencing
 * table. Null when the canvas does not know the line (it was loaded before the relation changed).
 */
export function dropAsk(
  data: Pick<EngineDesignerResponse, 'tables' | 'relations'> | null,
  body: { T1: string; F1: string; T2: string; F2: string },
): RelationAsk | null {
  const rel = data?.relations.find(
    (x) =>
      x.masterTable === body.T2 &&
      x.masterField === body.F2 &&
      x.foreignTable === body.T1 &&
      x.foreignField === body.F1,
  )
  const table = data?.tables.find((x) => `${x.db}.${x.table}` === body.T2)
  if (rel === undefined || table === undefined || rel.constraint === '') return null
  return { action: 'drop', owner: table.db, table: table.table, constraint: rel.constraint }
}

const themeOf = (): DiagramTheme => {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string, or: string) => css.getPropertyValue(name).trim() || or
  return {
    bg: v('--bg', '#ffffff'),
    fg: v('--fg', '#1f2328'),
    muted: v('--fg-muted', '#59636e'),
    border: v('--border', '#b6bcc4'),
    head: v('--bg-subtle', '#eef1f4'),
    font: getComputedStyle(document.body).fontFamily || 'sans-serif',
  }
}

const fileName = (handle: DesignerHandle, schema: string): string =>
  [handle.r.db, schema, handle.pageName.trim()].filter((x) => x !== '').join('-') || 'diagram'

/**
 * The Designer of a database (`ns` ends at the database) or of one schema of it, on an
 * engine-neutral server. `confirm` shows what a relation change would run and runs it when agreed.
 */
export function engineDesigner(o: {
  ns: ObjectRef
  /** What the canvas last loaded: deleting a line needs its constraint. */
  loaded: { current: EngineDesignerResponse | null }
  confirm(ask: RelationAsk): Promise<DesignerActionResponse>
  go(href: string): void
  onError(e: unknown): void
}): DesignerBackend {
  const { server, db, schema } = refNames(o.ns)
  const base = `/servers/${server}/databases/${enc(db)}/designer`
  const scoped = schema === '' ? {} : { schema }
  const lost = (): DesignerActionResponse => ({
    success: false,
    // i18n-new: Designer: a relation line was clicked that the page no longer knows
    message: { type: 'error', text: t('The relation was not found. Reload the page.') },
  })
  return {
    keys: ['engine', schema],
    api: {
      designer: async (_r, q) => {
        const got = await erdApi.designer(server, db, {
          ...(q.page !== undefined ? { page: q.page } : {}),
          ...scoped,
        })
        o.loaded.current = got
        return got
      },
      designerPages: () => call<DesignerPagesResponse>('GET', `${base}/pages`),
      designerTable: (_r, owner, table) =>
        call<DesignerTable[]>('GET', `${base}/table${qs({ db: owner, table })}`),
      designerSavePage: (_r, body) => call<DesignerSavePageResponse>('POST', `${base}/save-page`, body),
      designerDeletePage: (_r, selectedPage) =>
        call<{ success: boolean }>('POST', `${base}/delete-page`, { selected_page: selectedPage }),
      designerSetting: (_r, index, value) =>
        call<{ success: boolean }>('POST', `${base}/setting`, { index, value }),
      exportAliasNames: (_server, owner) => call<{ names: string[] }>('GET', `${base}/names${qs({ owner })}`),
      designerAddRelation: (_r, body) => o.confirm(addAsk(body)),
      designerRemoveRelation: (_r, body) => {
        const ask = dropAsk(o.loaded.current, body)
        return ask === null ? Promise.resolve(lost()) : o.confirm(ask)
      },
      designerDisplayField: unsupported,
      designerExportForm: unsupported,
      schemaExport: unsupported,
    },
    hrefs: {
      designer: () => `${refHref(o.ns)}/designer`,
      structure: (_server, owner, table) => `${refHref(scopeRef(server, db, owner, table))}/structure`,
      // a table is created from the list of its schema
      createTable: () => `${refHref(o.ns)}/structure`,
      sql: () => `${refHref(o.ns)}/sql`,
    },
    features: { displayField: false, schemaExport: false, help: false },
    owner: (owner, onCanvas) => (onCanvas.size > 1 ? owner : ''),
    addTables: {
      // i18n-new: Designer of a server with schemas: the button and dialog that add tables of another schema to the canvas
      title: () => t('Add tables from other schemas'),
      from: () => t('Schema'),
    },
    extras: (handle) => [
      {
        id: 'erdArrange',
        icon: 'b_tblops',
        // i18n-new: Designer: button that arranges the tables by their relations
        text: t('Arrange tables'),
        onClick: () => {
          const s = handle.snapshot()
          handle.arrange(autoLayout(s.tables, s.relations))
        },
      },
      {
        id: 'erdZoomIn',
        icon: 'b_plus',
        text: t('Zoom in'),
        onClick: () => handle.setZoom(handle.zoom * 1.25),
      },
      {
        id: 'erdZoomOut',
        icon: 'b_minus',
        text: t('Zoom out'),
        onClick: () => handle.setZoom(handle.zoom / 1.25),
      },
      {
        id: 'erdSvg',
        icon: 'b_export',
        // i18n-new: Designer: button that saves the diagram as an SVG file
        text: t('Export as SVG'),
        onClick: () => {
          const svg = snapshotSvg(handle.snapshot(), themeOf())
          saveFile(new Blob([svg], { type: 'image/svg+xml' }), `${fileName(handle, schema)}.svg`)
        },
      },
      {
        id: 'erdPng',
        icon: 'b_tblexport',
        // i18n-new: Designer: button that saves the diagram as a PNG image
        text: t('Export as PNG'),
        onClick: () => {
          const s = handle.snapshot()
          snapshotPng(snapshotSvg(s, themeOf()), snapshotBounds(s))
            .then((blob) => saveFile(blob, `${fileName(handle, schema)}.png`))
            .catch(o.onError)
        },
      },
      {
        id: 'erdSql',
        icon: 'b_sql',
        // i18n-new: Designer: button that opens the SQL definition of the schema drawn
        text: t('SQL definition'),
        onClick: () => o.go(`${refHref(o.ns)}/definition`),
      },
    ],
  }
}

/** The SVG text as a PNG at twice its size, within what a canvas holds. */
async function snapshotPng(svg: string, b: { width: number; height: number }): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
  try {
    const img = new Image()
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('svg'))
      img.src = url
    })
    const scale = Math.max(
      0.1,
      Math.min(2, 16384 / b.width, 16384 / b.height, Math.sqrt(64e6 / (b.width * b.height))),
    )
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(b.width * scale)
    canvas.height = Math.ceil(b.height * scale)
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('canvas')
    ctx.scale(scale, scale)
    ctx.drawImage(img, 0, 0, b.width, b.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (blob === null) throw new Error('canvas')
    return blob
  } finally {
    URL.revokeObjectURL(url)
  }
}
