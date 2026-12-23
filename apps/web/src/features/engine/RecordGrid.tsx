import type { EngineChangesResponse } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, EngineError, FieldPath, ObjectRef } from '@bettermyadmin/engine-api'
import { isBinaryCell, isTaggedCell } from '@bettermyadmin/engine-api'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  MessageBox,
  NativeCheckbox,
  PreviewSqlDialog,
  Table,
  showMessage,
  useConfirm,
} from '@bettermyadmin/ui'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowDown, ArrowUp, Copy, Expand, Lock, Pencil, Trash2 } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useConfig } from '../../lib/config.ts'
import { engineApi } from '../../lib/engine/api.ts'
import {
  BYTES_KIND,
  type NeutralColumn,
  OWN_KIND,
  cellOfKind,
  cellView,
  editText,
  isSpatialHex,
  kindOfCell,
  kindsOf,
  neutralColumn,
  sameCell,
  startKind,
  typedText,
} from '../../lib/engine/grid.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { GisEditor } from '../gis/GisEditor'
import { BytesTool, TemporalTool } from './ValueTools.tsx'
import { type ColumnView, emptyColumnView, shownNames } from './columnView.ts'
import { EngineErrorBox, errorParts, fill } from './common.tsx'
import { type ColumnReference, referenceHref } from './foreign.ts'
import {
  type ChangeOrigin,
  type SortKey,
  buildChanges,
  buildRecordUpdate,
  editsAreStaged,
  heldAfterReload,
  heldWithout,
  hexDump,
  isStaleConflict,
  isVersionConflict,
  prettyJson,
  previewText,
  rowKeyOf,
  serialRunner,
} from './records.ts'
import { cellExportText, copyText, resultCsv, resultJson, resultTsv, saveTextFile } from './resultExport.ts'
import { editorInput, editorOutput, editorTakes } from './spatial/spatialEdit.ts'
import { useGridTransform } from './store/Transformations.tsx'
import { useUploadLimit } from './uploadLimit.ts'
import { base64Of, bytesOfBase64, saveBytes, temporalOf } from './valueText.ts'

/** A record of the grid: its identity token (null: it cannot be addressed) and its cells. */
export interface GridRecord {
  id: string | null
  values: readonly Cell[]
  truncated?: readonly FieldPath[] | undefined
  /**
   * The version the record had when it was read, where its container keeps one
   * (`RecordData.version`). Opaque: it is only sent back with a change of the record.
   */
  version?: string | undefined
}

export interface RecordGridProps {
  columns: readonly ColumnMeta[]
  records: readonly GridRecord[]
  /** The container the records belong to; null: the grid only shows. */
  container: ObjectRef | null
  /** What the container lets this connection do. */
  can: { update: boolean; delete: boolean; insert: boolean }
  /** The records have no key: their identity is where the row is stored, and it moves. */
  keyless?: boolean
  sort?: readonly SortKey[]
  /** A click on a column heading; absent: the headings do not sort. */
  onSort?: (field: string, add: boolean) => void
  /**
   * After changes were stored: the page reloads its records, or, with `returning`, puts the stored
   * records it is handed in place.
   */
  /**
   * After a save stored something: the page reads its records again. The grid waits for what this
   * returns, so nothing is typed into rows that are about to be replaced.
   */
  onApplied?: (applied: AppliedChanges) => Promise<unknown>
  /**
   * Reads the records again without anything having been stored: offered where the server refused
   * a change because someone else changed the record first.
   */
  onReload?: () => Promise<unknown>
  /** Ask the server for each stored record (capability `edit.returning`). */
  returning?: boolean
  /** Texts longer than this are cut for display. */
  limitChars?: number
  /**
   * The columns are a selection of a statement, not the container's fields: a cell the server cut
   * (`GridRecord.truncated`) cannot be completed from the stored record, so it is shown as cut and
   * neither edited nor written back.
   */
  cutLocked?: boolean
  /**
   * Per column, the reference its values are part of (`columnReferences`): such a value links to
   * the record it names. Absent: no value links.
   */
  references?: readonly (ColumnReference | null)[]
  /** Which columns are shown and in what order; absent: all, as they come. */
  view?: ColumnView
  /** A column heading was dropped on another: the page stores the new order. */
  onMoveColumn?: (name: string, before: string) => void
  /**
   * The pages a row's Edit and Copy open, by the record's identity; with it every addressable row
   * has its own Edit, Copy and Delete. Absent: rows have no actions of their own.
   */
  rowLinks?: { edit: (id: string) => string; copy: (id: string) => string }
  /** "With selected: Copy": the page opens the insert form filled with these records. */
  onCopySelected?: (ids: readonly string[]) => void
  /** The name of the file an export of the ticked rows is saved as, without its extension. */
  exportName?: string
  testId?: string
}

/** What a save did: the server's answer and which pending row each of its results belongs to. */
export interface AppliedChanges {
  response: EngineChangesResponse
  origins: readonly ChangeOrigin[]
}

const NS = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/** The rows of a grid whose change is not stored: their edits and what the server said of them. */
interface Held {
  /** Edited cells by record identity, then column name. */
  updates: ReadonlyMap<string, ReadonlyMap<string, Cell>>
  errors: ReadonlyMap<string, EngineError>
  // rows whose change the server refused because the record is not the version that was read, and
  // the deletes of that request (they are not pending: the request is what is sent again)
  // `versioned`: those of them whose change carried a version, and can be sent again without it
  conflicts: { rows: ReadonlySet<string>; versioned: ReadonlySet<string>; deletes: readonly string[] }
}
const NOTHING_HELD: Held = {
  updates: new Map(),
  errors: new Map(),
  conflicts: { rows: new Set(), versioned: new Set(), deletes: [] },
}

/** The next turn of the event loop: by then a page that read its records again has shown them. */
const shown = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** Bytes are typed in the grid as hexadecimal digits up to this many; longer ones are replaced, not edited. */
const TYPED_BYTES_MAX = 4096

/**
 * Records as a grid (docs/architecture/18-multi-engine.md#records): every cell by its
 * representation, long and structured values in a viewer that fetches the whole value, and — when
 * the container allows — editing in place: a double click edits a cell, a new row is typed into
 * the last line, ticked rows are deleted.
 *
 * When an edit is written follows `$cfg['SaveCellsAtOnce']`, as in the grid of a MySQL server. By
 * default (false) a cell is saved as it is committed: the record's update is sent alone, in one
 * transaction, and the page reads its records again. Saves go to the server one at a time, and no
 * edit starts on a row whose save or reload is under way. A cell the server refused keeps the
 * typed value, marked, with the refusal under its row; it is saved again by committing a cell of
 * the row or with Save, or given up with Discard. A new row is not a cell of a record: it waits
 * for Save, as it needs several values before it can be stored. With the setting on, every edit
 * waits for Save; what will be written can be previewed. Deleting asks and then writes at once
 * either way.
 */
