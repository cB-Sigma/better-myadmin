import type { PmaIconName } from '@bettermyadmin/ui'
import { createContext, useContext } from 'react'
import { type DbRef, api } from '../../../lib/api'
import { t } from '../../../lib/i18n'
import { path, dbBase, tableBase } from '../common'
import type { Segment } from './designer'

/**
 * What the Designer asks of the server it draws for. The canvas, its menu and its dialogs are one
 * component for every engine; everything that differs between engines is behind this interface:
 * where the tables, relations and pages come from, which statements a relation becomes, and where
 * the links of the canvas lead. The default is phpMyAdmin's Designer for MySQL, call for call.
 */
export interface DesignerBackend {
  /** Appended to the query keys: what, beside the server and the database, the canvas shows. */
  keys: readonly unknown[]
  api: Pick<
    typeof api,
    | 'designer'
    | 'designerSetting'
    | 'designerSavePage'
    | 'designerDeletePage'
    | 'designerPages'
    | 'designerTable'
    | 'designerDisplayField'
    | 'designerAddRelation'
    | 'designerRemoveRelation'
    | 'designerExportForm'
    | 'schemaExport'
    | 'exportAliasNames'
  >
  hrefs: {
    designer(r: DbRef): string
    structure(server: number, db: string, table: string): string
    createTable(r: DbRef): string
    sql(r: DbRef): string
  }
  features: {
    /** "Choose column to display" (the configuration storage's display field). */
    displayField: boolean
    /** "Export schema" through the relational schema plugins. */
    schemaExport: boolean
    /** The Help link to phpMyAdmin's FAQ. */
    help: boolean
  }
  /** The owner printed before a table's name on the canvas ('' for none). */
  owner(db: string, dbsOnCanvas: ReadonlySet<string>): string
  /** The title of the "add tables" dialog and the label of its first list. */
  addTables: { title(): string; from(): string }
  /** Buttons of the side menu this backend adds after the Designer's own. */
  extras?(handle: DesignerHandle): DesignerExtra[]
}

export interface DesignerExtra {
  id: string
  icon: PmaIconName
  text: string
  onClick(): void
}

/** One table as it is drawn, for what works on the picture (layout, export). */
export interface SnapshotTable {
  key: string
  owner: string
  name: string
  x: number
  y: number
  width: number
  height: number
  /** Height of the title row. */
  head: number
  collapsed: boolean
  rows: Array<{ name: string; type: string; key: boolean | null; top: number; height: number }>
}

export interface DesignerSnapshot {
  width: number
  height: number
  tables: SnapshotTable[]
  lines: Array<{ color: string; segments: Segment[]; from: [number, number]; to: [number, number] }>
  /** `key` of both ends of every relation drawn or not. */
  relations: Array<[string, string]>
}

/** What an extra button can do with the canvas. */
export interface DesignerHandle {
  snapshot(): DesignerSnapshot
  /** Moves tables; the page counts as changed. */
  arrange(at: ReadonlyMap<string, { x: number; y: number }>): void
  zoom: number
  setZoom(z: number): void
  r: DbRef
  pageName: string
}

export const mysqlDesigner: DesignerBackend = {
  keys: [],
  api,
  hrefs: {
    designer: (r) => path(`${dbBase(r.server, r.db)}/designer`),
    structure: (server, db, table) => path(`${tableBase(server, db, table)}/structure`),
    createTable: (r) => path(`${dbBase(r.server, r.db)}/create-table`),
    sql: (r) => path(`${dbBase(r.server, r.db)}/sql`),
  },
  features: { displayField: true, schemaExport: true, help: true },
  owner: (db) => db,
  addTables: { title: () => t('Add tables from other databases'), from: () => t('Database') },
}

/** A query key of the Designer for this backend: the MySQL one's are the keys they always were. */
export const backendKey = (be: DesignerBackend, key: readonly unknown[]): readonly unknown[] =>
  be.keys.length === 0 ? key : [...key, ...be.keys]

const Ctx = createContext<DesignerBackend>(mysqlDesigner)
export const DesignerBackendProvider = Ctx.Provider
export const useDesignerBackend = (): DesignerBackend => useContext(Ctx)
