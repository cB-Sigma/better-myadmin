import type {
  RelationPageResponse,
  RelationRef,
  RelationSaveRequest,
  RelationSuggestion,
  RelationSuggestionsResponse,
  SqlMessage,
} from '@bettermyadmin/contracts'
import { sprintf } from '@bettermyadmin/i18n'
import {
  Button,
  Label,
  Loading,
  MessageBox,
  NativeCheckbox,
  Panel,
  PanelBody,
  useConfirm,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { api, errorMessage } from '../../../lib/api'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys'

/**
 * Suggested relations (BetterMyAdmin-only, parity exception X66;
 * docs/features/05-database-level.md): relations that are not declared as foreign keys, found by
 * fixed rules from the joins of recorded statements, the names and types of the columns and a
 * check of the values. The server keeps the result (apps/server/src/database/relation-suggestions.ts);
 * this panel shows it at once, with when it was computed and a "Check now" button.
 *
 * On the Knowledge graph tab the selected ones are used for the export and saved as internal
 * relations; on a table's Relation view they are saved as internal relations, or made a FOREIGN
 * KEY one at a time. High and medium confidence come ticked; low confidence does not.
 */
export const suggestionsKey = (ref: { server: number; db: string }, table?: string) =>
  qk.relationSuggestions(ref, table ?? null)

const refOf = (s: RelationSuggestion): RelationRef => ({
  table: s.table,
  columns: s.columns,
  refTable: s.refTable,
  refColumns: s.refColumns,
})

/** The BetterMyAdmin-only texts (X66): new msgids, not in phpMyAdmin's catalogue. */
function labels() {
  return {
    // i18n-new: Suggested relations (X66) panel title
    title: t('Suggested relations'),
    // i18n-new: Suggested relations (X66) introduction
    intro: t(
      'Relations that are not declared as foreign keys, found by fixed rules: the joins of recorded statements, the names and types of the columns, and a check of the values.',
    ),
    // i18n-new: Suggested relations (X66) when the suggestions were computed
    checked: t('Last checked: %s'),
    // i18n-new: Suggested relations (X66) never computed
    never: t('Not checked yet.'),
    // i18n-new: Suggested relations (X66) button
    checkNow: t('Check now'),
    // i18n-new: Suggested relations (X66) a refresh is running
    refreshing: t('Checking in the background…'),
    // i18n-new: Suggested relations (X66) the schema changed since the check
    stale: t('The tables have changed since: check again for an up-to-date list.'),
    // i18n-new: Suggested relations (X66) nothing found
    none: t('No relations to suggest.'),
    // i18n-new: Suggested relations (X66) confidence
    high: t('High confidence'),
    // i18n-new: Suggested relations (X66) confidence
    medium: t('Medium confidence'),
    // i18n-new: Suggested relations (X66) confidence
    low: t('Low confidence'),
    // i18n-new: Suggested relations (X66) the collapsed list of low-confidence suggestions, with their number
    lowGroup: t('Low confidence (%d): not selected'),
    // i18n-new: Suggested relations (X66) two parents are equally plausible
    ambiguous: t('Two tables fit equally well: choose one.'),
    // i18n-new: Suggested relations (X66) reason: statements and how often they ran
    joined: t('joined in recorded statements: %1$d distinct, run %2$d×'),
    // i18n-new: Suggested relations (X66) reason
    nameMatches: t('the name matches'),
    // i18n-new: Suggested relations (X66) reason: every checked value exists in the other table
    allMatch: t('all checked values match (%d)'),
    // i18n-new: Suggested relations (X66) reason: share of the checked values that exist in the other table
    someMatch: t('checked values that match: %1$d of %2$d'),
    // i18n-new: Suggested relations (X66) reason: the check stopped at its limit
    sampled: t('(the first %d values)'),
    // i18n-new: Suggested relations (X66) reason
    noValues: t('no values to check'),
    // i18n-new: Suggested relations (X66) reason
    unchecked: t('the values were not checked'),
    // i18n-new: Suggested relations (X66) type difference
    signedness: t('signed and unsigned'),
    // i18n-new: Suggested relations (X66) type difference
    length: t('different lengths'),
    // i18n-new: Suggested relations (X66) type difference
    width: t('different integer sizes'),
    // i18n-new: Suggested relations (X66) row action
    reject: t('Not a relation'),
    // i18n-new: Suggested relations (X66) button on the Knowledge graph tab
    use: t('Use selected'),
    // i18n-new: Suggested relations (X66) button on the Relation view
    saveInternal: t('Save as internal relation'),
    // i18n-new: Suggested relations (X66) row action on the Relation view
    createFk: t('Create foreign key'),
    // i18n-new: Suggested relations (X66) result: saved internal relations
    saved: t('Saved as internal relations: %d.'),
    // i18n-new: Suggested relations (X66) result: used for this export, not saved
    exportOnly: t(
      'Used for this export only: %d (relations of several columns, or no configuration storage).',
    ),
    // i18n-new: Suggested relations (X66) result on the Relation view: could not be saved
    notSaved: t('Could not be saved: %d (relations of several columns, or no configuration storage).'),
    // i18n-new: Suggested relations (X66) how many are used in the export
    inUse: t('Suggested relations used in this export, marked as inferred: %d.'),
    // i18n-new: Suggested relations (X66) KnowledgeGraphAutoRelations is on
    autoApply: t('High-confidence suggestions are written into every export (KnowledgeGraphAutoRelations).'),
    // i18n-new: Suggested relations (X66) why no foreign key can be created
    fkEngine: t('No foreign key: the storage engine does not support them.'),
    // i18n-new: Suggested relations (X66) why no foreign key can be created
    fkPartitioned: t('No foreign key: a partitioned table cannot have one.'),
    // i18n-new: Suggested relations (X66) why no foreign key can be created
    fkTypes: t('No foreign key: the column types differ.'),
    // i18n-new: Suggested relations (X66) why no foreign key can be created
    fkOrphans: t('No foreign key: some values have no matching row.'),
    // i18n-new: Suggested relations (X66) why no foreign key can be created
    fkUnchecked: t('No foreign key: not every value was checked.'),
    // i18n-new: Suggested relations (X66) notice
    psOff: t('The server does not record statements (performance_schema is off): names and values only.'),
    // i18n-new: Suggested relations (X66) notice
    psDenied: t(
      'Your account cannot read the recorded statements (performance_schema): names and values only.',
    ),
    // i18n-new: Suggested relations (X66) notice
    incomplete: t('Not every candidate was checked against the values: the check ran out of time.'),
  }
}
type L = ReturnType<typeof labels>

const side = (table: string, columns: string[]) =>
  `${table}.${columns.length === 1 ? columns[0] : `(${columns.join(', ')})`}`

/** Why a suggestion is made, with its numbers. */
export function reasons(s: RelationSuggestion, l: L): string {
  const out: string[] = []
  if (s.join !== null) out.push(sprintf(l.joined, s.join.shapes, s.join.executions))
  if (s.name !== null) out.push(l.nameMatches)
  if (s.data === null) out.push(l.unchecked)
  else if (s.data.sampled === 0) out.push(l.noValues)
  else {
    const all = s.data.matched === s.data.sampled
    let text = all
      ? sprintf(l.allMatch, s.data.sampled)
      : sprintf(l.someMatch, s.data.matched, s.data.sampled)
    if (s.data.limited) text += ` ${sprintf(l.sampled, s.data.sampled)}`
    out.push(text)
  }
  for (const n of s.typeNotes) out.push(l[n])
  return out.join('; ')
}

const FK_REASON: Record<NonNullable<RelationSuggestion['fkBlocked']>, keyof L> = {
  engine: 'fkEngine',
  partitioned: 'fkPartitioned',
  types: 'fkTypes',
  orphans: 'fkOrphans',
  unchecked: 'fkUnchecked',
}

export function SuggestedRelations({
  server,
  db,
  table,
  tables,
  onUse,
  inUse = 0,
  relationPage,
  onMessages,
}: {
  server: number
  db: string
  /** the Relation view of this table: its suggestions, saved as internal relations or made foreign keys */
  table?: string
  /** the Knowledge graph tab: only relations between these tables */
  tables?: readonly string[]
  /** the Knowledge graph tab: the relations to write into the export that could not be saved */
  onUse?: (relations: RelationRef[]) => void
  inUse?: number
  /** the Relation view's page data: what "Create foreign key" sends along (the existing constraints) */
  relationPage?: RelationPageResponse
  onMessages?: (m: SqlMessage[]) => void
}) {
  const l = labels()
  const ref = { server, db }
  const qc = useQueryClient()
  const confirm = useConfirm()
  const key = suggestionsKey(ref, table)
  const q = useQuery({
    queryKey: key,
    queryFn: () => api.relationSuggestions(ref, table),
    // a background refresh is running: look again until it is done
    refetchInterval: (query) => (query.state.data?.refreshing ? 2000 : false),
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [ticks, setTicks] = useState<Record<string, boolean>>({})
  const data = q.data
  const shown = useMemo(() => {
    const list = data?.suggestions ?? []
    if (tables === undefined) return list
    const names = new Set(tables)
    return list.filter((s) => names.has(s.table) && names.has(s.refTable))
  }, [data, tables])
  // a new result starts from its own defaults
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on a new result only
  useEffect(() => setTicks({}), [data?.computedAt])
  const ticked = (s: RelationSuggestion) => ticks[s.id] ?? s.selected
  const chosen = shown.filter(ticked)

  const put = (r: RelationSuggestionsResponse) => {
    qc.setQueryData(key, r)
  }
  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      await fn()
    } catch (e) {
      setError(errorMessage(e).text)
    } finally {
      setBusy(false)
    }
  }
  const everywhere = async () => {
    // the relations of the database changed: the pages that show them read again
    await qc.invalidateQueries({ queryKey: qk.db(ref) })
  }

  const check = () => act(async () => put(await api.relationSuggestionsRefresh(ref, table)))
  const reject = (s: RelationSuggestion) =>
    act(async () => put(await api.relationSuggestionsReject(ref, [s.id], table)))
  const useSelected = () =>
    act(async () => {
      const relations = chosen.map(refOf)
      if (relations.length === 0) return
      const r = await api.relationSuggestionsSave(ref, relations, table)
      const parts: string[] = []
      if (r.saved > 0) parts.push(sprintf(l.saved, r.saved))
      if (r.notSaved.length > 0)
        parts.push(sprintf(onUse === undefined ? l.notSaved : l.exportOnly, r.notSaved.length))
      setNote(parts.join(' '))
      onUse?.(r.notSaved)
      if (r.saved > 0) await everywhere()
      put(r)
    })
  const createFk = (s: RelationSuggestion) =>
    act(async () => {
      if (relationPage === undefined || table === undefined) return
      const scope = { server, db, table }
      const request = (preview: boolean): RelationSaveRequest => ({
        foreignKeys: [
          ...relationPage.foreignKeys.map((k) => ({
            constraintName: k.constraint ?? '',
            onDelete: k.onDelete,
            onUpdate: k.onUpdate,
            columns: k.indexList,
            refDb: k.refDb,
            refTable: k.refTable,
            refColumns: k.refIndexList,
          })),
          {
            constraintName: '',
            onDelete: 'RESTRICT',
            onUpdate: 'RESTRICT',
            columns: s.columns,
            refDb: db,
            refTable: s.refTable,
            refColumns: s.refColumns,
          },
        ],
        preview,
      })
      // the statement the Relation view itself would run for this row, shown before it runs
      const sql = (await api.tableRelationSave(scope, request(true))).preview ?? ''
      if (sql.trim() === '') return
      if (!(await confirm({ question: t('Do you really want to execute "%s"?', sql.trim()) }))) return
      const r = await api.tableRelationSave(scope, request(false))
      onMessages?.(r.messages)
      await everywhere()
    })

  const row = (s: RelationSuggestion) => (
    <li key={s.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1.5" data-suggestion={s.id}>
      <Label className="flex min-w-0 items-baseline gap-2">
        <NativeCheckbox
          className="shrink-0 translate-y-0.5"
          name="suggested_relation"
          checked={ticked(s)}
          onChange={(e) => setTicks((x) => ({ ...x, [s.id]: e.target.checked }))}
        />
        <span className="min-w-0 break-words font-mono text-xs">
          {side(s.table, s.columns)} → {side(s.refTable, s.refColumns)}
        </span>
      </Label>
      <span
        className={`rounded-(--radius) border border-border bg-bg-subtle px-1.5 text-xs ${s.confidence === 'high' ? 'font-semibold' : ''}`}
        data-confidence={s.confidence}
      >
        {l[s.confidence]}
      </span>
      <span className="min-w-0 basis-full text-fg-muted text-xs min-[900px]:basis-auto">
        {reasons(s, l)}
        {s.ambiguous ? ` — ${l.ambiguous}` : ''}
      </span>
      <span className="ml-auto flex flex-wrap items-baseline gap-3 text-xs">
        {table !== undefined &&
          relationPage !== undefined &&
          (s.fkBlocked === null && relationPage.isForeignKeySupported ? (
            <button
              type="button"
              className="create_suggested_fk text-accent hover:underline"
              disabled={busy}
              onClick={() => void createFk(s)}
            >
              {l.createFk}
            </button>
          ) : (
            <span className="text-fg-muted">{l[FK_REASON[s.fkBlocked ?? 'engine']]}</span>
          ))}
        <button
          type="button"
          className="reject_suggested_relation text-accent hover:underline"
          disabled={busy}
          onClick={() => void reject(s)}
        >
          {l.reject}
        </button>
      </span>
    </li>
  )

  const strong = shown.filter((s) => s.confidence !== 'low')
  const weak = shown.filter((s) => s.confidence === 'low')
  return (
    <Panel title={l.title} className="mb-3" id="suggested_relations" headerId="suggested_relations_title">
      <PanelBody>
        <p className="mb-2 max-w-[90ch] text-fg-muted text-xs">{l.intro}</p>
        {/* in the body, so that the panel's label is its title alone */}
        <div className="mb-2 flex flex-wrap items-baseline gap-3 text-[13px]">
          <span className="text-fg-muted" data-testid="sr-checked">
            {data === undefined
              ? ''
              : data.refreshing
                ? l.refreshing
                : data.computedAt === null
                  ? l.never
                  : sprintf(l.checked, new Date(data.computedAt).toLocaleString())}
          </span>
          <Button
            type="button"
            size="sm"
            id="sr_check_now"
            disabled={busy || data?.refreshing === true}
            onClick={() => void check()}
          >
            {l.checkNow}
          </Button>
        </div>
        {q.isError && <MessageBox type="error" text={errorMessage(q.error).text} />}
        {error !== null && <MessageBox type="error" text={error} />}
        {data?.notices.includes('performance-schema-off') && <MessageBox type="notice" text={l.psOff} />}
        {data?.notices.includes('performance-schema-denied') && (
          <MessageBox type="notice" text={l.psDenied} />
        )}
        {data?.notices.includes('checks-incomplete') && <MessageBox type="notice" text={l.incomplete} />}
        {data !== undefined && data.computedAt !== null && data.stale && !data.refreshing && (
          <p className="mb-1 text-fg-muted text-xs">{l.stale}</p>
        )}
        {data?.autoApply && onUse !== undefined && (
          <p className="mb-1 text-fg-muted text-xs">{l.autoApply}</p>
        )}
        {busy && <Loading />}
        {data !== undefined && data.computedAt !== null && shown.length === 0 && (
          <p className="text-[13px]" data-testid="sr-none">
            {l.none}
          </p>
        )}
        {strong.length > 0 && (
          <ul className="divide-y divide-border" data-testid="sr-list">
            {strong.map(row)}
          </ul>
        )}
        {weak.length > 0 && (
          <details className="mt-1" data-testid="sr-low">
            <summary className="cursor-pointer text-[13px]">{sprintf(l.lowGroup, weak.length)}</summary>
            <ul className="divide-y divide-border">{weak.map(row)}</ul>
          </details>
        )}
        {shown.length > 0 && (
          <div className="mt-2 flex flex-wrap items-baseline gap-3">
            <Button
              type="button"
              id="sr_use_selected"
              variant={onUse === undefined ? 'secondary' : 'primary'}
              disabled={busy || chosen.length === 0}
              onClick={() => void useSelected()}
            >
              {onUse === undefined ? l.saveInternal : l.use}
            </Button>
          </div>
        )}
        {note !== null && note !== '' && (
          <p className="mt-1 text-[13px]" data-testid="sr-note">
            {note}
          </p>
        )}
        {inUse > 0 && (
          <p className="mt-1 text-[13px]" data-testid="sr-in-use">
            {sprintf(l.inUse, inUse)}
          </p>
        )}
      </PanelBody>
    </Panel>
  )
}
