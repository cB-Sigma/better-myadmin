import type { EngineImportEvent } from '@bettermyadmin/contracts'
import { type ObjectRef, type PropertySpec, refLeaf } from '@bettermyadmin/engine-api'
import type { BulkFormat } from '@bettermyadmin/engine-api/server'
import {
  Button,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Radio,
  Table,
  Textarea,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { databaseRefOf } from '../accounts/model.ts'
import { sqlDraft } from '../admin/sql-draft.ts'
import { EngineErrorBox, errorParts, useContainer } from '../common.tsx'
import {
  Pills,
  PropertyForm,
  Section,
  type Values,
  cleanValues,
  defaultValues,
  isOn,
} from '../objects/forms.tsx'
import { byteSize, guessMapping, importFields, mappingProblem, parseDelimited } from './csv.ts'

/**
 * Import: into a database or a schema a script of statements, run as it is uploaded with its
 * progress and every statement that failed; into a table a delimited file, with a preview of its
 * first rows and the column each of its columns goes to.
 */
/** The formats the server reads row by row (apps/server/src/engines/row-import.ts). */
const ROW_FILES = ['ods', 'xml', 'mediawiki']

export default function ImportPage({ target }: { target: ObjectRef }) {
  const leaf = refLeaf(target)
  const isTable = leaf !== null && leaf.kind !== 'database' && leaf.kind !== 'schema'
  const db = useMemo(() => databaseRefOf(target), [target])
  const opts = useQuery({
    queryKey: adminKey(target.server, 'transfer-options', db),
    queryFn: () => adminApi.transferOptions(db),
    staleTime: 300_000,
  })
  if (opts.isPending) return <Loading />
  if (opts.isError) return <EngineErrorBox error={opts.error} />
  const o = opts.data
  // a format records only go out in (GeoJSON) is not one to import
  const importable = (o.bulk ?? []).filter((f) => f.exportOnly !== true)
  return (
    <div className="space-y-4" data-testid="engine-import">
      <PageHeader>
        <PmaIcon name="b_import" />{' '}
        {isTable
          ? t('Importing into the table "%s"').replace('%s', leaf?.name ?? '')
          : leaf?.kind === 'schema'
            ? // i18n-new: heading of the import page of a schema; %s is its name
              t('Importing into the schema "%s"').replace('%s', leaf.name)
            : t('Importing into the database "%s"').replace('%s', leaf?.name ?? '')}
      </PageHeader>
      {isTable ? (
        importable.length > 0 ? (
          <BulkImport target={target} formats={importable} maxSize={o.maxUploadSize} />
        ) : (
          <MessageBox type="notice">
            {
              /* i18n-new: the server's engine does not offer what the page needs */ t(
                'This page is not available for this kind of database server.',
              )
            }
          </MessageBox>
        )
      ) : o.import !== null ? (
        <ScriptImport target={target} db={db} specs={o.import} maxSize={o.maxUploadSize} />
      ) : (
        <MessageBox type="notice">
          {
            /* i18n-new: the server's engine does not offer what the page needs */ t(
              'This page is not available for this kind of database server.',
            )
          }
        </MessageBox>
      )}
    </div>
  )
}

/** Where the input comes from: a file of the computer, or text typed or pasted into the page. */
function SourcePicker({
  source,
  onSource,
  file,
  onFile,
  text,
  onText,
  maxSize,
  accept,
}: {
  source: 'file' | 'text'
  onSource: (s: 'file' | 'text') => void
  file: File | null
  onFile: (f: File | null) => void
  text: string
  onText: (s: string) => void
  maxSize: number
  accept: string
}) {
  return (
    <div className="space-y-2 text-[13px]">
      <Pills
        testId="import-source"
        value={source}
        onChange={onSource}
        items={[
          // i18n-new: source of an import: a file chosen from the computer
          { key: 'file' as const, label: t('Upload a file') },
          // i18n-new: source of an import: text typed or pasted into the page
          { key: 'text' as const, label: t('Paste text') },
        ]}
      />
      {source === 'file' ? (
        <div>
          <input
            type="file"
            accept={accept}
            onChange={(e) => onFile(e.target.files?.[0] ?? null)}
            data-testid="import-file"
            className="text-[13px]"
          />
          <div className="mt-1 text-xs text-fg-muted">
            {file !== null && `${file.name}: ${byteSize(file.size)}. `}
            {/* i18n-new: the largest file an import takes; %s is the size */}
            {t('At most %s.').replace('%s', byteSize(maxSize))}
          </div>
          {file !== null && file.size > maxSize && (
            <MessageBox type="error">
              {
                /* i18n-new: the chosen file is larger than the server accepts */ t(
                  'You probably tried to upload a file that is too large.',
                )
              }
            </MessageBox>
          )}
        </div>
      ) : (
        <Textarea
          rows={8}
          className="max-w-4xl font-mono text-xs"
          value={text}
          onChange={(e) => onText(e.target.value)}
          data-testid="import-text"
        />
      )}
    </div>
  )
}

type Issue = Extract<EngineImportEvent, { type: 'issue' }>
type Final = Extract<EngineImportEvent, { type: 'done' | 'failed' }>

function ScriptImport({
  target,
  db,
  specs,
  maxSize,
}: { target: ObjectRef; db: ObjectRef; specs: readonly PropertySpec[]; maxSize: number }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [source, setSource] = useState<'file' | 'text'>('file')
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [onError, setOnError] = useState<'stop' | 'continue'>('stop')
  const [options, setOptions] = useState<Values>(defaultValues(specs))
  const [busy, setBusy] = useState(false)
  const [total, setTotal] = useState(0)
  const [progress, setProgress] = useState<Extract<EngineImportEvent, { type: 'progress' }> | null>(null)
  const [issues, setIssues] = useState<Issue[]>([])
  const [notices, setNotices] = useState<string[]>([])
  const [final, setFinal] = useState<Final | null>(null)
  const [error, setError] = useState<unknown>(null)
  const abort = useRef<AbortController | null>(null)
  useEffect(() => () => abort.current?.abort(), [])
  const body: Blob | null = source === 'file' ? file : text.trim() === '' ? null : new Blob([text])
  const run = async () => {
    if (body === null) return
    setBusy(true)
    setError(null)
    setFinal(null)
    setIssues([])
    setNotices([])
    setProgress(null)
    setTotal(body.size)
    const controller = new AbortController()
    abort.current = controller
    const found: Issue[] = []
    const said: string[] = []
    try {
      await adminApi.importScript(
        db,
        body,
        { onError, options: cleanValues(specs, options) },
        (e) => {
          if (e.type === 'progress') setProgress(e)
          else if (e.type === 'issue') {
            found.push(e)
            if (found.length <= 500) setIssues([...found])
          } else if (e.type === 'notice') {
            said.push(e.message)
            if (said.length <= 200) setNotices([...said])
          } else setFinal(e)
        },
        controller.signal,
      )
    } catch (e) {
      if (controller.signal.aborted)
        // i18n-new: an import was stopped by its Cancel button
        setFinal({ type: 'failed', error: { kind: 'cancelled', message: t('The import was cancelled.') } })
      else setError(e)
    } finally {
      setBusy(false)
      abort.current = null
      void qc.invalidateQueries({ queryKey: qk.srv(target.server) })
    }
  }
  const pct = total > 0 && progress !== null ? Math.min(100, Math.round((progress.bytes / total) * 100)) : 0
  return (
    <>
      <Section
        // i18n-new: heading of the part of the import page where the script is given
        title={t('Script to run')}
        testId="import-script"
      >
        <SourcePicker
          source={source}
          onSource={setSource}
          file={file}
          onFile={setFile}
          text={text}
          onText={setText}
          maxSize={maxSize}
          accept=".sql,.txt,text/plain,application/sql"
        />
      </Section>
      <Section title={t('Options')} testId="import-options">
        <div className="space-y-1 text-[13px]">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-1">
            <Radio
              name="import-on-error"
              checked={onError === 'stop'}
              onChange={() => setOnError('stop')}
              data-testid="import-stop"
            />
            {/* i18n-new: choice of the import page: the first statement that fails ends the import */}
            {t('Stop at the first error')}
          </label>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-1">
            <Radio
              name="import-on-error"
              checked={onError === 'continue'}
              onChange={() => setOnError('continue')}
              data-testid="import-continue"
            />
            {/* i18n-new: choice of the import page: a statement that fails is reported and the next one runs */}
            {t('Continue after an error')}
          </label>
          <PropertyForm specs={specs} values={options} onChange={setOptions} />
        </div>
      </Section>
      <div className="flex items-center gap-3">
        <Button
          variant="primary"
          disabled={busy || body === null || body.size > maxSize}
          onClick={() => void run()}
          data-testid="import-go"
        >
          {t('Import')}
        </Button>
        {busy && (
          <Button onClick={() => abort.current?.abort()} data-testid="import-cancel">
            {t('Cancel')}
          </Button>
        )}
      </div>
      {(busy || progress !== null) && (
        <div className="max-w-xl space-y-1" data-testid="import-progress">
          <div className="h-2 overflow-hidden rounded-full bg-bg-subtle">
            <div
              className="h-full bg-accent transition-[width]"
              style={{ width: `${final?.type === 'done' ? 100 : pct}%` }}
            />
          </div>
          <div className="text-xs text-fg-muted">
            {byteSize(progress?.bytes ?? 0)} / {byteSize(total)} ·{' '}
            {/* i18n-new: progress of an import: %d statements were run so far */}
            {t('%d statements').replace('%d', String(progress?.statements ?? 0))} ·{' '}
            {/* i18n-new: progress of an import: %d rows were loaded so far */}
            {t('%d rows').replace('%d', String(progress?.records ?? 0))} ·{' '}
            {/* i18n-new: progress of an import: %d statements failed so far */}
            {t('%d errors').replace('%d', String(progress?.errors ?? 0))}
          </div>
        </div>
      )}
      {error !== null && <EngineErrorBox error={error} />}
      {final?.type === 'done' && (
        <MessageBox type={final.ok ? 'success' : 'error'}>
          <span data-testid="import-done" data-ok={final.ok}>
            {final.message ??
              // i18n-new: summary of a finished import: statements run, rows loaded, statements failed
              t('Import has finished: %1$d statements, %2$d rows, %3$d errors.')
                .replace('%1$d', String(final.statements))
                .replace('%2$d', String(final.records))
                .replace('%3$d', String(final.errors))}
          </span>
        </MessageBox>
      )}
      {final?.type === 'failed' && (
        <MessageBox type="error">
          <span data-testid="import-failed">{final.error.message}</span>
        </MessageBox>
      )}
      {issues.length > 0 && (
        <Section
          // i18n-new: heading of the statements of an imported script that failed
          title={t('Statements that failed')}
          testId="import-issues"
        >
          <Table zebra className="w-full">
            <thead>
              <tr>
                {/* i18n-new: column: the line of the script a failed statement starts at */}
                <th>{t('Line')}</th>
                <th>{t('Error')}</th>
                <th>{t('SQL query')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {issues.map((i, n) => {
                const p = errorParts(i.error)
                const statement = (i.error as { statement?: string | null }).statement ?? null
                const position = (i.error as { position?: number | null }).position ?? null
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: issues are a log
                  <tr key={n} data-issue-line={i.line ?? ''} className="align-top">
                    <td className="font-mono text-xs">{i.line ?? ''}</td>
                    <td className="max-w-[28rem] text-[13px]">
                      {p.message}
                      {p.code !== null && (
                        <span className="ms-1 font-mono text-xs opacity-80">[{p.code}]</span>
                      )}
                      {p.detail !== null && <div className="text-xs text-fg-muted">{p.detail}</div>}
                      {p.hint !== null && <div className="text-xs italic">{p.hint}</div>}
                      {position !== null && (
                        <div className="text-xs text-fg-muted">
                          {/* i18n-new: where in a failed statement the server found the error; %d is the character offset */}
                          {t('At character %d of the statement').replace('%d', String(position))}
                        </div>
                      )}
                    </td>
                    <td className="max-w-[32rem] font-mono text-xs break-words whitespace-pre-wrap">
                      {statement === null
                        ? ''
                        : statement.length > 300
                          ? `${statement.slice(0, 300)}…`
                          : statement}
                    </td>
                    <td className="whitespace-nowrap">
                      {statement !== null && (
                        <Button
                          size="sm"
                          variant="link"
                          data-action="open-in-sql"
                          onClick={() => {
                            sqlDraft.set(statement)
                            void navigate({ to: `${refHref(target)}/sql` as never })
                          }}
                        >
                          {/* i18n-new: opens a failed statement of an import in the page where statements are edited and run */}
                          {t('Edit in the query page')}
                        </Button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </Table>
        </Section>
      )}
      {notices.length > 0 && (
        <pre
          className="max-h-48 max-w-4xl overflow-auto rounded-(--radius) border border-border bg-bg-subtle p-2 text-xs"
          data-testid="import-notices"
        >
          {notices.join('\n')}
        </pre>
      )}
    </>
  )
}

function BulkImport({
  target,
  formats,
  maxSize,
}: {
  target: ObjectRef
  formats: readonly BulkFormat[]
  maxSize: number
}) {
  const scope = useServerScope(target.server)
  const qc = useQueryClient()
  const container = useContainer(target, scope.data?.neutral?.containers)
  const [source, setSource] = useState<'file' | 'text'>('file')
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [head, setHead] = useState('')
  const [formatId, setFormatId] = useState(formats[0]?.id ?? '')
  const [values, setValues] = useState<Record<string, Values>>({})
  const [mapping, setMapping] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [done, setDone] = useState<{ records: number; skipped: number | null } | null>(null)
  // rows of the file that are already in the table are passed over instead of failing the import
  const [skipExisting, setSkipExisting] = useState(false)
  const abort = useRef<AbortController | null>(null)
  useEffect(() => () => abort.current?.abort(), [])
  const format = formats.find((f) => f.id === formatId) ?? formats[0]
  // a file the server reads row by row (a spreadsheet, XML, a wiki table): its columns go by name or place
  const rowFile = format !== undefined && ROW_FILES.includes(format.id)
  const options = format === undefined ? {} : (values[format.id] ?? defaultValues(format.options))
  const fields = useMemo(
    () => (container.data?.fields ?? []).filter((f) => !f.generated).map((f) => f.path.join('.')),
    [container.data],
  )

  // the beginning of the input, for the preview
  useEffect(() => {
    let live = true
    if (source === 'text') setHead(text.slice(0, 65536))
    else if (file === null) setHead('')
    else
      void file
        .slice(0, 65536)
        .text()
        .then((s) => {
          if (live) setHead(s)
        })
    return () => {
      live = false
    }
  }, [source, file, text])

  const str = (name: string, fallback: string) => {
    const v = options[name]
    return typeof v === 'string' ? v : fallback
  }
  const hasHeader = isOn(options.header)
  const hasQuote = format?.options.some((o) => o.name === 'quote') === true
  const delimiter = str('delimiter', ',')
  const quote = hasQuote ? str('quote', '"') : ''
  const escapeChar = hasQuote ? str('escape', '"') : ''
  const rows = useMemo(
    () => parseDelimited(head, { delimiter, quote, escape: escapeChar }, hasHeader ? 7 : 6),
    [head, delimiter, quote, escapeChar, hasHeader],
  )
  const header = hasHeader ? (rows[0] ?? null) : null
  const sample = hasHeader ? rows.slice(1) : rows
  const width = rowFile ? 0 : Math.max(0, ...rows.map((r) => r.length))
  const guess = useMemo(() => guessMapping(header, width, fields), [header, width, fields])
  const map = mapping !== null && mapping.length === width ? mapping : guess
  const problem = width === 0 ? null : mappingProblem(map)
  const nullString = str('nullString', '')
  const body: Blob | null = source === 'file' ? file : text === '' ? null : new Blob([text])

  const run = async () => {
    if (body === null || format === undefined || container.data === undefined) return
    setBusy(true)
    setError(null)
    setDone(null)
    const controller = new AbortController()
    abort.current = controller
    try {
      // the fields are named only when they differ from the table's own order
      const named = rowFile ? undefined : importFields(map, fields)
      const r = await adminApi.importBulk(
        container.data.ref,
        body,
        {
          format: format.id,
          ...(named === undefined ? {} : { fields: named }),
          ...(skipExisting && !rowFile ? { onConflict: 'skip' as const } : {}),
          options: cleanValues(format.options, options),
        },
        controller.signal,
      )
      setDone({ records: r?.records ?? 0, skipped: skipExisting ? (r?.skipped ?? 0) : null })
      void qc.invalidateQueries({ queryKey: qk.srv(target.server) })
    } catch (e) {
      if (!controller.signal.aborted) setError(e)
    } finally {
      setBusy(false)
      abort.current = null
    }
  }
  if (container.isPending) return <Loading />
  if (container.isError) return <EngineErrorBox error={container.error} />
  return (
    <>
      <Section
        // i18n-new: heading of the part of the import page where the file is given
        title={t('File to import')}
        testId="import-bulk-source"
      >
        <SourcePicker
          source={source}
          onSource={setSource}
          file={file}
          onFile={(f) => {
            setFile(f)
            setMapping(null)
          }}
          text={text}
          onText={(s) => {
            setText(s)
            setMapping(null)
          }}
          maxSize={maxSize}
          accept={
            rowFile ? `.${format?.extension ?? format?.id ?? ''}` : '.csv,.tsv,.txt,text/csv,text/plain'
          }
        />
      </Section>
      <Section title={t('Format')} testId="import-format">
        <NativeSelect
          value={format?.id ?? ''}
          onChange={(e) => {
            setFormatId(e.target.value)
            setMapping(null)
          }}
          data-testid="import-format-select"
        >
          {formats.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </NativeSelect>
        {format !== undefined && (
          <PropertyForm
            // what only an export reads is left out
            specs={format.options.filter((o) => o.name !== 'forceQuote')}
            values={options}
            onChange={(v) => setValues({ ...values, [format.id]: v })}
          />
        )}
      </Section>
      {width > 0 && (
        <Section
          // i18n-new: heading of the first rows of a file about to be imported, with the table column each file column goes to
          title={t('Preview and columns')}
          testId="import-preview"
        >
          <div className="max-w-full overflow-x-auto">
            <Table zebra data-testid="import-preview-table">
              <thead>
                <tr>
                  {map.map((m, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    <th key={i} className="font-normal">
                      <div className="text-xs text-fg-muted">{header?.[i] ?? `#${i + 1}`}</div>
                      <NativeSelect
                        value={m}
                        data-map={i}
                        onChange={(e) => setMapping(map.map((x, j) => (j === i ? e.target.value : x)))}
                        // i18n-new: label of the list choosing the table column a file column is imported into
                        aria-label={t('Import into column')}
                      >
                        {/* i18n-new: choice of the list above a file column of an import: the column is not imported */}
                        <option value="">{t('(skip this column)')}</option>
                        {fields.map((f) => (
                          <option key={f} value={f}>
                            {f}
                          </option>
                        ))}
                      </NativeSelect>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sample.slice(0, 6).map((r, n) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
                  <tr key={n}>
                    {map.map((_, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                      <td key={i} className="max-w-64 truncate font-mono text-xs">
                        {r[i] === undefined ? (
                          ''
                        ) : r[i] === nullString ? (
                          <i className="text-fg-muted">NULL</i>
                        ) : (
                          r[i]
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          {problem === 'unmapped' && (
            <p className="text-[13px] text-error" data-testid="import-mapping-problem">
              {/* i18n-new: no file column of an import has a table column chosen */}
              {t('Choose a column of the table for at least one column of the file.')}
            </p>
          )}
          {problem === 'duplicate' && (
            <p className="text-[13px] text-error" data-testid="import-mapping-problem">
              {/* i18n-new: two file columns of an import were given the same table column */}
              {t('A column of the table can take only one column of the file.')}
            </p>
          )}
        </Section>
      )}
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
      <label className={`flex items-center gap-1.5 text-[13px] ${rowFile ? 'hidden' : ''}`}>
        <NativeCheckbox
          checked={skipExisting}
          onChange={(e) => setSkipExisting(e.target.checked)}
          data-testid="import-skip-existing"
        />
        {/* i18n-new: switch of a data import: a row whose key is already in the table is passed over instead of stopping the import */}
        {t('Skip rows that are already in the table')}
      </label>
      <div className="flex items-center gap-3">
        <Button
          variant="primary"
          disabled={
            busy || body === null || body.size > maxSize || problem !== null || (width === 0 && !rowFile)
          }
          onClick={() => void run()}
          data-testid="import-go"
        >
          {t('Import')}
        </Button>
        {busy && (
          <>
            <Button onClick={() => abort.current?.abort()} data-testid="import-cancel">
              {t('Cancel')}
            </Button>
            <span className="text-[13px] text-fg-muted">{t('Loading…')}</span>
          </>
        )}
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {done !== null && (
        <MessageBox type="success">
          <span
            data-testid="import-done"
            data-records={done.records}
            data-skipped={done.skipped ?? undefined}
          >
            {/* i18n-new: a file was imported into a table; %d is how many rows it added */}
            {t('%d rows were imported.').replace('%d', String(done.records))}{' '}
            {done.skipped !== null && (
              <span data-testid="import-skipped">
                {/* i18n-new: after an import that passes over rows already in the table; %d is how many were passed over */}
                {t('%d rows were already there and were skipped.').replace('%d', String(done.skipped))}{' '}
              </span>
            )}
            <Link to={`${refHref(target)}/browse` as never}>{t('Browse')}</Link>
          </span>
        </MessageBox>
      )}
    </>
  )
}
