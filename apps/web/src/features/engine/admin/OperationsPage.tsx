import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import type { MaintenanceOperation, ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Table,
  showMessage,
  useConfirm,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { type EngineMaintenanceRun, adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { DropDialog, ObjectEditor, useObjectKinds } from '../objects/ObjectActions.tsx'
import {
  CellTable,
  PropertyForm,
  PropertyValue,
  Section,
  type Values,
  cleanValues,
  defaultValues,
} from '../objects/forms.tsx'
import { creatableBelow, humanize, parentOf } from '../objects/model.ts'
import { useDatabaseCaps } from './tabs.ts'

/**
 * Operations on the object of the page: its own properties (owner, name, comment) and its drop
 * where the engine has a form for its kind, what can be created below it, and the maintenance
 * operations the server offers for it, each with its switches and its statement.
 */
export default function OperationsPage({ target, actual }: { target: ObjectRef; actual: ObjectRef }) {
  const server = target.server
  const scope = useServerScope(server)
  const caps = useDatabaseCaps(target)
  const ports = scope.data?.neutral?.ports ?? []
  const leaf = refLeaf(target)
  const kinds = useObjectKinds(target)
  const navigate = useNavigate()
  const [dialog, setDialog] = useState<'edit' | 'drop' | ObjectKindSpec | null>(null)
  // the page of a record container has one address for tables, views and the rest: only a kind the engine has a form for is offered
  const spec = kinds.data?.find((k) => k.kind === leaf?.kind)
  const properties = useQuery({
    queryKey: adminKey(server, 'properties', target),
    queryFn: () => adminApi.objectProperties(target),
    enabled: spec !== undefined,
    retry: false,
  })
  const below = creatableBelow(kinds.data ?? [], leaf?.kind ?? null)
  const listed = (kinds.data ?? []).filter((k) => leaf !== null && k.parentKinds.includes(leaf.kind))
  const maintenance = caps.has('maintenance') && ports.includes('maintenance')
  return (
    <div className="space-y-5" data-testid="engine-operations">
      <PageHeader>
        <PmaIcon name="b_tblops" /> {t('Operations')}
      </PageHeader>
      {kinds.isError && <EngineErrorBox error={kinds.error} />}
      {spec !== undefined && (
        <Section
          title={`${spec.label}: ${leaf?.name ?? ''}`}
          testId="operations-object"
          actions={
            <>
              {spec.actions.includes('alter') && (
                <Button size="sm" onClick={() => setDialog('edit')} data-testid="operations-edit">
                  {t('Edit')}
                </Button>
              )}
              {spec.actions.includes('drop') && (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => setDialog('drop')}
                  data-testid="operations-drop"
                >
                  {t('Drop')}
                </Button>
              )}
            </>
          }
        >
          {properties.isPending ? (
            <Loading />
          ) : properties.isError ? (
            <EngineErrorBox error={properties.error} />
          ) : (
            <Table zebra data-testid="operations-properties">
              <tbody>
                {Object.entries(properties.data.values)
                  .filter(([, v]) => v !== null && !(typeof v === 'object' && 'list' in v))
                  .map(([name, value]) => (
                    <tr key={name} data-property={name}>
                      <th scope="row" className="font-normal">
                        {spec.properties.find((p) => p.name === name)?.label ?? humanize(name)}
                      </th>
                      <td>
                        <PropertyValue name={name} cell={value} max={400} />
                      </td>
                    </tr>
                  ))}
              </tbody>
            </Table>
          )}
        </Section>
      )}
      {listed.length > 0 && (
        <Section
          // i18n-new: heading of the kinds of object that live in the database or schema of the page
          title={t('Objects in it')}
          testId="operations-children"
        >
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            {listed.map((k) => (
              <span key={k.kind} className="flex items-center gap-2">
                <Link to={`${refHref(target)}/objects/${k.kind}` as never} data-manage={k.kind}>
                  {k.label}
                </Link>
                {below.includes(k) && (
                  <Button size="sm" onClick={() => setDialog(k)} data-create={k.kind}>
                    {
                      /* i18n-new: button that opens the form of a new object; %s is its kind */ t(
                        'Create: %s',
                      ).replace('%s', k.label)
                    }
                  </Button>
                )}
              </span>
            ))}
          </div>
        </Section>
      )}
      {caps.has('structure.duplicate') &&
        (leaf?.kind === 'database' || refLeaf(actual)?.kind === 'table') && (
          <CopySection source={leaf?.kind === 'database' ? target : actual} />
        )}
      {caps.has('structure.normalize') && refLeaf(actual)?.kind === 'table' && (
        <Section title={t('Improve table structure (Normalization):')}>
          <Link to={`${refHref(target)}/normalize` as never} data-testid="engine-normalize-link">
            {t('Normalize')}
          </Link>
        </Section>
      )}
      {caps.has('structure.empty') && refLeaf(actual)?.kind === 'table' && <EmptySection table={actual} />}
      {maintenance && <Maintenance target={actual} />}
      {dialog === 'edit' && spec !== undefined && (
        <ObjectEditor
          kind={spec}
          parent={parentOf(target)}
          object={target}
          onClose={() => setDialog(null)}
          onDone={(ref) => {
            // a new name is a new address
            if (refLeaf(ref)?.name !== leaf?.name)
              void navigate({ to: `${refHref(ref)}/operations` as never })
          }}
        />
      )}
      {dialog === 'drop' && spec !== undefined && (
        <DropDialog
          kind={spec}
          object={target}
          onClose={() => setDialog(null)}
          onDone={() => void navigate({ to: `${refHref(parentOf(target))}/` as never })}
        />
      )}
      {dialog !== null && typeof dialog === 'object' && (
        <ObjectEditor kind={dialog} parent={target} onClose={() => setDialog(null)} />
      )}
    </div>
  )
}

/** The maintenance operations of an object: choose one, set its switches, see its statement, run it. */
function Maintenance({ target }: { target: ObjectRef }) {
  const server = target.server
  const scope = useServerScope(server)
  const leaf = refLeaf(target)
  const operations = useQuery({
    queryKey: adminKey(server, 'maintenance-operations', target),
    queryFn: () => adminApi.maintenanceOperations(target),
    retry: false,
  })
  const overview = useQuery({
    queryKey: adminKey(server, 'maintenance-overview', target),
    queryFn: () => adminApi.maintenanceOverview(target),
    enabled: leaf?.kind === 'database' || leaf?.kind === 'schema',
    retry: false,
  })
  const [id, setId] = useState('')
  const [options, setOptions] = useState<Values>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [result, setResult] = useState<EngineMaintenanceRun | null>(null)
  const ops: MaintenanceOperation[] = operations.data ?? []
  const op = ops.find((o) => o.id === id) ?? ops[0]
  // the switches start at their defaults whenever another operation is chosen
  const opId = op?.id
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on the operation only
  useEffect(() => {
    setOptions(defaultValues(op?.options ?? []))
    setResult(null)
    setError(null)
  }, [opId])
  const sent = cleanValues(op?.options ?? [], options)
  const preview = useQuery({
    queryKey: adminKey(server, 'maintenance-preview', target, opId, sent),
    queryFn: async () => statementsText(await adminApi.maintenancePreview(target, opId ?? '', sent)),
    enabled: opId !== undefined,
    retry: false,
  })
  const run = async () => {
    if (op === undefined) return
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const r = await adminApi.maintenanceRun(target, op.id, sent)
      setResult(r)
      if (r.ok) showMessage(r.message ?? t('Your SQL query has been executed successfully.'), null, 'success')
      void overview.refetch()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  if (operations.isError) return <EngineErrorBox error={operations.error} />
  return (
    <Section
      // i18n-new: heading of the operations that keep tables healthy (vacuum, analyze, reindex)
      title={t('Maintenance')}
      testId="operations-maintenance"
    >
      {operations.isPending ? (
        <Loading />
      ) : ops.length === 0 ? (
        // i18n-new: the server has no maintenance operation for the object of the page
        <p className="text-[13px] text-fg-muted">{t('No maintenance operation applies to this object.')}</p>
      ) : (
        <div className="space-y-2">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-2 text-[13px]">
            {/* i18n-new: label of the list of maintenance operations */}
            {t('Operation')}
            <NativeSelect
              value={op?.id ?? ''}
              onChange={(e) => setId(e.target.value)}
              data-testid="maintenance-operation"
            >
              {ops.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
          </label>
          {op?.options !== undefined && op.options.length > 0 && (
            <div className="max-w-3xl columns-1 md:columns-2" data-testid="maintenance-options">
              <PropertyForm specs={op.options} values={options} onChange={setOptions} />
            </div>
          )}
          {preview.isSuccess && (
            <EngineCode
              text={preview.data}
              editor={editorLanguageOf(scope.data)}
              className="max-w-3xl rounded-(--radius) border border-border bg-bg-subtle p-2"
            />
          )}
          {preview.isError && <EngineErrorBox error={preview.error} />}
          <Button
            variant="primary"
            disabled={busy || !preview.isSuccess}
            onClick={() => void run()}
            data-testid="maintenance-run"
          >
            {t('Go')}
          </Button>
          {error !== null && <EngineErrorBox error={error} />}
          {result !== null && (
            <div className="space-y-2" data-testid="maintenance-result" data-ok={result.ok}>
              {result.message !== null && !result.ok && (
                <MessageBox type="error">{result.message}</MessageBox>
              )}
              {result.notices.length > 0 && (
                <pre className="max-h-72 max-w-full overflow-auto rounded-(--radius) border border-border bg-bg-subtle p-2 text-xs whitespace-pre-wrap">
                  {result.notices.map((n) => n.message).join('\n')}
                </pre>
              )}
              {result.table !== null && <CellTable columns={result.table.columns} rows={result.table.rows} />}
            </div>
          )}
        </div>
      )}
      {overview.isSuccess && overview.data.rows.length > 0 && (
        <div className="pt-2">
          {/* i18n-new: heading of the table of sizes, row estimates and the last maintenance of each table */}
          <h4 className="mb-1 text-[13px] font-medium">{t('Tables: sizes and last maintenance')}</h4>
          <CellTable
            columns={overview.data.columns}
            rows={overview.data.rows}
            testId="maintenance-overview"
            readable
          />
        </div>
      )}
    </Section>
  )
}

type CopyContent = 'structure' | 'data' | 'structure_and_data'

const CONTENT_LABELS: Record<CopyContent, () => string> = {
  structure: () => t('Structure only'),
  structure_and_data: () => t('Structure and data'),
  data: () => t('Data only'),
}

/**
 * Empties a table: the statement is shown, and runs once the person has agreed to it.
 * pma: resources/templates/table/operations/index.twig ("Delete data or table")
 */
function EmptySection({ table }: { table: ObjectRef }) {
  const server = table.server
  const scope = useServerScope(server)
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const preview = useQuery({
    queryKey: adminKey(server, 'empty-preview', table),
    queryFn: () => adminApi.empty(false, table),
    retry: false,
  })
  const run = async () => {
    if (!preview.isSuccess) return
    const ok = await confirm({
      question: t('Do you really want to execute "%s"?').replace('%s', statementsText(preview.data)),
      destructive: true,
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    try {
      await adminApi.empty(true, table)
      showMessage(t('Table %s has been emptied.').replace('%s', refLeaf(table)?.name ?? ''), null, 'success')
      // the records, their count and what the tree says of the table are no longer true
      void queryClient.invalidateQueries()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section title={t('Delete data or table')} testId="operations-empty">
      <div className="max-w-3xl space-y-2 text-[13px]">
        {preview.isSuccess && (
          <EngineCode
            text={statementsText(preview.data)}
            editor={editorLanguageOf(scope.data)}
            className="rounded-(--radius) border border-border bg-bg-subtle p-2"
          />
        )}
        {preview.isError && <EngineErrorBox error={preview.error} />}
        <Button
          variant="destructive"
          disabled={busy || !preview.isSuccess}
          onClick={() => void run()}
          data-testid="empty-run"
        >
          {t('Empty')}
        </Button>
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Section>
  )
}

/**
 * Copy of a table (to another name, schema or database) or of a database, with its switches and
 * the statements it runs. A copy the server makes through the dump says so.
 */
function CopySection({ source }: { source: ObjectRef }) {
  const server = source.server
  const scope = useServerScope(server)
  const navigate = useNavigate()
  const isDb = source.path.length === 1
  const [db, schema, table] = source.path
  const [database, setDatabase] = useState(db?.name ?? '')
  const [schemaName, setSchemaName] = useState(schema?.name ?? '')
  const [name, setName] = useState(`${(isDb ? db?.name : table?.name) ?? ''}_copy`)
  const [content, setContent] = useState<CopyContent>('structure_and_data')
  const [options, setOptions] = useState<Values>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const described = useQuery({
    queryKey: adminKey(server, 'copy-options', source),
    queryFn: () => adminApi.copyOptions(source),
    retry: false,
  })
  const specs = described.data?.options ?? []
  // biome-ignore lint/correctness/useExhaustiveDependencies: the switches start at their defaults once described
  useEffect(() => setOptions(defaultValues(specs)), [described.data])
  const target: ObjectRef = isDb
    ? { server, path: [{ kind: 'database', name }] }
    : {
        server,
        path: [
          { kind: 'database', name: database },
          { kind: 'schema', name: schemaName },
          { kind: table?.kind ?? 'table', name },
        ],
      }
  const sent = cleanValues(specs, options)
  const request = { source, target, content, ...(Object.keys(sent).length > 0 ? { options: sent } : {}) }
  const complete = name !== '' && (isDb || (database !== '' && schemaName !== ''))
  const preview = useQuery({
    queryKey: adminKey(server, 'copy-preview', source, target.path, content, sent),
    queryFn: () => adminApi.copy(false, request),
    enabled: described.isSuccess && complete,
    retry: false,
  })
  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      await adminApi.copy(true, request)
      showMessage(
        // i18n-new: a table or database was copied; %s is the new name
        t('The copy %s has been made.').replace('%s', name),
        null,
        'success',
      )
      void scope.refetch()
      void navigate({ to: `${refHref(target)}/` as never })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  if (described.isError) return null
  return (
    <Section
      title={isDb ? t('Copy database to') : t('Copy table to (database.table)')}
      testId="operations-copy"
    >
      {described.isPending ? (
        <Loading />
      ) : (
        <div className="max-w-3xl space-y-2 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            {!isDb && (
              <>
                <Input
                  className="w-40"
                  value={database}
                  onChange={(e) => setDatabase(e.target.value)}
                  aria-label={t('Database')}
                  data-testid="copy-database"
                />
                <Input
                  className="w-32"
                  value={schemaName}
                  onChange={(e) => setSchemaName(e.target.value)}
                  // i18n-new: the schema a table is copied to (PostgreSQL, SQL Server)
                  aria-label={t('Schema')}
                  data-testid="copy-schema"
                />
              </>
            )}
            <Input
              className="w-56"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-label={t('Name')}
              data-testid="copy-name"
            />
          </div>
          <div className="flex flex-wrap gap-3" role="radiogroup" data-testid="copy-content">
            {(described.data?.contents ?? []).map((c) => (
              <label key={c} className="flex items-center gap-1">
                <input
                  type="radio"
                  name="copy-content"
                  value={c}
                  checked={content === c}
                  onChange={() => setContent(c)}
                />
                {CONTENT_LABELS[c]()}
              </label>
            ))}
          </div>
          {specs.length > 0 && (
            <div data-testid="copy-options">
              <PropertyForm specs={specs} values={options} onChange={setOptions} />
            </div>
          )}
          {preview.isSuccess && (
            <>
              {preview.data.byDump && (
                <MessageBox type="notice">
                  {
                    // i18n-new: a copy that is made by exporting the source and importing it into the target
                    t('This copy is made by exporting the source and importing it into the copy.')
                  }
                </MessageBox>
              )}
              <EngineCode
                text={statementsText(preview.data)}
                editor={editorLanguageOf(scope.data)}
                className="rounded-(--radius) border border-border bg-bg-subtle p-2"
              />
            </>
          )}
          {preview.isError && <EngineErrorBox error={preview.error} />}
          <Button
            variant="primary"
            disabled={busy || !preview.isSuccess}
            onClick={() => void run()}
            data-testid="copy-run"
          >
            {t('Go')}
          </Button>
          {error !== null && <EngineErrorBox error={error} />}
        </div>
      )}
    </Section>
  )
}
