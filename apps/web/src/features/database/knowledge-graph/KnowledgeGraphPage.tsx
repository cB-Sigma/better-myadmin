import type {
  KnowledgeGraphPageResponse,
  KnowledgeGraphPreviewResponse,
  RelationRef,
} from '@bettermyadmin/contracts'
import { sprintf } from '@bettermyadmin/i18n'
import {
  Button,
  FormRow,
  Input,
  Label,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  Panel,
  PanelBody,
  Radio,
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Waypoints } from 'lucide-react'
import { useState } from 'react'
import { api, errorMessage } from '../../../lib/api'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys'
import { SuggestedRelations } from './SuggestedRelations.tsx'
import {
  CYPHER_DIALECTS,
  FORMATS,
  type FormState,
  INITIAL,
  OSSIE_SYNTAXES,
  OSSIE_VERSIONS,
  SERIALIZATIONS,
  chosenTables,
  toRequest,
  visibleOptions,
} from './options.ts'

/**
 * Database → Knowledge graph: the database as an ontology or a knowledge graph (BetterMyAdmin-only,
 * parity exception X66; docs/features/05-database-level.md). The page chooses the tables, the
 * format and its options, previews the start of the file and downloads it; the server writes the
 * file (packages/graph-export) and changes nothing in the database.
 */
export function KnowledgeGraphPage({ server, db }: { server: number; db: string }) {
  const ref = { server, db }
  const q = useQuery({ queryKey: qk.dbPage(ref, 'knowledge-graph'), queryFn: () => api.knowledgeGraph(ref) })
  return (
    <div className="container-fluid" id="knowledge_graph">
      <PageHeader icon={Waypoints}>{labels().title}</PageHeader>
      {q.isError ? (
        <MessageBox type="error" text={errorMessage(q.error).text} sql={errorMessage(q.error).sql} />
      ) : q.data === undefined ? (
        <Loading />
      ) : q.data.tables.length === 0 ? (
        <MessageBox type="notice" text={t('No tables found in database.')} />
      ) : (
        <ExportForm data={q.data} server={server} />
      )}
    </div>
  )
}

/** The BetterMyAdmin-only texts of the page (X66): new msgids, not in phpMyAdmin's catalogue. */
function labels() {
  return {
    // i18n-new: the BetterMyAdmin-only Knowledge graph tab (X66)
    title: t('Knowledge graph'),
    // i18n-new: Knowledge graph (X66) page introduction
    intro: t(
      'Export this database as an ontology or a knowledge graph: tables become classes or node labels, rows become nodes, and foreign keys become links between them.',
    ),
    // i18n-new: Knowledge graph (X66) summary line: number of tables and relations
    summary: t('%1$d tables and views, %2$d relations.'),
    // i18n-new: Knowledge graph (X66) section title
    format: t('Format'),
    // i18n-new: Knowledge graph (X66) format group
    rdf: t('RDF and ontologies'),
    // i18n-new: Knowledge graph (X66) format group
    graph: t('Property graphs'),
    // i18n-new: Knowledge graph (X66) format group
    semantic: t('Semantic models'),
    // i18n-new: Knowledge graph (X66) option of the Ossie semantic model
    ossieVersion: t('Specification version'),
    // i18n-new: Knowledge graph (X66) Ossie version choice: the published version
    ossieReleased: t('%s (released)'),
    // i18n-new: Knowledge graph (X66) Ossie version choice: the version still being written
    ossieDraft: t('%s (draft, may change)'),
    // i18n-new: Knowledge graph (X66) option of the Ossie semantic model
    ossieSyntax: t('File format'),
    // i18n-new: Knowledge graph (X66) note under the Ossie semantic model
    ossieNote: t(
      'Tables become datasets, columns fields, and foreign keys relationships. A database holds no metrics, so the file has none: add them yourself.',
    ),
    // i18n-new: Knowledge graph (X66) option
    content: t('Content'),
    // i18n-new: Knowledge graph (X66) content choice
    schemaOnly: t('Schema only (ontology)'),
    // i18n-new: Knowledge graph (X66) content choice
    schemaAndData: t('Schema and data (knowledge graph)'),
    // i18n-new: Knowledge graph (X66) note under a format that has no rows
    schemaOnlyNote: t('This format describes the schema only.'),
    // i18n-new: Knowledge graph (X66) option
    serialization: t('Serialization'),
    // i18n-new: Knowledge graph (X66) option
    baseIri: t('Base IRI'),
    // i18n-new: Knowledge graph (X66) option hint
    baseIriHint: t('Every name in the file starts with it. It must end with a slash.'),
    // i18n-new: Knowledge graph (X66) option
    tinyint: t('Treat TINYINT(1) as a boolean'),
    // i18n-new: Knowledge graph (X66) option
    binary: t('Binary values as'),
    // i18n-new: Knowledge graph (X66) binary encoding choice
    hex: t('Hexadecimal'),
    // i18n-new: Knowledge graph (X66) binary encoding choice
    base64: t('Base64'),
    // i18n-new: Knowledge graph (X66) option
    junction: t('Write junction tables as edges'),
    // i18n-new: Knowledge graph (X66) option
    dialect: t('Database'),
    // i18n-new: Knowledge graph (X66) section title
    tables: t('Tables'),
    // i18n-new: Knowledge graph (X66) table list marker
    view: t('view'),
    // i18n-new: Knowledge graph (X66) table list marker
    noKey: t('no primary key'),
    // i18n-new: Knowledge graph (X66) table list marker
    junctionTable: t('junction table'),
    // i18n-new: Knowledge graph (X66) table list: approximate number of rows
    rows: t('~%s rows'),
    // i18n-new: Knowledge graph (X66) error when no table is ticked
    noTables: t('Select at least one table.'),
    // i18n-new: Knowledge graph (X66) button
    preview: t('Preview'),
    // i18n-new: Knowledge graph (X66) preview title, with the file name
    previewOf: t('Preview of %s'),
    // i18n-new: Knowledge graph (X66) note under a shortened preview
    truncated: t('The preview shows the start of the file, from at most 20 rows per table.'),
    // i18n-new: Knowledge graph (X66) toast after the download started
    started: t('The export of %s has started.'),
  }
}