export function RecordGrid({
  columns,
  records,
  container,
  can,
  keyless = false,
  sort = [],
  onSort,
  onApplied,
  onReload,
  returning = false,
  limitChars = 60,
  cutLocked = false,
  references,
  view,
  onMoveColumn,
  rowLinks,
  onCopySelected,
  exportName,
  testId = 'engine-grid',
}: RecordGridProps) {
  // the declaration of each spatial column's type: whether it is typed as text does not wait for a row
  const spatialTypes = useMemo(() => {
    if (container === null) return []
    const ns = NS(container)
    const names = new Set(columns.filter((c) => c.rep === 'geometry').map((c) => c.nativeType))
    return [...names].map((nativeType) => ({ ns, nativeType }))
  }, [columns, container])
  const spatialInfo = useQueries({
    queries: spatialTypes.map(({ ns, nativeType }) => ({
      queryKey: qk.engineTypeInfo(ns, nativeType),
      queryFn: () => engineApi.typeInfo(ns, nativeType),
      staleTime: 300_000,
    })),
  })
  const typedSpatial = spatialTypes
    .filter((_, i) => spatialInfo[i]?.data?.spatial !== undefined)
    .map((x) => x.nativeType)
    .join('\n')
  // the display transformations of the container's columns (kept in the application's own store)
  const transform = useGridTransform(container)
  const cols = useMemo(() => {
    const typed = new Set(typedSpatial.split('\n'))
    return columns.map((c, i) =>
      // a spatial column the engine reads back from typed text ('SRID=4326;POINT(1 2)') — its type
      // has spatial facts, or its values came as the text of their bytes — is typed and written as text
      neutralColumn(c, i, {
        spatialText:
          c.rep === 'geometry' &&
          (typed.has(c.nativeType) ||
            records.some((r) => {
              const v = r.values[i]
              return typeof v === 'string' && isSpatialHex(v)
            })),
      }),
    )
  }, [columns, records, typedSpatial])
  // the columns that are shown, in the order the page arranged them; a cell keeps its column's index
  const shownCols = useMemo(() => {
    if (view === undefined) return cols
    const byName = new Map<string, NeutralColumn[]>()
    for (const c of cols) byName.set(c.name, [...(byName.get(c.name) ?? []), c])
    return shownNames([...byName.keys()], view ?? emptyColumnView()).flatMap((n) => byName.get(n) ?? [])
  }, [cols, view])
  const [dragged, setDragged] = useState<string | null>(null)
  const confirm = useConfirm()
  // edits wait for Save, or (the default) each cell is saved as it is committed
  const staged = editsAreStaged(useConfig().SaveCellsAtOnce)
  const [updates, setUpdates] = useState<Held['updates']>(NOTHING_HELD.updates)
  const [inserts, setInserts] = useState<Map<string, Cell>[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<{ row: string; col: number; initial: Cell } | null>(null)
  const [errors, setErrors] = useState<Held['errors']>(NOTHING_HELD.errors)
  const [conflicts, setConflicts] = useState<Held['conflicts']>(NOTHING_HELD.conflicts)
  // the same three as they are now, for a save that was waiting its turn when they changed
  const held = useRef<Held>(NOTHING_HELD)
  const putHeld = (next: Partial<Held>) => {
    held.current = { ...held.current, ...next }
    if (next.updates !== undefined) setUpdates(next.updates)
    if (next.errors !== undefined) setErrors(next.errors)
    if (next.conflicts !== undefined) setConflicts(next.conflicts)
  }
  const recordsRef = useRef(records)
  recordsRef.current = records
  // the records whose own save, and the reload after it, are waiting or under way
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set())
  const savingRef = useRef(new Set<string>())
  // every request that writes goes through this: one at a time, in the order they were asked
  const [serial] = useState(serialRunner)
  // the request the server could not take because the database was locked: made again on request
  const retry = useRef<(() => void) | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  const [viewer, setViewer] = useState<{ record: GridRecord; col: number } | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // which grid this is: another container, or other columns, is another grid
  const gridKey = JSON.stringify([container, columns.map((c) => c.name)])
  const lastGrid = useRef(gridKey)
  // a new page of records starts clean. Where cells are saved at once the records are also read
  // again after each save: what another row still holds (a refused edit, a new row) stays
  // biome-ignore lint/correctness/useExhaustiveDependencies: the records are the trigger
  useEffect(() => {
    const sameGrid = lastGrid.current === gridKey
    lastGrid.current = gridKey
    if (staged || !sameGrid) {
      putHeld(NOTHING_HELD)
      setInserts([])
      setSelected(new Set())
      setEditing(null)
      setFailure(null)
      return
    }
    const ids = new Set(records.flatMap((r) => (r.id === null ? [] : [r.id])))
    const stays = (rowKey: string) =>
      rowKey.startsWith('new:') || (rowKey.startsWith('id:') && ids.has(rowKey.slice(3)))
    putHeld(heldAfterReload(held.current, ids))
    setSelected((prev) => new Set([...prev].filter((id) => ids.has(id))))
    setEditing((prev) => (prev !== null && stays(prev.row) ? prev : null))
  }, [records])

  const writable = container !== null
  // a row whose save is under way is not unsaved yet: it is counted when the server refused it
  const pendingCount = [...updates].filter(([id, m]) => m.size > 0 && !saving.has(id)).length + inserts.length
  const waiting = busy || saving.size > 0
  const editableCol = (c: NeutralColumn) => writable && c.editor !== null

  const startEdit = async (record: GridRecord, rowKey: string, c: NeutralColumn) => {
    // while a save and the reload after it are under way the rows are about to be replaced
    const replaced = () => busy || (record.id !== null && savingRef.current.has(record.id))
    if (replaced()) return
    if (!can.update || !editableCol(c) || record.id === null || container === null) return
    const pending = updates.get(record.id)?.get(c.name)
    let initial: Cell = pending !== undefined ? pending : (record.values[c.index] ?? null)
    const cut = (record.truncated ?? []).some((p) => p.length === 1 && p[0] === c.name)
    if (cut && cutLocked) {
      showMessage(
        // i18n-new: a cell of a query result holds only the beginning of a long value and cannot be edited there
        t('This value was cut for display. Edit it on the Browse page of its table.'),
        null,
        'warning',
      )
      return
    }
    if (pending === undefined && cut) {
      // a cut value is only its beginning: the whole one is fetched before it is edited
      try {
        const whole = await engineApi.record(container, record.id)
        if (whole.record === null) {
          // i18n-new: the record behind a grid row is no longer what the grid shows
          showMessage(t('This row has changed or was deleted. Reload the page.'), null, 'error')
          return
        }
        initial = (whole.record.values as Cell[])[c.index] ?? null
      } catch (e) {
        showMessage(errorParts(e).message, null, 'error')
        return
      }
      if (replaced()) return
    }
    if (typeof initial !== 'string' && initial !== null) {
      // a value of another kind than the column's type is typed where the field takes such values
      if ((c.valueKinds === null && c.rep !== 'bytes') || typedText(initial) === null) return
      // a long binary value of a binary column is replaced from a file, not typed
      if (isBinaryCell(initial) && initial.bytes > TYPED_BYTES_MAX && c.rep !== 'bytes') {
        showMessage(
          // i18n-new: a grid cell holds too many bytes to be edited as hexadecimal digits in the grid
          t('This binary value is too long to be edited in the grid.'),
          null,
          'warning',
        )
        return
      }
    }
    setEditing({ row: rowKey, col: c.index, initial: editText(initial, c) })
  }

  const commitEdit = (
    record: GridRecord | null,
    insertIndex: number | null,
    c: NeutralColumn,
    value: Cell,
  ) => {
    setEditing(null)
    if (record !== null && record.id !== null) {
      const id = record.id
      const original = record.values[c.index] ?? null
      const cut = (record.truncated ?? []).some((p) => p.length === 1 && p[0] === c.name)
      const cells = new Map(held.current.updates.get(id) ?? [])
      if (!cut && sameCell(value, original)) cells.delete(c.name)
      else cells.set(c.name, value)
      putHeld({ updates: new Map(held.current.updates).set(id, cells) })
      if (staged) return
      // saved at once: the record's update goes now. A row that was refused goes again with it
      if (cells.size > 0) saveRecord(id)
      // every cell is what is stored again: nothing is left that the server refused
      else putHeld(heldWithout(held.current, new Set([`id:${id}`])))
    } else if (insertIndex !== null) {
      setInserts((prev) => prev.map((m, i) => (i === insertIndex ? new Map(m).set(c.name, value) : m)))
    }
  }

  /** `overwrite`: records changed whatever their version is now (the user chose to after a conflict). */
  const requestOf = (deletes: readonly string[] = [], overwrite: ReadonlySet<string> = new Set()) => {
    const versions = new Map<string, string>()
    for (const r of recordsRef.current)
      if (r.id !== null && r.version !== undefined && !overwrite.has(r.id)) versions.set(r.id, r.version)
    return buildChanges({
      updates: deletes.length > 0 ? new Map() : held.current.updates,
      inserts: deletes.length > 0 ? [] : inserts,
      deletes,
      versions,
    })
  }

  /**
   * Sends a change set and puts what the server said on the rows. `row`: the set is that record's
   * update alone (a cell saved at once), and only that row's state is touched; null: the set is
   * what Save or a delete sends, and its answer replaces what the rows said before.
   */
  const send = async (
    { changes, origins }: ReturnType<typeof buildChanges>,
    again: () => void,
    deletes: readonly string[],
    row: string | null,
  ) => {
    if (container === null || changes.length === 0) return
    setFailure(null)
    try {
      const r = await engineApi.applyChanges(
        container,
        returning ? { changes, returning: true } : { changes },
      )
      const refused = new Map<string, EngineError>()
      const stale = new Set<string>()
      const versioned = new Set<string>()
      r.results.forEach((res, i) => {
        const origin = origins[i]
        if (res.error === undefined || origin === undefined) return
        refused.set(rowKeyOf(origin), res.error)
        if (isVersionConflict(changes[i], res.error)) {
          stale.add(rowKeyOf(origin))
          versioned.add(rowKeyOf(origin))
        } else if (isStaleConflict(changes[i], res)) stale.add(rowKeyOf(origin))
      })
      if (row === null) putHeld({ errors: refused, conflicts: { rows: stale, versioned, deletes } })
      else {
        // what the other rows said stays; the conflict of a delete does not: its request is another
        const now = held.current
        const rest = heldWithout(
          now,
          new Set([`id:${row}`, ...(now.conflicts.deletes.length > 0 ? now.conflicts.rows : [])]),
        )
        putHeld({
          errors: new Map([...rest.errors, ...refused]),
          conflicts: {
            rows: new Set([...rest.conflicts.rows, ...stale]),
            versioned: new Set([...rest.conflicts.versioned, ...versioned]),
            deletes: [],
          },
        })
      }
      retry.current = again
      if (r.ok) {
        const affected = r.results.reduce((n, res) => n + res.affected, 0)
        showMessage(
          fill(ngettext('%1$d row affected.', '%1$d rows affected.', affected), affected),
          null,
          'success',
        )
        await onApplied?.({ response: r, origins })
        if (row !== null) {
          // the row is stored: it holds nothing. What other rows hold is not this save's
          await shown()
          const rest = heldWithout(held.current, new Set([`id:${row}`]))
          putHeld({ updates: rest.updates, errors: rest.errors, conflicts: rest.conflicts })
        } else if (staged || deletes.length === 0) {
          // everything was stored: nothing is pending, whether or not the reload brought other records
          putHeld({ updates: new Map() })
          setInserts([])
        }
        // rows deleted while cells are saved at once: what other rows hold was not part of it
      } else if (r.atomicity === 'each' && r.results.some((res) => res.error === undefined)) {
        // some were stored: the page shows them, the refusals stay on their rows until then
        await onApplied?.({ response: r, origins })
      }
    } catch (e) {
      retry.current = again
      setFailure(e)
    }
  }

  /** Save, or a delete: everything pending, or the deletes alone, in one request. */
  const apply = (deletes: readonly string[] = [], overwrite: ReadonlySet<string> = new Set()) =>
    serial(async () => {
      setBusy(true)
      try {
        await send(requestOf(deletes, overwrite), () => void apply(deletes, overwrite), deletes, null)
      } finally {
        setBusy(false)
      }
    })

  /**
   * A cell saved at once: the record's edited cells as one update, after the saves asked before
   * it. Until it and the reload after it are done, no edit starts on the row.
   */
  const saveRecord = (id: string, overwrite = false) => {
    if (savingRef.current.has(id)) return
    savingRef.current.add(id)
    setSaving(new Set(savingRef.current))
    void serial(async () => {
      try {
        // the version as the record is now: a save before this one may have read the rows again
        const version = overwrite ? undefined : recordsRef.current.find((r) => r.id === id)?.version
        await send(
          buildRecordUpdate(id, held.current.updates, version),
          () => saveRecord(id, overwrite),
          [],
          id,
        )
      } finally {
        savingRef.current.delete(id)
        setSaving(new Set(savingRef.current))
      }
    })
  }

  const showPreview = async (deletes: readonly string[] = []) => {
    if (container === null) return
    const { changes } = requestOf(deletes)
    try {
      const r = await engineApi.previewChanges(container, { changes })
      setPreview(previewText(r.statements))
    } catch (e) {
      setFailure(e)
    }
  }

  const removeSelected = () => remove([...selected])
  const remove = async (ids: readonly string[]) => {
    if (ids.length === 0) return
    const ok = await confirm({
      question: fill(
        // i18n-new: confirmation before the ticked rows of the grid are deleted
        ngettext(
          'Do you really want to delete %1$d row?',
          'Do you really want to delete %1$d rows?',
          ids.length,
        ),
        ids.length,
      ),
      destructive: true,
      force: true,
    })
    if (ok) await apply(ids)
  }

  /**
   * The ticked rows as a file or on the clipboard. A value the page holds only the beginning of is
   * read whole first, so the file is the data and not what fitted on the screen.
   */
  const [exporting, setExporting] = useState(false)
  const exportSelected = async (format: 'csv' | 'json' | 'clipboard') => {
    const chosen = records.filter((r) => r.id !== null && selected.has(r.id))
    if (chosen.length === 0) return
    setExporting(true)
    setFailure(null)
    try {
      const rows: Cell[][] = []
      for (const r of chosen) {
        let values = r.values
        if ((r.truncated ?? []).length > 0 && container !== null && r.id !== null && !cutLocked) {
          const whole = await engineApi.record(container, r.id)
          if (whole.record !== null && Array.isArray(whole.record.values)) values = whole.record.values
        }
        rows.push(shownCols.map((c) => values[c.index] ?? null))
      }
      const heads = shownCols.map((c) => ({ name: c.name }))
      if (format === 'clipboard') {
        const ok = await copyText(resultTsv(heads, rows))
        // i18n-new: the grid copied the result rows as tab-separated text
        if (ok) showMessage(t('Copied to clipboard.'), null, 'success')
      } else if (format === 'csv')
        saveTextFile(`${exportName ?? 'rows'}.csv`, 'text/csv', resultCsv(heads, rows))
      else saveTextFile(`${exportName ?? 'rows'}.json`, 'application/json', resultJson(heads, rows))
    } catch (e) {
      retry.current = null
      setFailure(e)
    } finally {
      setExporting(false)
    }
  }

  /**
   * After a conflict: the rows as they are now. What is pending goes, it was typed over old values;
   * where cells are saved at once that is the rows of the conflict, and what others hold stays.
   */
  const reload = () =>
    serial(async () => {
      if (onReload === undefined) return
      setBusy(true)
      try {
        await onReload()
        if (staged) discard()
        else {
          await shown()
          const rest = heldWithout(held.current, held.current.conflicts.rows)
          putHeld({ updates: rest.updates, errors: rest.errors, conflicts: rest.conflicts })
          setFailure(null)
        }
      } finally {
        setBusy(false)
      }
    })

  const discard = () => {
    putHeld(NOTHING_HELD)
    setInserts([])
    setFailure(null)
    setEditing(null)
  }

  // Ctrl+C (Cmd+C) on a cell that has the focus copies its whole value, unless text is selected
  const copyCell = (e: KeyboardEvent<HTMLTableCellElement>, value: Cell) => {
    if (e.key.toLowerCase() !== 'c' || !(e.ctrlKey || e.metaKey) || e.target !== e.currentTarget) return
    if ((window.getSelection()?.toString() ?? '') !== '') return
    e.preventDefault()
    void copyText(cellExportText(value) ?? 'NULL').then((ok) => {
      // i18n-new: after Ctrl+C on a grid cell put its value on the clipboard
      if (ok) showMessage(t('Copied to clipboard.'), null, 'success')
    })
  }

  // rows are ticked for what is done with several at once: delete, copy, export
  const selectable =
    writable &&
    records.some((r) => r.id !== null) &&
    (can.delete || onCopySelected !== undefined || exportName !== undefined)
  const rowActions = writable && rowLinks !== undefined
  const allIds = records.flatMap((r) => (r.id === null ? [] : [r.id]))
  const sortOf = (name: string) => sort.find((k) => k.field === name)
  const span = shownCols.length + (selectable ? 1 : 0) + 1

  return (
    <div data-testid={testId} aria-busy={waiting}>
      {failure !== null && (
        <EngineErrorBox
          error={failure}
          className="mb-2"
          retrying={waiting}
          onRetry={retry.current !== null ? () => retry.current?.() : undefined}
        />
      )}
      {writable && keyless && (can.update || can.delete) && records.length > 0 && (
        <MessageBox type="notice" className="mb-2">
          <span data-testid="engine-keyless">
            {/* i18n-new: shown above the rows of a table that has neither a primary key nor a unique index */}
            {t(
              'This table has no unique key. A row is addressed by where it is stored and by its content: an edit is refused when the row has changed in the meantime.',
            )}
          </span>
        </MessageBox>
      )}
      <div className="overflow-x-auto">
        <Table zebra className="min-w-full" data-testid={`${testId}-table`}>
          <thead>
            <tr>
              {selectable && (
                <th className="w-6">
                  <NativeCheckbox
                    aria-label={t('Check all')}
                    checked={allIds.length > 0 && allIds.every((id) => selected.has(id))}
                    onChange={(e) => setSelected(e.target.checked ? new Set(allIds) : new Set())}
                  />
                </th>
              )}
              <th className="w-6" />
              {shownCols.map((c) => {
                const s = sortOf(c.name)
                const label = (
                  <>
                    <span>{c.name}</span>
                    {s !== undefined &&
                      (s.dir === 'asc' ? (
                        <ArrowUp className="size-3.5" aria-label={t('Ascending')} />
                      ) : (
                        <ArrowDown className="size-3.5" aria-label={t('Descending')} />
                      ))}
                  </>
                )
                return (
                  <th
                    key={c.index}
                    data-column={c.name}
                    className={`${c.align === 'end' ? 'text-end!' : ''} ${dragged !== null && dragged !== c.name ? 'outline-dashed outline-1 outline-border-strong' : ''}`}
                    aria-sort={s === undefined ? 'none' : s.dir === 'asc' ? 'ascending' : 'descending'}
                    {...(onMoveColumn !== undefined
                      ? {
                          draggable: true,
                          onDragStart: (e) => {
                            e.dataTransfer.setData('text/plain', c.name)
                            e.dataTransfer.effectAllowed = 'move'
                            setDragged(c.name)
                          },
                          onDragEnd: () => setDragged(null),
                          onDragOver: (e) => {
                            if (dragged !== null && dragged !== c.name) e.preventDefault()
                          },
                          onDrop: (e) => {
                            e.preventDefault()
                            const name = dragged ?? e.dataTransfer.getData('text/plain')
                            setDragged(null)
                            if (name !== '' && name !== c.name) onMoveColumn(name, c.name)
                          },
                        }
                      : {})}
                  >
                    {onSort !== undefined ? (
                      <button
                        type="button"
                        className="inline-flex cursor-pointer items-center gap-1 font-semibold text-accent hover:underline"
                        onClick={(e) => onSort(c.name, e.shiftKey)}
                      >
                        {label}
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1">{label}</span>
                    )}
                    <div className="font-normal text-[11px] text-fg-muted">{c.nativeType}</div>
                    {c.readOnly !== null && (
                      <div
                        className="inline-flex items-center gap-1 font-normal text-[11px] text-fg-muted"
                        title={c.readOnly}
                        data-testid="engine-grid-readonly"
                      >
                        <Lock className="size-3" aria-hidden />
                        {/* i18n-new: under the header of a grid column whose values are made by database functions, not typed */}
                        {t('read-only')}
                      </div>
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {records.length === 0 && inserts.length === 0 && (
              <tr>
                <td colSpan={span} className="text-fg-muted" data-testid="engine-grid-empty">
                  {/* i18n-new: shown in a grid that has no rows */}
                  {t('No rows.')}
                </td>
              </tr>
            )}
            {records.map((record, ri) => {
              const rowKey = record.id !== null ? `id:${record.id}` : `row:${ri}`
              const cells = record.id !== null ? updates.get(record.id) : undefined
              const error = errors.get(rowKey)
              const cut = new Set((record.truncated ?? []).map((p) => p.join('\u0000')))
              return (
                <RowFragment
                  key={rowKey}
                  error={error}
                  span={span}
                  busy={waiting}
                  onRetry={() => retry.current?.()}
                  conflict={
                    conflicts.rows.has(rowKey) && record.id !== null
                      ? {
                          deleting: conflicts.deletes.length > 0,
                          busy: waiting,
                          ...(onReload !== undefined ? { onReload: () => void reload() } : {}),
                          // the same change without the version; a change that carried none is
                          // addressed by what the record was, and has nothing to leave out
                          ...(conflicts.versioned.has(rowKey)
                            ? {
                                onOverwrite: () =>
                                  // a cell saved at once is its row's own request
                                  staged || conflicts.deletes.length > 0
                                    ? void apply(conflicts.deletes, new Set([record.id as string]))
                                    : saveRecord(record.id as string, true),
                              }
                            : {}),
                        }
                      : undefined
                  }
                >
                  <tr
                    data-row={ri}
                    data-dirty={cells !== undefined && cells.size > 0 ? 'true' : undefined}
                    aria-busy={record.id !== null && saving.has(record.id) ? true : undefined}
                    className={record.id !== null && selected.has(record.id) ? 'bg-bg-inset!' : ''}
                  >
                    {selectable && (
                      <td>
                        {record.id !== null && (
                          <NativeCheckbox
                            // i18n-new: label of the checkbox that ticks a grid row
                            aria-label={t('Select row')}
                            checked={selected.has(record.id)}
                            onChange={(e) => {
                              const id = record.id as string
                              setSelected((prev) => {
                                const next = new Set(prev)
                                if (e.target.checked) next.add(id)
                                else next.delete(id)
                                return next
                              })
                            }}
                          />
                        )}
                      </td>
                    )}
                    <td className="whitespace-nowrap text-fg-muted">
                      {rowActions && record.id !== null && (
                        <span className="inline-flex items-center gap-1.5" data-testid="engine-row-actions">
                          {can.update && (
                            <Link
                              to={rowLinks.edit(record.id) as never}
                              className="edit_row_anchor inline-flex text-accent hover:text-accent-hover"
                              title={t('Edit')}
                              aria-label={t('Edit')}
                              data-testid="engine-row-edit"
                            >
                              <Pencil className="size-3.5" aria-hidden />
                            </Link>
                          )}
                          {can.insert && (
                            <Link
                              to={rowLinks.copy(record.id) as never}
                              className="copy_row_anchor inline-flex text-accent hover:text-accent-hover"
                              title={t('Copy')}
                              aria-label={t('Copy')}
                              data-testid="engine-row-copy"
                            >
                              <Copy className="size-3.5" aria-hidden />
                            </Link>
                          )}
                          {can.delete && (
                            <button
                              type="button"
                              className="delete_row_anchor inline-flex cursor-pointer text-error hover:opacity-80"
                              title={t('Delete')}
                              aria-label={t('Delete')}
                              disabled={waiting}
                              onClick={() => void remove([record.id as string])}
                              data-testid="engine-row-delete"
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </button>
                          )}
                        </span>
                      )}
                      {writable && record.id === null && (
                        <span
                          // i18n-new: tooltip of the lock on a row the server cannot address
                          title={t('This row cannot be addressed, so it cannot be edited.')}
                          data-testid="engine-row-locked"
                        >
                          <Lock className="size-3.5" aria-hidden />
                        </span>
                      )}
                    </td>
                    {shownCols.map((c) => {
                      const pending = cells?.get(c.name)
                      const value: Cell = pending !== undefined ? pending : (record.values[c.index] ?? null)
                      const isEditing = editing !== null && editing.row === rowKey && editing.col === c.index
                      const view = cellView(value, c, {
                        limitChars,
                        partial: pending === undefined && cut.has(c.name),
                      })
                      const canEdit =
                        can.update && record.id !== null && editableCol(c) && !(cutLocked && cut.has(c.name))
                      const big = view.truncated || view.kind === 'bytes' || view.code === 'json'
                      // a value that is part of a reference links to the record it names; a value
                      // that is being changed names nothing yet
                      const reference = references?.[c.index] ?? null
                      const href =
                        reference !== null && pending === undefined && view.kind !== 'null'
                          ? referenceHref(reference, record.values)
                          : null
                      const refTarget = reference?.relation.target.path.map((x) => x.name).join('.') ?? ''
                      return (
                        <td
                          key={c.index}
                          data-column={c.name}
                          data-pending={pending !== undefined ? 'true' : undefined}
                          // the server refused the row's change: the typed value is not stored
                          data-refused={pending !== undefined && error !== undefined ? 'true' : undefined}
                          // the server sent only the beginning of the value
                          data-cut={view.partial ? 'true' : undefined}
                          title={
                            view.partial
                              ? // i18n-new: tooltip of a cell whose long value the server cut for display
                                t('Only the beginning of this value is shown.')
                              : undefined
                          }
                          className={[
                            'group relative max-w-[28rem] align-top',
                            c.align === 'end' ? 'text-end tabular-nums' : '',
                            pending !== undefined ? 'bg-warning-bg!' : '',
                            pending !== undefined && error !== undefined
                              ? 'outline outline-1 -outline-offset-1 outline-error'
                              : '',
                            canEdit ? 'cursor-cell' : '',
                          ].join(' ')}
                          onDoubleClick={() => void startEdit(record, rowKey, c)}
                          tabIndex={-1}
                          onKeyDown={(e) => copyCell(e, value)}
                        >
                          {isEditing && container !== null ? (
                            <CellEditor
                              column={c}
                              ns={NS(container)}
                              initial={editing.initial}
                              onCommit={(v) => commitEdit(record, null, c, v)}
                              onCancel={() => setEditing(null)}
                            />
                          ) : (
                            <>
                              {href !== null ? (
                                <Link
                                  to={href as never}
                                  // i18n-new: tooltip of a value in a grid that refers to a row of another table; %s is that table
                                  title={t('Show the row this value refers to in %s', refTarget)}
                                  data-testid="engine-fk-link"
                                >
                                  {transform?.(c, value) ?? <CellText view={view} column={c} />}
                                </Link>
                              ) : (
                                (transform?.(c, value) ?? <CellText view={view} column={c} />)
                              )}
                              {big && (
                                <button
                                  type="button"
                                  className="absolute end-0.5 top-0.5 hidden cursor-pointer rounded bg-bg-elevated p-0.5 text-fg-muted shadow-sm hover:text-accent group-hover:block focus-visible:block"
                                  // i18n-new: button on a grid cell that opens the whole value in a dialog
                                  aria-label={t('Show the whole value')}
                                  // i18n-new: button on a grid cell that opens the whole value in a dialog
                                  title={t('Show the whole value')}
                                  onClick={() => setViewer({ record, col: c.index })}
                                >
                                  <Expand className="size-3.5" aria-hidden />
                                </button>
                              )}
                            </>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                </RowFragment>
              )
            })}
            {inserts.map((record, ii) => {
              const rowKey = `new:${ii}`
              const error = errors.get(rowKey)
              return (
                <RowFragment
                  key={rowKey}
                  error={error}
                  span={span}
                  busy={waiting}
                  onRetry={() => retry.current?.()}
                >
                  <tr data-new-row={ii} className="bg-bg-inset!">
                    {selectable && <td />}
                    <td>
                      <button
                        type="button"
                        className="cursor-pointer text-fg-muted hover:text-error"
                        // i18n-new: removes a not-yet-saved new row from the grid
                        aria-label={t('Remove this new row')}
                        // i18n-new: removes a not-yet-saved new row from the grid
                        title={t('Remove this new row')}
                        onClick={() => setInserts((prev) => prev.filter((_, i) => i !== ii))}
                      >
                        ×
                      </button>
                    </td>
                    {shownCols.map((c) => {
                      const has = record.has(c.name)
                      const value = record.get(c.name) ?? null
                      const isEditing = editing !== null && editing.row === rowKey && editing.col === c.index
                      return (
                        <td
                          key={c.index}
                          data-column={c.name}
                          className={`max-w-[28rem] cursor-cell align-top ${c.align === 'end' ? 'text-end' : ''}`}
                          onDoubleClick={() =>
                            c.editor !== null &&
                            setEditing({
                              row: rowKey,
                              col: c.index,
                              initial: has ? editText(value, c) : '',
                            })
                          }
                        >
                          {isEditing && container !== null ? (
                            <CellEditor
                              column={c}
                              ns={NS(container)}
                              initial={editing.initial}
                              onCommit={(v) => commitEdit(null, ii, c, v)}
                              onCancel={() => setEditing(null)}
                            />
                          ) : has ? (
                            <CellText view={cellView(value, c, { limitChars })} column={c} />
                          ) : (
                            // i18n-new: placeholder in a new row's cell that was not filled in: the column's default applies
                            <span className="text-fg-subtle italic">{t('default')}</span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                </RowFragment>
              )
            })}
          </tbody>
        </Table>
      </div>

      {writable && (can.insert || can.update || can.delete || selectable) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]" data-testid="engine-grid-actions">
          {can.insert && (
            <Button
              size="sm"
              onClick={() => setInserts((prev) => [...prev, new Map()])}
              data-testid="engine-add-row"
            >
              {/* i18n-new: adds an empty line to the grid for typing a new row */}
              {t('Add row')}
            </Button>
          )}
          {selectable && (onCopySelected !== undefined || exportName !== undefined) && (
            <span className="flex flex-wrap items-center gap-2" data-testid="engine-with-selected">
              <span className="text-fg-muted">{t('With selected:')}</span>
              {onCopySelected !== undefined && can.insert && (
                <Button
                  size="sm"
                  disabled={selected.size === 0 || waiting}
                  onClick={() =>
                    onCopySelected(
                      records.flatMap((r) => (r.id !== null && selected.has(r.id) ? [r.id] : [])),
                    )
                  }
                  data-testid="engine-copy-rows"
                >
                  {t('Copy')}
                </Button>
              )}
              {exportName !== undefined && (
                <>
                  <Button
                    size="sm"
                    disabled={selected.size === 0 || exporting}
                    onClick={() => void exportSelected('csv')}
                    data-testid="engine-export-rows-csv"
                  >
                    {/* i18n-new: exports the ticked rows of a grid as a CSV file */}
                    {t('Export as CSV')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={selected.size === 0 || exporting}
                    onClick={() => void exportSelected('json')}
                    data-testid="engine-export-rows-json"
                  >
                    {/* i18n-new: exports the ticked rows of a grid as a JSON file */}
                    {t('Export as JSON')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={selected.size === 0 || exporting}
                    onClick={() => void exportSelected('clipboard')}
                    data-testid="engine-export-rows-clipboard"
                  >
                    {t('Copy to clipboard')}
                  </Button>
                </>
              )}
            </span>
          )}
          {can.delete && selectable && (
            <>
              <Button
                size="sm"
                variant="destructive"
                disabled={selected.size === 0 || waiting}
                onClick={() => void removeSelected()}
                data-testid="engine-delete-rows"
              >
                {t('Delete')}
                {selected.size > 0 ? ` (${selected.size})` : ''}
              </Button>
              {selected.size > 0 && (
                <Button size="sm" variant="link" onClick={() => void showPreview([...selected])}>
                  {t('Preview SQL')}
                </Button>
              )}
            </>
          )}
          {pendingCount > 0 && (
            <span className="ms-auto flex flex-wrap items-center gap-2" data-testid="engine-pending">
              <span className="text-fg-muted">
                {fill(
                  // i18n-new: how many edited or new rows of the grid are not saved yet
                  ngettext('%1$d unsaved row', '%1$d unsaved rows', pendingCount),
                  pendingCount,
                )}
              </span>
              <Button
                size="sm"
                variant="link"
                onClick={() => void showPreview()}
                data-testid="engine-preview"
              >
                {t('Preview SQL')}
              </Button>
              <Button size="sm" onClick={discard} disabled={waiting}>
                {/* i18n-new: throws away the unsaved edits of the grid */}
                {t('Discard')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => void apply()}
                disabled={waiting}
                data-testid="engine-save"
              >
                {t('Save')}
              </Button>
            </span>
          )}
        </div>
      )}

      <PreviewSqlDialog sql={preview} onClose={() => setPreview(null)} />
      {viewer !== null && (
        <ValueViewer
          container={container}
          record={viewer.record}
          column={cols[viewer.col] as NeutralColumn}
          cutLocked={cutLocked}
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  )
}

/** A row, then what the server said when it refused the row's change. */
/** What a row offers after the server refused its change for the record's version. */
interface RowConflict {
  /** The refused change was a delete. */
  deleting: boolean
  busy: boolean
  onReload?: () => void
  /** Sends the change again whatever the record is now; absent when the change cannot be made that way. */
  onOverwrite?: () => void
}

function RowFragment({
  children,
  error,
  span,
  conflict,
  busy = false,
  onRetry,
}: {
  children: ReactNode
  error: EngineError | undefined
  span: number
  conflict?: RowConflict | undefined
  busy?: boolean
  /** Sends the grid's changes again (after a refusal that says the database was locked). */
  onRetry?: () => void
}) {
  return (
    <>
      {children}
      {error !== undefined && conflict !== undefined ? (
        <tr data-testid="engine-row-conflict">
          <td colSpan={span}>
            <MessageBox type="error">
              <div className="space-y-2">
                <p>
                  {conflict.deleting
                    ? // i18n-new: a row of the grid could not be deleted because its stored version is newer than the one the page read
                      t(
                        'This row was changed by someone else since you opened it, so it was not deleted. Nothing was saved.',
                      )
                    : // i18n-new: an edited row of the grid could not be saved because its stored version is newer than the one the page read
                      t(
                        'This row was changed by someone else since you opened it, so your edit was not saved. Nothing was saved.',
                      )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {conflict.onReload !== undefined && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={conflict.busy}
                      onClick={conflict.onReload}
                      // i18n-new: tooltip of the button that reads a grid's rows again after a conflict
                      title={t('Shows the rows as they are stored now. Your unsaved edits are discarded.')}
                      data-testid="engine-conflict-reload"
                    >
                      {/* i18n-new: button under a conflict message of the grid: reads the rows again */}
                      {t('Reload the rows')}
                    </Button>
                  )}
                  {conflict.onOverwrite !== undefined && (
                    <Button
                      size="sm"
                      disabled={conflict.busy}
                      onClick={conflict.onOverwrite}
                      data-testid="engine-conflict-overwrite"
                    >
                      {conflict.deleting
                        ? // i18n-new: button under a conflict message of the grid: deletes the row although someone else changed it
                          t('Delete it anyway')
                        : // i18n-new: button under a conflict message of the grid: stores the typed values over the other person's change
                          t('Save my values anyway')}
                    </Button>
                  )}
                </div>
              </div>
            </MessageBox>
          </td>
        </tr>
      ) : (
        error !== undefined && (
          <tr data-testid="engine-row-error">
            <td colSpan={span}>
              <EngineErrorBox error={error} onRetry={onRetry} retrying={busy} />
            </td>
          </tr>
        )
      )}
    </>
  )
}

/**
 * The kind a value is of, beside the value, where it is not the kind its column's type would make
 * it: text in a number column, bytes in a column that is not binary.
 */
function KindBadge({ kind }: { kind: string }) {
  return (
    <span
      className="ms-1.5 inline-block rounded-sm border border-border bg-bg-subtle px-1 align-baseline font-normal font-sans text-[10px] text-fg-muted leading-4"
      // i18n-new: tooltip of the mark beside a grid value that is stored as another kind than its column's type; %s is the kind (text, integer, blob)
      title={t('Stored as %s, which is not what the type of the column says.', kind)}
      data-testid="engine-cell-kind"
    >
      {kind}
    </span>
  )
}

function CellText({
  view,
  column,
}: {
  view: ReturnType<typeof cellView>
  column?: Pick<NeutralColumn, 'rep' | 'valueKinds'>
}) {
  if (view.kind === 'null') return <span className="text-fg-subtle italic">NULL</span>
  if (view.kind === 'bytes') {
    // bytes where the column's type is not binary: said, as for any value of another kind
    const word = column !== undefined && column.rep !== 'bytes' ? column.valueKinds?.bytes : undefined
    return (
      <span className="font-mono text-xs">
        {view.text} <span className="text-fg-muted">({view.bytes} B)</span>
        {word !== undefined && <KindBadge kind={word} />}
      </span>
    )
  }
  const cls = view.code !== null ? 'font-mono text-xs' : ''
  return (
    <span className={`whitespace-pre-wrap break-words ${cls}`}>
      {view.text}
      {view.partial && !view.text.endsWith('…') ? '…' : ''}
      {view.tag !== null && <KindBadge kind={view.tag} />}
    </span>
  )
}

const BOOL = [
  { value: 't', label: 'true' },
  { value: 'f', label: 'false' },
]

/**
 * The editor of one cell: by the column's representation a choice (booleans, enumerations) or a
 * text. Enter hands the value to the grid (which saves it, or holds it until Save), Escape gives
 * up; a nullable column has NULL.
 */
export function CellEditor({
  column,
  ns,
  initial,
  onCommit,
  onCancel,
}: {
  column: Pick<NeutralColumn, 'name' | 'rep' | 'nativeType' | 'nullable'> &
    Partial<Pick<NeutralColumn, 'valueKinds'>>
  ns: ObjectRef
  initial: Cell
  onCommit: (value: Cell) => void
  onCancel: () => void
}) {
  // a binary value longer than is typed in the grid is replaced from a file, or set NULL
  const tooLong = isBinaryCell(initial) && initial.bytes > TYPED_BYTES_MAX
  const [text, setText] = useState(tooLong ? '' : (typedText(initial) ?? ''))
  const [isNull, setIsNull] = useState(initial === null)
  // how the value is stored, where the field takes more than its type's own kind
  const kinds = kindsOf({ valueKinds: column.valueKinds ?? null })
  const [kind, setKind] = useState(() => {
    // the bytes of a binary column are typed as hexadecimal digits
    if (column.rep === 'bytes') return BYTES_KIND
    const k =
      initial === null
        ? startKind({ rep: column.rep, valueKinds: column.valueKinds ?? null })
        : kindOfCell(initial)
    return kinds.includes(k) ? k : OWN_KIND
  })
  const [invalid, setInvalid] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const valueBox = useRef<HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement>(null)
  const done = useRef(false)
  // while the geometry editor is open, focus is in its dialog: that is not leaving the cell
  const [drawing, setDrawing] = useState(false)
  const drawingRef = useRef(false)
  const draw = (on: boolean) => {
    drawingRef.current = on
    setDrawing(on)
  }
  const type = useQuery({
    queryKey: qk.engineTypeInfo(ns, column.nativeType),
    queryFn: () => engineApi.typeInfo(ns, column.nativeType),
    enabled: column.rep === 'enum' || column.rep === 'geometry',
    staleTime: 300_000,
  })
  const facts = column.rep === 'geometry' ? type.data?.spatial : undefined
  const temporal = temporalOf(column.rep)
  const maxBytes = useUploadLimit(ns)
  const current = isNull ? '' : text
  const drawn = facts !== undefined && drawing ? editorInput(facts, current) : null
  const choices =
    kind !== OWN_KIND
      ? null
      : column.rep === 'boolean'
        ? BOOL
        : column.rep === 'enum' && type.data?.enumValues !== undefined
          ? type.data.enumValues.map((v) => ({ value: v, label: v }))
          : null
  const multiline = column.rep === 'text' || column.rep === 'json' || text.includes('\n') || text.length > 60

  const commit = () => {
    if (done.current) return
    // nothing typed in place of a value too long to show: it stays as it is
    if (tooLong && !isNull) {
      cancel()
      return
    }
    const value = isNull ? null : cellOfKind(kind, text)
    // not a value of the chosen kind (bytes that are not hexadecimal digits): the editor stays
    if (!isNull && value === null) {
      setInvalid(true)
      return
    }
    done.current = true
    onCommit(value)
  }
  const cancel = () => {
    done.current = true
    onCancel()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancel()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      commit()
    }
  }
  const control =
    'w-full min-w-32 rounded-(--radius) border border-accent bg-bg px-1 py-0.5 text-[13px] text-fg text-start'
  return (
    <div
      ref={box}
      className="flex min-w-40 flex-col gap-1"
      data-testid="engine-cell-editor"
      onBlur={(e) => {
        // leaving the editor stores the value; moving inside it (to NULL, to the geometry editor) does not
        if (drawingRef.current) return
        if (!box.current?.contains(e.relatedTarget as Node | null)) commit()
      }}
    >
      {choices !== null ? (
        <select
          // biome-ignore lint/a11y/noAutofocus: the editor opens on the user's double click
          autoFocus
          ref={valueBox}
          className={control}
          aria-label={column.name}
          value={isNull ? '' : text}
          onChange={(e) => {
            setText(e.target.value)
            setIsNull(false)
          }}
          onKeyDown={onKey}
        >
          {(isNull || !choices.some((c) => c.value === text)) && (
            <option value={isNull ? '' : text}>{isNull ? '' : text}</option>
          )}
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      ) : multiline ? (
        <textarea
          // biome-ignore lint/a11y/noAutofocus: the editor opens on the user's double click
          autoFocus
          ref={valueBox}
          className={`${control} font-mono`}
          aria-label={column.name}
          rows={Math.min(10, Math.max(2, text.split('\n').length, Math.ceil(text.length / 50)))}
          value={isNull ? '' : text}
          onChange={(e) => {
            setText(e.target.value)
            setIsNull(false)
          }}
          onKeyDown={onKey}
        />
      ) : (
        <input
          // biome-ignore lint/a11y/noAutofocus: the editor opens on the user's double click
          autoFocus
          ref={valueBox}
          className={control}
          aria-label={column.name}
          readOnly={tooLong}
          // i18n-new: the length of a binary value too long to edit as hexadecimal digits
          placeholder={
            tooLong && isBinaryCell(initial)
              ? // i18n-new: the size of a binary value too long to show
                fill(ngettext('%1$d byte', '%1$d bytes', initial.bytes), initial.bytes)
              : undefined
          }
          value={isNull ? '' : text}
          onChange={(e) => {
            setText(e.target.value)
            setIsNull(false)
          }}
          onKeyDown={onKey}
        />
      )}
      {kind === OWN_KIND && temporal !== null && (
        <TemporalTool
          kind={temporal}
          nativeType={column.nativeType}
          value={isNull ? '' : text}
          onChange={(v) => {
            setText(v)
            setIsNull(false)
          }}
        />
      )}
      {(kind === BYTES_KIND || (kind === OWN_KIND && column.rep === 'bytes')) && (
        <BytesTool
          name={`${column.name}.bin`}
          hex={isNull ? null : text}
          maxBytes={maxBytes}
          onBytes={(bytes) => {
            // a file is stored as it is, however long: it is not typed
            done.current = true
            onCommit({ b64: base64Of(bytes), bytes: bytes.length })
          }}
        />
      )}
      {kinds.length > 1 && (
        <label className="flex items-center gap-1 text-start text-[11px] text-fg-muted">
          {/* i18n-new: label of the choice, in a grid cell's editor, of the kind a value is stored as (integer, real, text, blob) */}
          {t('Store as')}
          <select
            className="rounded-(--radius) border border-border bg-bg px-1 py-0.5 text-[11px] text-fg"
            value={kind}
            disabled={isNull}
            onChange={(e) => {
              setKind(e.target.value)
              setInvalid(false)
            }}
            onKeyDown={onKey}
            // i18n-new: tooltip of the choice of the kind a value is stored as; "automatic" is its first entry
            title={t('Automatic: the value is stored as the type of the column makes of it.')}
            data-testid="engine-cell-kind-choice"
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k === OWN_KIND
                  ? // i18n-new: first entry of the choice of the kind a value is stored as: the column's type decides
                    t('automatic')
                  : k === BYTES_KIND
                    ? `${column.valueKinds?.bytes ?? ''} (hex)`
                    : k}
              </option>
            ))}
          </select>
        </label>
      )}
      {invalid && (
        <span className="text-start text-[11px] text-error" role="alert" data-testid="engine-cell-invalid">
          {/* i18n-new: under a grid cell's editor: the typed text is not a binary value written as hexadecimal digits */}
          {t('Type the bytes as hexadecimal digits, for example 48656c6c6f.')}
        </span>
      )}
      {column.nullable !== false && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex items-center gap-1 text-start text-[11px] text-fg-muted">
          <NativeCheckbox
            checked={isNull}
            onChange={(e) => setIsNull(e.target.checked)}
            onKeyDown={onKey}
            data-testid="engine-cell-null"
          />
          NULL
        </label>
      )}
      {facts !== undefined && (
        <Button
          size="sm"
          className="self-start"
          disabled={!editorTakes(facts, current)}
          onClick={() => draw(true)}
          data-testid="engine-cell-geometry"
          title={
            editorTakes(facts, current)
              ? undefined
              : // i18n-new: why the geometry editor button of a spatial field is disabled
                t(
                  'The geometry editor draws two-dimensional points, lines and polygons. Type this value as text.',
                )
          }
        >
          {t('Edit/Insert')}
        </Button>
      )}
      {facts !== undefined && drawn !== null && (
        <GisEditor
          field={column.name}
          columnType={drawn.columnType}
          value={drawn.value}
          onClose={() => draw(false)}
          onCloseAutoFocus={(e) => {
            // back to the value, where Enter stores it
            e.preventDefault()
            valueBox.current?.focus()
          }}
          onCopy={(v) => {
            setText(editorOutput(facts, v))
            setIsNull(false)
            draw(false)
          }}
        />
      )}
    </div>
  )
}

/**
 * The whole value of a cell: fetched from the server when the grid only had its beginning. JSON is
 * indented, bytes are a hex dump with their length, everything else is its text.
 */
function ValueViewer({
  container,
  record,
  column,
  cutLocked = false,
  onClose,
}: {
  container: ObjectRef | null
  record: GridRecord
  column: NeutralColumn
  cutLocked?: boolean
  onClose: () => void
}) {
  const cut = (record.truncated ?? []).some((p) => p.length === 1 && p[0] === column.name)
  const shown = record.values[column.index] ?? null
  const binary = isBinaryCell(shown)
  // bytes are cut by the server too: the grid has what it was sent
  // a statement's columns are not the stored record's: its cells are shown as they were sent
  const needsWhole = !cutLocked && container !== null && record.id !== null && (cut || binary)
  const whole = useQuery({
    queryKey: qk.engineWholeRecord(container ?? { server: 0, path: [] }, record.id ?? ''),
    queryFn: () => engineApi.record(container as ObjectRef, record.id as string),
    enabled: needsWhole,
    staleTime: 0,
    gcTime: 0,
  })
  let value: Cell = shown
  let gone = false
  if (needsWhole && whole.data !== undefined) {
    if (whole.data.record === null) gone = true
    else value = (whole.data.record.values as Cell[])[column.index] ?? null
  }
  let body: ReactNode
  let text = ''
  if (needsWhole && whole.isPending) body = <p className="text-fg-muted">{t('Loading…')}</p>
  else if (whole.isError) body = <EngineErrorBox error={whole.error} />
  else if (gone)
    // i18n-new: the record behind a grid row is no longer what the grid shows
    body = <MessageBox type="error">{t('This row has changed or was deleted. Reload the page.')}</MessageBox>
  else if (value === null) body = <span className="text-fg-subtle italic">NULL</span>
  else if (isBinaryCell(value)) {
    text = hexDump(value.b64)
    body = (
      <>
        <p className="mb-2 text-fg-muted" data-testid="engine-viewer-size">
          {/* i18n-new: the length of a binary value in the value viewer */}
          {fill(ngettext('%1$d byte', '%1$d bytes', value.bytes), value.bytes)}
        </p>
        <pre className="overflow-auto font-mono text-xs" dir="ltr">
          {text}
        </pre>
      </>
    )
  } else {
    // a value of another kind than its column's type is its text: the kind is said in the grid
    text =
      typeof value === 'string'
        ? (editText(value, column) as string)
        : isTaggedCell(value)
          ? value.v
          : JSON.stringify(value, null, 2)
    if (column.rep === 'json') text = prettyJson(text)
    body = (
      <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs" dir="ltr">
        {text}
      </pre>
    )
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" aria-describedby={undefined} closeLabel={t('Close')}>
        <DialogHeader>
          <DialogTitle>
            {column.name} <span className="font-normal text-fg-muted text-xs">{column.nativeType}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          {cutLocked && cut && (
            <p className="mb-2 text-fg-muted" data-testid="engine-viewer-cut">
              {/* i18n-new: above a long value of a query result in the value viewer: only its beginning was sent */}
              {t('Only the beginning of this value is shown.')}
            </p>
          )}
          <div data-testid="engine-viewer">{body}</div>
        </DialogBody>
        <DialogFooter>
          {isBinaryCell(value) && !gone && (
            <Button
              onClick={() => saveBytes(`${column.name}.bin`, bytesOfBase64((value as { b64: string }).b64))}
              data-testid="engine-viewer-download"
            >
              {t('Download')}
            </Button>
          )}
          {text !== '' && (
            <Button
              onClick={() => {
                void navigator.clipboard?.writeText(text)
                // i18n-new: toast after a value or a definition was copied
                showMessage(t('Copied to clipboard'), null, 'success')
              }}
            >
              {t('Copy')}
            </Button>
          )}
          <Button onClick={onClose}>{t('Close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
