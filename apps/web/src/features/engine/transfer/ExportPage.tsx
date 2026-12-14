import type { EngineCompression } from '@bettermyadmin/contracts'
import { type ObjectRef, refKey, refLeaf } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Radio,
  Textarea,
} from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { editorLanguageOf, queryLanguagesOf } from '../../../lib/engine/language.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { databaseRefOf } from '../accounts/model.ts'
import { EngineCode, EngineErrorBox, useContainer } from '../common.tsx'
import { Pills, PropertyForm, Section, type Values, cleanValues, defaultValues } from '../objects/forms.tsx'
import { byteSize } from './csv.ts'

type Mode = 'dump' | 'bulk' | 'file'

/**
 * Export of a database, a schema or a table: the engine's own dump as a script (which objects,
 * structure, data or both, and how rows are written), or the records of a table or a query in a
 * delimited format, or (where the engine has one) the database as its own file, copied at one
 * moment. The file is downloaded, or shown on the page; a running export can be stopped.
 */
export default function ExportPage({ target }: { target: ObjectRef }) {
  const server = target.server
  const scope = useServerScope(server)
  const db = useMemo(() => databaseRefOf(target), [target])
  const leaf = refLeaf(target)
  const isTable = leaf !== null && leaf.kind !== 'database' && leaf.kind !== 'schema'
  const opts = useQuery({
    queryKey: adminKey(server, 'transfer-options', db),
    queryFn: () => adminApi.transferOptions(db),
    staleTime: 300_000,
  })
  const container = useContainer(target, isTable ? scope.data?.neutral?.containers : undefined)
  const [mode, setMode] = useState<Mode | null>(null)
  const [dump, setDump] = useState<Values | null>(null)
  const [format, setFormat] = useState('')
  const [formatValues, setFormatValues] = useState<Record<string, Values>>({})
  const [fields, setFields] = useState<string[] | null>(null)
  const [query, setQuery] = useState('')
  const [whole, setWhole] = useState(true)
  const [picked, setPicked] = useState<Map<string, ObjectRef>>(new Map())
  const [compression, setCompression] = useState<EngineCompression>('none')
  const [filename, setFilename] = useState<string | null>(null)
  const [output, setOutput] = useState<'file' | 'text'>('file')
  const [busy, setBusy] = useState(false)
  const [received, setReceived] = useState(0)
  const [error, setError] = useState<unknown>(null)
  const [done, setDone] = useState<{ filename: string; text: { text: string; cut: boolean } | null } | null>(
    null,
  )
  const abort = useRef<AbortController | null>(null)
  useEffect(() => () => abort.current?.abort(), [])

  if (opts.isPending) return <Loading />
  if (opts.isError) return <EngineErrorBox error={opts.error} />
  const o = opts.data
  const modes: Mode[] = [
    ...(o.dump !== null ? (['dump'] as const) : []),
    ...(o.bulk !== null && o.bulk.length > 0 ? (['bulk'] as const) : []),
    ...(o.file != null && leaf?.kind === 'database' ? (['file'] as const) : []),
  ]
  const current: Mode | undefined = mode ?? modes[0]
  if (current === undefined)
    return (
      <MessageBox type="notice">
        {
          /* i18n-new: the server's engine does not offer what the page needs */ t(
            'This page is not available for this kind of database server.',
          )
        }
      </MessageBox>
    )
  const dumpSpecs = o.dump ?? []
  const dumpValues = dump ?? defaultValues(dumpSpecs)
  const bulkFormat = (o.bulk ?? []).find((f) => f.id === format) ?? (o.bulk ?? [])[0]
  const bulkValues =
    bulkFormat === undefined ? {} : (formatValues[bulkFormat.id] ?? defaultValues(bulkFormat.options))
  const template = filename ?? (isTable ? o.filenameTemplates.table : o.filenameTemplates.database)
  const language = queryLanguagesOf(scope.data)[0]
  const allFields = (container.data?.fields ?? []).map((f) => f.path.join('.'))
  const tableRef = container.data?.ref
  // a database file is only ever a download
  const asFile = output === 'file' || current === 'file'

  const objects = (): ObjectRef[] => {
    if (isTable) return tableRef !== undefined ? [tableRef] : []
    if (whole) return leaf?.kind === 'schema' ? [target] : []
    return [...picked.values()]
  }
  const ready =
    !busy &&
    (current === 'file'
      ? true
      : current === 'dump'
        ? isTable
          ? tableRef !== undefined
          : whole || picked.size > 0
        : isTable
          ? tableRef !== undefined && (fields === null || fields.length > 0)
          : query.trim() !== '')

  const go = async () => {
    setBusy(true)
    setError(null)
    setDone(null)
    setReceived(0)
    const controller = new AbortController()
    abort.current = controller
    try {
      const common = { compression, ...(template.trim() !== '' ? { filename: template.trim() } : {}) }
      const ticket =
        current === 'file'
          ? await adminApi.exportFile(db, common)
          : current === 'dump'
            ? await adminApi.exportDump(db, {
                objects: objects(),
                options: cleanValues(dumpSpecs, dumpValues),
                ...common,
              })
            : await adminApi.exportBulk(db, {
                source:
                  isTable && tableRef !== undefined
                    ? { container: tableRef, ...(fields !== null ? { fields } : {}) }
                    : { query: { language: language?.id ?? '', text: query } },
                format: bulkFormat?.id ?? '',
                options: cleanValues(bulkFormat?.options ?? [], bulkValues),
                ...common,
              })
      if (output === 'text' && compression === 'none' && current !== 'file') {
        const text = await adminApi.downloadText(server, ticket.id, {
          signal: controller.signal,
          onProgress: setReceived,
        })
        setDone({ filename: ticket.filename, text })
      } else {
        const a = document.createElement('a')
        a.href = adminApi.downloadUrl(server, ticket.id)
        a.download = ticket.filename
        a.dataset.testid = 'export-download-link'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setDone({ filename: ticket.filename, text: null })
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e)
    } finally {
      setBusy(false)
      abort.current = null
    }
  }

  return (
    <div className="space-y-4" data-testid="engine-export">
      <PageHeader>
        <PmaIcon name="b_export" />{' '}
        {isTable
          ? t('Exporting rows from "%s" table').replace('%s', leaf?.name ?? '')
          : leaf?.kind === 'schema'
            ? // i18n-new: heading of the export page of a schema; %s is its name
              t('Exporting tables from "%s" schema').replace('%s', leaf.name)
            : t('Exporting tables from "%s" database').replace('%s', leaf?.name ?? '')}
      </PageHeader>
      {modes.length > 1 && (
        <Pills
          testId="export-modes"
          value={current}
          onChange={(m) => {
            setMode(m)
            setDone(null)
          }}
          items={modes.map((m) => ({
            key: m,
            label:
              m === 'dump'
                ? // i18n-new: kind of export: a script of statements that recreates the objects and their rows
                  t('SQL script')
                : m === 'file'
                  ? // i18n-new: kind of export: the database as the server's own file (a SQLite file), copied at one moment
                    t('Database file')
                  : isTable
                    ? // i18n-new: kind of export: the rows of the table as a delimited file (CSV)
                      t('Rows as a file')
                    : // i18n-new: kind of export: the rows a query returns as a delimited file (CSV)
                      t('Result of a query as a file'),
          }))}
        />
      )}

      {current === 'dump' && !isTable && (
        <Section
          // i18n-new: heading of the part of the export page where the objects to export are chosen
          title={t('Objects')}
          testId="export-objects"
        >
          <div className="space-y-1 text-[13px]">
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              <Radio
                name="export-what"
                checked={whole}
                onChange={() => setWhole(true)}
                data-testid="export-whole"
              />
              {leaf?.kind === 'schema'
                ? // i18n-new: choice of the export page: everything of the schema
                  t('The whole schema')
                : // i18n-new: choice of the export page: everything of the database
                  t('The whole database')}
            </label>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              <Radio
                name="export-what"
                checked={!whole}
                onChange={() => setWhole(false)}
                data-testid="export-custom"
              />
              {/* i18n-new: choice of the export page: only the objects ticked below */}
              {t('Only what is selected')}
            </label>
            {!whole && (
              <div
                className="max-h-80 max-w-xl overflow-y-auto rounded-(--radius) border border-border p-2"
                data-testid="export-tree"
              >
                <PickTree
                  parent={target}
                  kinds={scope.data?.neutral?.containers ?? []}
                  picked={picked}
                  onChange={setPicked}
                  covered={false}
                />
              </div>
            )}
          </div>
        </Section>
      )}

      {current === 'file' && (
        <MessageBox type="notice">
          <span data-testid="export-file-note">
            {
              /* i18n-new: what the database file export of the export page gives; %s is the file name extension */ t(
                'A copy of the whole database file as it is at one moment, which opens as it is (.%s). It is made on the server and removed once it has been sent.',
              ).replace('%s', o.file?.extension ?? '')
            }
          </span>
        </MessageBox>
      )}

      {current === 'dump' && (
        <Section title={t('Options')} testId="export-dump-options">
          <PropertyForm specs={dumpSpecs} values={dumpValues} onChange={setDump} />
        </Section>
      )}

      {current === 'bulk' && (
        <>
          {isTable ? (
            <Section title={t('Columns')} testId="export-fields">
              {container.isPending ? (
                <Loading />
              ) : container.isError ? (
                <EngineErrorBox error={container.error} />
              ) : (
                <div className="flex max-w-3xl flex-wrap gap-x-4 gap-y-1 text-[13px]">
                  {allFields.map((f) => (
                    // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                    <label key={f} className="flex items-center gap-1 font-mono text-xs">
                      <NativeCheckbox
                        checked={fields === null || fields.includes(f)}
                        data-field={f}
                        onChange={(e) => {
                          const now = fields ?? allFields
                          const next = e.target.checked
                            ? allFields.filter((x) => now.includes(x) || x === f)
                            : now.filter((x) => x !== f)
                          setFields(next.length === allFields.length ? null : next)
                        }}
                      />
                      {f}
                    </label>
                  ))}
                </div>
              )}
            </Section>
          ) : (
            <Section title={t('SQL query')} testId="export-query">
              <Textarea
                rows={5}
                className="max-w-3xl font-mono text-xs"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="SELECT …"
                data-testid="export-query-text"
              />
            </Section>
          )}
          <Section title={t('Format')} testId="export-format">
            <NativeSelect
              value={bulkFormat?.id ?? ''}
              onChange={(e) => setFormat(e.target.value)}
              data-testid="export-format-select"
            >
              {(o.bulk ?? []).map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </NativeSelect>
            {bulkFormat !== undefined && (
              <PropertyForm
                specs={bulkFormat.options}
                values={bulkValues}
                onChange={(v) => setFormatValues({ ...formatValues, [bulkFormat.id]: v })}
              />
            )}
          </Section>
        </>
      )}

      <Section title={t('Output')} testId="export-output">
        <div className="space-y-2 text-[13px]">
          <div className="flex flex-wrap items-center gap-4">
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              <Radio
                name="export-output"
                checked={asFile}
                onChange={() => setOutput('file')}
                data-testid="export-as-file"
              />
              {t('Save output to a file')}
            </label>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className={current === 'file' ? 'hidden' : 'flex items-center gap-1'}>
              <Radio
                name="export-output"
                checked={!asFile}
                onChange={() => {
                  setOutput('text')
                  setCompression('none')
                }}
                data-testid="export-as-text"
              />
              {t('View output as text')}
            </label>
          </div>
          {asFile && (
            <div className="flex flex-wrap items-center gap-4">
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
              <label className="flex items-center gap-1 whitespace-nowrap">
                {t('File name template:')}
                <Input
                  className="w-64"
                  value={template}
                  onChange={(e) => setFilename(e.target.value)}
                  data-testid="export-filename"
                />
              </label>
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
              <label className="flex items-center gap-1">
                {t('Compression:')}
                <NativeSelect
                  value={compression}
                  onChange={(e) => setCompression(e.target.value as EngineCompression)}
                  data-testid="export-compression"
                >
                  {o.compressions.map((c) => (
                    <option key={c} value={c}>
                      {c === 'none' ? t('None') : c}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            </div>
          )}
          {asFile && (
            <p className="text-xs text-fg-muted">
              {/* i18n-new: hint under the file name template of the export page */}
              {t(
                '@SERVER@, @DATABASE@ and @TABLE@ are replaced by the names; %Y-%m-%d and the like by the date.',
              )}
            </p>
          )}
        </div>
      </Section>

      <div className="flex items-center gap-3">
        <Button variant="primary" disabled={!ready} onClick={() => void go()} data-testid="export-go">
          {t('Export')}
        </Button>
        {busy && (
          <>
            <Button onClick={() => abort.current?.abort()} data-testid="export-cancel">
              {t('Cancel')}
            </Button>
            <span className="text-[13px] text-fg-muted" data-testid="export-progress">
              {/* i18n-new: shown while an export is being produced; %s is how much has arrived */}
              {received > 0 ? t('Exporting… %s').replace('%s', byteSize(received)) : t('Loading…')}
            </span>
          </>
        )}
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {done !== null && done.text === null && (
        <MessageBox type="success">
          <span data-testid="export-done">
            {/* i18n-new: an export was handed to the browser as a download; %s is the file's name */}
            {t('The download of %s has started.').replace('%s', done.filename)}
          </span>
        </MessageBox>
      )}
      {done?.text !== null && done?.text !== undefined && (
        <div className="space-y-1" data-testid="export-text">
          {done.text.cut && (
            <MessageBox type="notice">
              {/* i18n-new: an export shown on the page was longer than the page shows */}
              {t('The output is long: only its beginning is shown. Save it to a file to get all of it.')}
            </MessageBox>
          )}
          {current === 'dump' && done.text.text.length < 200_000 ? (
            <EngineCode
              text={done.text.text}
              editor={editorLanguageOf(scope.data)}
              className="max-h-[36rem] overflow-auto rounded-(--radius) border border-border bg-bg-subtle p-2"
            />
          ) : (
            <pre className="max-h-[36rem] overflow-auto rounded-(--radius) border border-border bg-bg-subtle p-2 text-xs">
              {done.text.text}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The objects below a parent with a checkbox each: a namespace can be ticked as a whole, or opened
 * and its record containers ticked one by one.
 */
function PickTree({
  parent,
  kinds,
  picked,
  onChange,
  covered,
}: {
  parent: ObjectRef
  kinds: readonly string[]
  picked: Map<string, ObjectRef>
  onChange: (next: Map<string, ObjectRef>) => void
  /** The parent itself is ticked: everything below goes with it. */
  covered: boolean
}) {
  const q = useQuery({
    queryKey: adminKey(parent.server, 'pick', parent),
    queryFn: () => engineApi.treeChildren(parent, { limit: 1000 }),
    staleTime: 60_000,
  })
  const [open, setOpen] = useState<Set<string>>(new Set())
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const nodes = q.data.nodes.filter(
    (n) => n.kind === 'schema' || n.kind === 'database' || kinds.includes(n.kind),
  )
  if (nodes.length === 0)
    return (
      <p className="ps-5 text-xs text-fg-muted">
        {/* i18n-new: an empty list of objects */ t('Nothing to show.')}
      </p>
    )
  return (
    <ul className="space-y-0.5">
      {nodes.map((n) => {
        const key = refKey(n.ref)
        const namespace = n.kind === 'schema'
        const on = covered || picked.has(key)
        return (
          <li key={key} data-pick={n.label} data-kind={n.kind}>
            <span className="flex items-center gap-1">
              {namespace ? (
                <button
                  type="button"
                  className="w-4 text-fg-muted"
                  aria-expanded={open.has(key)}
                  onClick={() => {
                    const next = new Set(open)
                    if (next.has(key)) next.delete(key)
                    else next.add(key)
                    setOpen(next)
                  }}
                >
                  {open.has(key) ? '▾' : '▸'}
                </button>
              ) : (
                <span className="w-4" />
              )}
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
              <label className="flex items-center gap-1">
                <NativeCheckbox
                  checked={on}
                  disabled={covered}
                  onChange={(e) => {
                    const next = new Map(picked)
                    if (e.target.checked) {
                      next.set(key, n.ref)
                      // a namespace ticked as a whole replaces what was ticked inside it
                      if (namespace)
                        for (const k of [...next.keys()]) if (k.startsWith(`${key}/`)) next.delete(k)
                    } else next.delete(key)
                    onChange(next)
                  }}
                />
                {n.label}
                {!namespace && <span className="text-xs text-fg-muted">{n.kind}</span>}
              </label>
            </span>
            {namespace && open.has(key) && (
              <div className="ps-5">
                <PickTree parent={n.ref} kinds={kinds} picked={picked} onChange={onChange} covered={on} />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