function ExportForm({ data, server }: { data: KnowledgeGraphPageResponse; server: number }) {
  const l = labels()
  const ref = { server, db: data.db }
  const [state, setState] = useState<FormState>(INITIAL)
  const [busy, setBusy] = useState<'preview' | 'export' | null>(null)
  const [error, setError] = useState<{ text: string; sql?: string | undefined } | null>(null)
  const [preview, setPreview] = useState<KnowledgeGraphPreviewResponse | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  // suggested relations used for this export that are not saved as internal relations
  const [inferred, setInferred] = useState<RelationRef[]>([])
  const show = visibleOptions(state)
  const chosen = chosenTables(state, data.tables)
  const set = (patch: Partial<FormState>) => {
    setState((s) => ({ ...s, ...patch }))
    setPreview(null)
    setWarnings([])
    setError(null)
  }
  const toggle = (name: string, on: boolean) =>
    set({ tables: on ? [...chosen, name] : chosen.filter((n) => n !== name) })

  async function run(kind: 'preview' | 'export') {
    if (chosen.length === 0) {
      setError({ text: l.noTables })
      return
    }
    setBusy(kind)
    setError(null)
    try {
      const body = toRequest(state, data.tables, inferred)
      if (kind === 'preview') {
        const r = await api.knowledgeGraphPreview(ref, body)
        setPreview(r)
        setWarnings(r.warnings)
      } else {
        const r = await api.knowledgeGraphExport(ref, body)
        setWarnings(r.warnings)
        showMessage(sprintf(l.started, r.fileName), null, 'success')
        window.location.assign(api.knowledgeGraphDownloadUrl(ref, r.id))
      }
    } catch (e) {
      const m = errorMessage(e)
      setError({ text: m.text, sql: m.sql })
    } finally {
      setBusy(null)
    }
  }

  const allTables = data.tables.filter((x) => !x.view).map((x) => x.name)
  return (
    <form
      id="knowledge_graph_form"
      onSubmit={(e) => {
        e.preventDefault()
        void run('export')
      }}
    >
      <p className="mb-2 max-w-[80ch] text-[13px]">{l.intro}</p>
      <p className="mb-3 text-[13px] text-fg-muted" data-testid="kg-summary">
        {sprintf(l.summary, data.tables.length, data.relations)}
      </p>

      <Panel title={l.format} className="mb-3">
        <PanelBody>
          <div className="grid gap-x-8 gap-y-3 min-[700px]:grid-cols-2 min-[1100px]:grid-cols-3">
            {(['rdf', 'graph', 'semantic'] as const).map((family) => (
              <fieldset key={family} className="min-w-0">
                <legend className="mb-1 font-semibold text-[13px]">
                  {family === 'rdf' ? l.rdf : family === 'graph' ? l.graph : l.semantic}
                </legend>
                <div className="flex flex-col gap-1">
                  {FORMATS.filter((f) => f.family === family).map((f) => (
                    <Label key={f.format} className="flex items-center gap-2">
                      <Radio
                        name="format"
                        id={`kg_format_${f.format}`}
                        value={f.format}
                        checked={state.format === f.format}
                        onChange={() => set({ format: f.format })}
                      />
                      {f.name}
                    </Label>
                  ))}
                </div>
              </fieldset>
            ))}
          </div>

          <div className="mt-3 border-border border-t pt-2">
            {show.content ? (
              <FormRow label={l.content}>
                <div className="flex flex-col gap-1">
                  {(
                    [
                      ['schema', l.schemaOnly],
                      ['data', l.schemaAndData],
                    ] as const
                  ).map(([v, text]) => (
                    <Label key={v} className="flex items-center gap-2">
                      <Radio
                        name="content"
                        id={`kg_content_${v}`}
                        value={v}
                        checked={state.content === v}
                        onChange={() => set({ content: v })}
                      />
                      {text}
                    </Label>
                  ))}
                </div>
              </FormRow>
            ) : (
              <p className="py-1 text-[13px] text-fg-muted" data-testid="kg-schema-only">
                {l.schemaOnlyNote}
              </p>
            )}
            {show.ossie && (
              <>
                <p className="max-w-[80ch] py-1 text-[13px] text-fg-muted" data-testid="kg-ossie-note">
                  {l.ossieNote}
                </p>
                <FormRow label={l.ossieVersion} htmlFor="kg_ossie_version">
                  <NativeSelect
                    id="kg_ossie_version"
                    value={state.ossieVersion}
                    onChange={(e) => set({ ossieVersion: e.target.value as FormState['ossieVersion'] })}
                  >
                    {OSSIE_VERSIONS.map(([v, text]) => (
                      <option key={v} value={v}>
                        {sprintf(v === '0.1.1' ? l.ossieReleased : l.ossieDraft, text)}
                      </option>
                    ))}
                  </NativeSelect>
                </FormRow>
                <FormRow label={l.ossieSyntax} htmlFor="kg_ossie_syntax">
                  <NativeSelect
                    id="kg_ossie_syntax"
                    value={state.ossieSyntax}
                    onChange={(e) => set({ ossieSyntax: e.target.value as FormState['ossieSyntax'] })}
                  >
                    {OSSIE_SYNTAXES.map(([v, text]) => (
                      <option key={v} value={v}>
                        {text}
                      </option>
                    ))}
                  </NativeSelect>
                </FormRow>
              </>
            )}
            {show.serialization && (
              <FormRow label={l.serialization} htmlFor="kg_serialization">
                <NativeSelect
                  id="kg_serialization"
                  value={state.serialization}
                  onChange={(e) => set({ serialization: e.target.value as FormState['serialization'] })}
                >
                  {SERIALIZATIONS.map(([v, text]) => (
                    <option key={v} value={v}>
                      {text}
                    </option>
                  ))}
                </NativeSelect>
              </FormRow>
            )}
            {show.baseIri && (
              <FormRow label={l.baseIri} htmlFor="kg_base_iri" hint={l.baseIriHint}>
                <Input
                  id="kg_base_iri"
                  className="max-w-[420px]"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={data.defaultBaseIri}
                  value={state.baseIri}
                  onChange={(e) => set({ baseIri: e.target.value })}
                />
              </FormRow>
            )}
            {show.cypherDialect && (
              <FormRow label={l.dialect} htmlFor="kg_dialect">
                <NativeSelect
                  id="kg_dialect"
                  value={state.cypherDialect}
                  onChange={(e) => set({ cypherDialect: e.target.value as FormState['cypherDialect'] })}
                >
                  {CYPHER_DIALECTS.map(([v, text]) => (
                    <option key={v} value={v}>
                      {text}
                    </option>
                  ))}
                </NativeSelect>
              </FormRow>
            )}
            {show.binaryAs && (
              <FormRow label={l.binary} htmlFor="kg_binary">
                <NativeSelect
                  id="kg_binary"
                  value={state.binaryAs}
                  onChange={(e) => set({ binaryAs: e.target.value as FormState['binaryAs'] })}
                >
                  <option value="hex">{l.hex}</option>
                  <option value="base64">{l.base64}</option>
                </NativeSelect>
              </FormRow>
            )}
            <div className="flex flex-col gap-1 py-1">
              {show.tinyintAsBoolean && (
                <Label className="flex items-center gap-2">
                  <NativeCheckbox
                    id="kg_tinyint"
                    checked={state.tinyintAsBoolean}
                    onChange={(e) => set({ tinyintAsBoolean: e.target.checked })}
                  />
                  {l.tinyint}
                </Label>
              )}
              {show.junctionAsEdges && (
                <Label className="flex items-center gap-2">
                  <NativeCheckbox
                    id="kg_junction"
                    checked={state.junctionAsEdges}
                    onChange={(e) => set({ junctionAsEdges: e.target.checked })}
                  />
                  {l.junction}
                </Label>
              )}
            </div>
          </div>
        </PanelBody>
      </Panel>

      <Panel
        title={`${l.tables} (${chosen.length} / ${data.tables.length})`}
        className="mb-3"
        actions={
          <span className="flex gap-3 text-[13px]">
            <button
              type="button"
              className="text-accent hover:underline"
              onClick={() => set({ tables: allTables })}
            >
              {t('Select all')}
            </button>
            <button type="button" className="text-accent hover:underline" onClick={() => set({ tables: [] })}>
              {t('Unselect all')}
            </button>
          </span>
        }
      >
        <PanelBody>
          <ul
            className="grid max-h-[40vh] gap-x-6 gap-y-1 overflow-y-auto min-[700px]:grid-cols-2 min-[1200px]:grid-cols-3"
            data-testid="kg-tables"
          >
            {data.tables.map((tb) => (
              <li key={tb.name} className="min-w-0">
                <Label className="flex items-baseline gap-2">
                  <NativeCheckbox
                    className="shrink-0 translate-y-0.5"
                    name="tables"
                    value={tb.name}
                    checked={chosen.includes(tb.name)}
                    onChange={(e) => toggle(tb.name, e.target.checked)}
                  />
                  <span className="min-w-0 break-words">
                    {tb.name}{' '}
                    <span className="text-fg-muted text-xs">
                      {[
                        tb.view ? l.view : null,
                        tb.junction ? l.junctionTable : null,
                        !tb.keyed && !tb.view ? l.noKey : null,
                        tb.rows !== null ? sprintf(l.rows, tb.rows.toLocaleString()) : null,
                      ]
                        .filter((x) => x !== null)
                        .join(' · ')}
                    </span>
                  </span>
                </Label>
              </li>
            ))}
          </ul>
        </PanelBody>
      </Panel>

      <SuggestedRelations
        server={server}
        db={data.db}
        tables={chosen}
        inUse={inferred.length}
        onUse={(relations) => {
          setInferred(relations)
          setPreview(null)
        }}
      />

      {error !== null && (
        <MessageBox type="error" text={error.text} {...(error.sql !== undefined ? { sql: error.sql } : {})} />
      )}
      {warnings.length > 0 && (
        <div data-testid="kg-warnings">
          {warnings.map((w) => (
            <MessageBox key={w} type="notice" text={w} />
          ))}
        </div>
      )}

      <div className="mb-3 flex flex-wrap gap-2">
        <Button type="button" id="kg_preview" disabled={busy !== null} onClick={() => void run('preview')}>
          {l.preview}
        </Button>
        <Button type="submit" id="kg_export" variant="primary" disabled={busy !== null}>
          {t('Export')}
        </Button>
        {busy !== null && <Loading />}
      </div>

      {preview !== null && (
        <Panel title={sprintf(l.previewOf, preview.fileName)} className="mb-3">
          <PanelBody>
            <pre
              className="max-h-[60vh] overflow-auto whitespace-pre rounded-(--radius) border border-border bg-bg-subtle p-2 font-mono text-xs"
              data-testid="kg-preview"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
              tabIndex={0}
            >
              {preview.text}
            </pre>
            {preview.truncated && <p className="mt-1 text-fg-muted text-xs">{l.truncated}</p>}
          </PanelBody>
        </Panel>
      )}
    </form>
  )
}
