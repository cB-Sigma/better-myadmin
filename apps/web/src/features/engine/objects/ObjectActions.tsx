import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec, ObjectSummary } from '@bettermyadmin/engine-api/server'
import { Button, Input, Loading, Modal, PageHeader, PmaIcon, Table, showMessage } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminApi, adminKey, dbPrefix, statementsText } from '../../../lib/engine/admin.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { noteTreeChange } from '../../../lib/engine/treeChanges.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useLockPage } from '../../shell/page-chrome.tsx'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { PlanView } from '../designer/PlanView.tsx'
import { FormContextProvider, type FormFocus } from '../designer/context.tsx'
import { blankRow, parsePlan, recordsCell, rowsIncomplete, rowsOf } from '../designer/plan.ts'
import {
  ChangeDialog,
  Mark,
  Pills,
  PropertyForm,
  PropertyValue,
  type Values,
  cleanValues,
  defaultValues,
  fieldsFor,
  isOn,
  useChangeDialog,
} from './forms.tsx'
import { buildChange, creatableBelow, hasChanges, listColumns, parentOf, startValues } from './model.ts'

const rootOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: [] })

/**
 * The database a change of an object runs in: its own for what lives in a database; a database
 * itself is created, altered and dropped from outside it.
 */
export const viaOf = (kind: ObjectKindSpec, ref: ObjectRef): ObjectRef =>
  kind.parentKinds.length === 0 ? rootOf(ref) : ref

/** The object kinds the engine has forms for, as seen from a scope (a database, or the server). */
export function useObjectKinds(scope: ObjectRef) {
  return useQuery({
    queryKey: adminKey(scope.server, 'kinds', dbPrefix(scope)),
    queryFn: () => adminApi.objectKinds(scope),
    staleTime: 300_000,
  })
}

/**
 * Everything the server said about this server is asked for again (lists, scopes). The tree is told
 * which parent's children changed, where the caller knows: it reads that level again and stays
 * open as it is; without one it reads again every level it has open.
 */
export function useRefreshServer(server: number) {
  const qc = useQueryClient()
  return (changedBelow?: ObjectRef) => {
    if (changedBelow !== undefined) noteTreeChange(changedBelow)
    void qc.invalidateQueries({ queryKey: qk.srv(server) })
  }
}

const safeHref = (ref: ObjectRef): string | null => {
  try {
    return refHref(ref)
  } catch {
    return null
  }
}

interface ObjectFormInput {
  kind: ObjectKindSpec
  parent: ObjectRef
  object?: ObjectRef | null
  /** Values a create form starts with (the name of an extension to install). */
  preset?: Values
  /** A record of one of the form's lists to add when the form opens (a new column). */
  addTo?: string
  onClose: () => void
  onDone?: (ref: ObjectRef) => void
}

/**
 * The state of an object's form: creating one below `parent`, or changing `object`. The values, what
 * is missing, whether anything differs from what the server has, and `submit`, which asks for the
 * statements and holds them for the confirmation.
 */
function useObjectForm({ kind, parent, object = null, preset, addTo, onClose, onDone }: ObjectFormInput) {
  const server = parent.server
  const creating = object === null
  const refresh = useRefreshServer(server)
  const dialog = useChangeDialog()
  const existing = useQuery({
    queryKey: adminKey(server, 'properties', object),
    queryFn: () => adminApi.objectProperties(object as ObjectRef),
    enabled: !creating,
    gcTime: 0,
  })
  const [values, setValues] = useState<Values | null>(creating ? startValues(kind, null, preset) : null)
  const [options, setOptions] = useState<Values>(defaultValues(kind.createOptions ?? []))
  useEffect(() => {
    if (creating || existing.data === undefined || values !== null) return
    const start = startValues(kind, existing.data)
    const list = kind.properties.find((s) => s.name === addTo && s.item !== undefined)
    if (list?.item !== undefined)
      start[list.name] = recordsCell([...rowsOf(start[list.name]), blankRow(list.item)])
    setValues(start)
  }, [creating, existing.data, values, kind, addTo])
  const fields = fieldsFor(kind.properties, creating ? 'create' : 'alter').filter(
    (s) => creating || s.name !== 'name' || kind.actions.includes('rename'),
  )
  const title = creating
    ? // i18n-new: title of the form that creates an object; %s is its kind (Database, Schema, Extension)
      t('Create: %s').replace('%s', kind.label)
    : `${kind.label}: ${refLeaf(object)?.name ?? ''}`

  const submit = () => {
    if (values === null) return
    const change = buildChange(
      kind,
      parent,
      creating || existing.data === undefined ? null : { ref: object, properties: existing.data },
      values,
    )
    const via = viaOf(kind, creating ? parent : object)
    const body = {
      ...change,
      ...(creating && kind.createOptions !== undefined
        ? { options: cleanValues(kind.createOptions, options) }
        : {}),
    }
    void dialog.ask({
      title,
      preview: async () => {
        const got = await adminApi.objectChange(via, false, body)
        return { sql: statementsText(got), plan: parsePlan(got.statements) }
      },
      apply: async () => {
        await adminApi.objectChange(via, true, body)
        showMessage(
          creating
            ? // i18n-new: an object was created; %s is its kind and name
              t('%s was created.').replace('%s', `${kind.label} ${refLeaf(change.ref)?.name ?? ''}`)
            : // i18n-new: an object was changed; %s is its kind and name
              t('%s was changed.').replace('%s', `${kind.label} ${refLeaf(change.ref)?.name ?? ''}`),
          null,
          'success',
        )
        refresh(parentOf(change.ref))
        const name = typeof change.after.values.name === 'string' ? change.after.values.name : null
        onDone?.(
          name === null
            ? change.ref
            : { server, path: [...change.ref.path.slice(0, -1), { kind: kind.kind, name }] },
        )
        onClose()
      },
    })
  }
  const unchanged =
    !creating && existing.data !== undefined && values !== null
      ? !hasChanges(
          existing.data,
          buildChange(kind, parent, { ref: object, properties: existing.data }, values).after,
        )
      : false
  const missing =
    fields.some((s) => s.required === true && (values?.[s.name] ?? '') === '') ||
    fields.some((s) => s.item !== undefined && rowsIncomplete(s.item, rowsOf(values?.[s.name])))
  // the name a new object will have: the Name field, as typed
  const typed = typeof values?.name === 'string' ? values.name.trim() : ''
  const newName = !creating || typed === '' ? null : typed
  return {
    server,
    creating,
    kind,
    at: creating ? parent : object,
    existing,
    values,
    setValues,
    options,
    setOptions,
    fields,
    title,
    submit,
    dialog,
    unchanged,
    missing,
    newName,
    records: fields.some((s) => s.item !== undefined),
    wantsTypes:
      kind.kind === 'function' ||
      fields.some((s) => s.type === 'type' || s.item?.some((i) => i.type === 'type') === true),
    /** True once something was typed that the server does not have. */
    dirty:
      values !== null &&
      (creating ? JSON.stringify(values) !== JSON.stringify(startValues(kind, null, preset)) : !unchanged),
  }
}
type ObjectForm = ReturnType<typeof useObjectForm>

/** The fields of an object's form. A field set for good when the object was made is shown, locked. */
function ObjectFormFields({ form, lockName = false }: { form: ObjectForm; lockName?: boolean }) {
  const { values, existing, fields, kind, creating } = form
  const locked = new Set([
    ...(lockName ? ['name'] : []),
    ...(creating ? [] : fields.filter((s) => s.fixed === true).map((s) => s.name)),
  ])
  return (
    <div className="space-y-2" data-testid="object-editor" data-kind={kind.kind}>
      {existing.isError && <EngineErrorBox error={existing.error} />}
      {values === null && !existing.isError ? (
        <Loading />
      ) : (
        values !== null && (
          <>
            <PropertyForm
              specs={fields}
              values={values}
              onChange={form.setValues}
              {...(locked.size > 0 ? { locked } : {})}
            />
            {creating && kind.createOptions !== undefined && (
              <PropertyForm specs={kind.createOptions} values={form.options} onChange={form.setOptions} />
            )}
          </>
        )
      )}
      {form.dialog.previewError !== null && <EngineErrorBox error={form.dialog.previewError} />}
    </div>
  )
}

const SubmitButton = ({ form }: { form: ObjectForm }) => (
  <Button
    variant="primary"
    disabled={form.values === null || form.missing || form.unchanged}
    onClick={form.submit}
    data-testid="object-submit"
  >
    {/* i18n-new: shows the statements a form would run, before they run */}
    {t('Preview SQL')}
  </Button>
)

/**
 * The form of an object as a dialog: creating one below `parent`, or changing `object`. The
 * statements are shown before anything runs.
 */
export function ObjectEditor({
  lockName = false,
  focus = null,
  ...input
}: ObjectFormInput & { lockName?: boolean; focus?: FormFocus | null }) {
  const form = useObjectForm(input)
  return (
    <FormContextProvider
      at={form.at}
      mode={form.creating ? 'create' : 'alter'}
      kind={input.kind.kind}
      focus={focus}
      newName={form.newName}
      wantsTypes={form.wantsTypes}
    >
      <Modal
        open={form.dialog.change === null}
        onClose={input.onClose}
        title={form.title}
        closeLabel={t('Close')}
        size={form.records || input.kind.kind === 'function' ? 'xl' : 'lg'}
        footer={
          <>
            <Button onClick={input.onClose}>{t('Cancel')}</Button>
            <SubmitButton form={form} />
          </>
        }
      >
        <ObjectFormFields form={form} lockName={lockName} />
      </Modal>
      <ChangeDialog server={form.server} change={form.dialog.change} onClose={form.dialog.close} />
    </FormContextProvider>
  )
}

/**
 * The form of an object as a page of its own: what a table's designer is, where a dialog is too
 * small for the columns. Leaving with something typed asks first; `onClose` is where Cancel and a
 * finished change go.
 */
export function ObjectEditorPage({ focus = null, ...input }: ObjectFormInput & { focus?: FormFocus | null }) {
  // a finished change leaves the page without being asked about what was typed
  const [done, setDone] = useState(false)
  const form = useObjectForm({ ...input, onClose: () => setDone(true) })
  useLockPage(form.dirty && !done)
  // the guard is lifted by the render that follows `done`: leave after it
  const leave = useRef(input.onClose)
  leave.current = input.onClose
  useEffect(() => {
    if (!done) return
    const timer = setTimeout(() => leave.current(), 0)
    return () => clearTimeout(timer)
  }, [done])
  return (
    <FormContextProvider
      at={form.at}
      mode={form.creating ? 'create' : 'alter'}
      kind={input.kind.kind}
      focus={focus}
      newName={form.newName}
      wantsTypes={form.wantsTypes}
    >
      <div className="max-w-6xl space-y-3" data-testid="object-editor-page">
        <h3 className="text-base font-medium">{form.title}</h3>
        <ObjectFormFields form={form} />
        <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-border bg-bg py-2">
          <SubmitButton form={form} />
          <Button onClick={input.onClose} data-testid="object-cancel">
            {t('Cancel')}
          </Button>
          {form.unchanged && <span className="text-[13px] text-fg-muted">{t('No change')}</span>}
        </div>
      </div>
      <ChangeDialog server={form.server} change={form.dialog.change} onClose={form.dialog.close} />
    </FormContextProvider>
  )
}

/**
 * Dropping an object: the dialog names it, offers the switches of the drop, shows the statement as
 * the switches make it, and runs it on Go. An error of the server stays in the dialog.
 */
export function DropDialog({
  kind,
  object,
  onClose,
  onDone,
}: {
  kind: ObjectKindSpec
  object: ObjectRef
  onClose: () => void
  onDone?: () => void
}) {
  const server = object.server
  const scope = useServerScope(server)
  const refresh = useRefreshServer(server)
  const [options, setOptions] = useState<Values>(defaultValues(kind.dropOptions ?? []))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const name = refLeaf(object)?.name ?? ''
  const via = kind.parentKinds.length === 0 ? rootOf(object) : object
  const body = useMemo(
    () => ({
      ref: object,
      before: { kind: kind.kind, values: { name } },
      after: null,
      ...(kind.dropOptions !== undefined ? { options: cleanValues(kind.dropOptions, options) } : {}),
    }),
    [object, kind, name, options],
  )
  const preview = useQuery({
    queryKey: adminKey(server, 'drop-preview', object, options),
    queryFn: async () => {
      const got = await adminApi.objectChange(via, false, body)
      return { sql: statementsText(got), plan: parsePlan(got.statements) }
    },
    retry: false,
    gcTime: 0,
  })
  // what goes with the object, or stands in the way of dropping it: asked where the engine can say
  const deps = useQuery({
    queryKey: adminKey(server, 'dependencies', object),
    queryFn: () => adminApi.objectDependencies(object),
    enabled: kind.parentKinds.length > 0 && (kind.dropOptions ?? []).some((o) => o.name === 'cascade'),
    retry: false,
    gcTime: 0,
  })
  const dependents = deps.data?.dependents ?? []
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      await adminApi.objectChange(via, true, body)
      // i18n-new: an object was dropped; %s is its kind and name
      showMessage(t('%s was dropped.').replace('%s', `${kind.label} ${name}`), null, 'success')
      refresh(parentOf(object))
      onDone?.()
      onClose()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      // i18n-new: title of the confirmation of dropping an object; %s is its kind and name
      title={t('Drop %s').replace('%s', `${kind.label} ${name}`)}
      closeLabel={t('Close')}
      footer={
        <>
          <Button onClick={onClose} data-testid="drop-cancel">
            {t('Cancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={busy || !preview.isSuccess}
            onClick={() => void go()}
            data-testid="drop-go"
          >
            {t('Drop')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="drop-dialog">
        <p>
          {/* i18n-new: warning in the confirmation of dropping an object; the object's name follows in bold */}
          {t('This destroys the object and cannot be undone:')} <b data-testid="drop-name">{name}</b>
        </p>
        {kind.dropOptions !== undefined && (
          <PropertyForm specs={kind.dropOptions} values={options} onChange={setOptions} />
        )}
        {dependents.length > 0 && (
          <div
            className="rounded-(--radius) border border-warning/60 bg-bg-subtle p-2"
            data-testid="drop-dependents"
          >
            <div className="font-medium">
              {isOn(options.cascade)
                ? // i18n-new: heading of the list of objects a cascading drop destroys along with the object
                  t('These depend on it and are dropped with it:')
                : // i18n-new: heading of the list of objects that keep an object from being dropped
                  t('These depend on it; the drop is refused unless they are dropped too:')}
            </div>
            <ul className="mt-1 max-h-40 list-disc overflow-y-auto ps-5">
              {dependents.map((d) => {
                const leaf = refLeaf(d as ObjectRef)
                const text = `${leaf?.kind ?? ''} ${d.path
                  .slice(1)
                  .map((p) => p.name)
                  .join('.')}`
                return <li key={text}>{text}</li>
              })}
            </ul>
          </div>
        )}
        {preview.isSuccess &&
          (preview.data.plan.classed ? (
            <PlanView plan={preview.data.plan} editor={editorLanguageOf(scope.data)} />
          ) : (
            <EngineCode
              text={preview.data.sql}
              editor={editorLanguageOf(scope.data)}
              className="rounded-(--radius) border border-border bg-bg-subtle p-2"
            />
          ))}
        {preview.isError && <EngineErrorBox error={preview.error} />}
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}

/** What an object needs and what needs it, as the server's catalog says. */
function DependenciesDialog({ object, onClose }: { object: ObjectRef; onClose: () => void }) {
  const q = useQuery({
    queryKey: adminKey(object.server, 'dependencies', object),
    queryFn: () => adminApi.objectDependencies(object),
    gcTime: 0,
  })
  const list = (refs: { path: { kind: string; name: string }[] }[]) =>
    refs.length === 0 ? (
      <p className="text-fg-muted">{/* i18n-new: an empty list */ t('None.')}</p>
    ) : (
      <ul className="max-h-60 list-disc overflow-y-auto ps-5 font-mono text-xs">
        {refs.map((r) => (
          <li key={JSON.stringify(r.path)}>
            <span className="text-fg-muted">{r.path.at(-1)?.kind}</span>{' '}
            {r.path
              .slice(1)
              .map((s) => s.name)
              .join('.')}
          </li>
        ))}
      </ul>
    )
  return (
    <Modal
      open
      onClose={onClose}
      // i18n-new: title of the list of what an object depends on and what depends on it; %s is its name
      title={t('Dependencies of %s').replace('%s', refLeaf(object)?.name ?? '')}
      closeLabel={t('Close')}
      footer={<Button onClick={onClose}>{t('Close')}</Button>}
    >
      <div className="space-y-2 text-[13px]" data-testid="dependencies-dialog">
        {q.isPending ? (
          <Loading />
        ) : q.isError ? (
          <EngineErrorBox error={q.error} />
        ) : (
          <>
            {/* i18n-new: heading of the objects that belong to or need the object shown */}
            <h4 className="font-medium">{t('Objects that depend on it')}</h4>
            <div data-testid="dependents">{list(q.data.dependents)}</div>
            {/* i18n-new: heading of the objects the object shown needs */}
            <h4 className="font-medium">{t('Objects it depends on')}</h4>
            {list(q.data.dependsOn)}
          </>
        )}
      </div>
    </Modal>
  )
}

type Pending =
  | { type: 'create'; preset?: Values }
  | { type: 'edit'; object: ObjectRef }
  | { type: 'drop'; object: ObjectRef }
  | { type: 'deps'; object: ObjectRef }

/**
 * The objects of one kind below a parent, with the actions the kind has: create, change, drop,
 * each with its statements shown first. An object the server offers but does not have yet (an
 * extension that can be installed) is listed with its installation in place of the other actions.
 */
export function ObjectsPage({
  parent,
  kind,
  icon = 'b_props',
}: { parent: ObjectRef; kind: string; icon?: string }) {
  const server = parent.server
  const kinds = useObjectKinds(parent)
  const spec = kinds.data?.find((k) => k.kind === kind)
  const list = useQuery({
    queryKey: adminKey(server, 'objects', parent, kind),
    queryFn: () => adminApi.objectList(parent, kind),
  })
  const [pending, setPending] = useState<Pending | null>(null)
  const [text, setText] = useState('')
  const [show, setShow] = useState<'all' | 'installed' | 'available'>('all')
  const objects = list.data ?? []
  const offers = objects.some((o) => o.features.includes('available'))
  const shown = objects.filter(
    (o) =>
      (text === '' ||
        o.label.toLowerCase().includes(text.toLowerCase()) ||
        (typeof o.summary.comment === 'string' &&
          o.summary.comment.toLowerCase().includes(text.toLowerCase()))) &&
      (show === 'all' || o.features.includes(show)),
  )
  const columns = useMemo(() => listColumns(spec, objects), [spec, objects])
  if (kinds.isPending) return <Loading />
  if (kinds.isError) return <EngineErrorBox error={kinds.error} />
  if (spec === undefined)
    return (
      <EngineErrorBox
        error={
          new Error(
            /* i18n-new: the server's engine does not offer what the page needs */ t(
              'This page is not available for this kind of database server.',
            ),
          )
        }
      />
    )
  const can = (a: 'create' | 'alter' | 'drop') => spec.actions.includes(a)
  const actions = (o: ObjectSummary) =>
    o.features.includes('available') ? (
      can('create') && (
        <Button
          size="sm"
          variant="link"
          data-action="install"
          onClick={() => setPending({ type: 'create', preset: { name: o.label } })}
        >
          {/* i18n-new: creates an extension the server offers in this database */ t('Install')}
        </Button>
      )
    ) : (
      <>
        {can('alter') && (
          <Button
            size="sm"
            variant="link"
            data-action="edit"
            onClick={() => setPending({ type: 'edit', object: o.ref })}
          >
            {t('Edit')}
          </Button>
        )}{' '}
        <Button
          size="sm"
          variant="link"
          data-action="deps"
          onClick={() => setPending({ type: 'deps', object: o.ref })}
        >
          {/* i18n-new: opens the list of what an object depends on and what depends on it */}
          {t('Dependencies')}
        </Button>{' '}
        {can('drop') && (
          <Button
            size="sm"
            variant="link"
            className="text-error"
            data-action="drop"
            onClick={() => setPending({ type: 'drop', object: o.ref })}
          >
            {t('Drop')}
          </Button>
        )}
      </>
    )
  return (
    <div className="space-y-3" data-testid="engine-objects" data-kind={kind}>
      <PageHeader>
        <PmaIcon name={icon as never} /> {spec.label}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3">
        {offers && (
          <Pills
            testId="objects-show"
            value={show}
            onChange={setShow}
            items={[
              { key: 'all' as const, label: t('All') },
              // i18n-new: filter of the extensions list: the ones this database has
              { key: 'installed' as const, label: t('Installed') },
              // i18n-new: filter of the extensions list: the ones the server offers and this database does not have
              { key: 'available' as const, label: t('Available') },
            ]}
          />
        )}
        <Input
          className="max-w-56"
          placeholder={t('Containing the word:')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          data-testid="objects-filter"
        />
        {can('create') && !offers && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => setPending({ type: 'create' })}
            data-testid="objects-create"
          >
            {
              /* i18n-new: button that opens the form of a new object; %s is its kind */ t(
                'Create: %s',
              ).replace('%s', spec.label)
            }
          </Button>
        )}
      </div>
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <EngineErrorBox error={list.error} />
      ) : shown.length === 0 ? (
        <p className="text-[13px] text-fg-muted" data-testid="objects-empty">
          {/* i18n-new: an empty list of objects */ t('Nothing to show.')}
        </p>
      ) : (
        <div className="max-w-full overflow-x-auto">
          <Table zebra data-testid="objects-table">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                {columns.map((c) => (
                  <th key={c.key} className="whitespace-nowrap">
                    {c.label}
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((o) => {
                const href = o.features.includes('available')
                  ? null
                  : kind === 'database' || kind === 'schema'
                    ? safeHref(o.ref)
                    : null
                return (
                  <tr key={o.label} data-object={o.label}>
                    <th scope="row" className="align-top font-normal whitespace-nowrap">
                      {href !== null ? <Link to={`${href}/` as never}>{o.label}</Link> : o.label}{' '}
                      {o.features.includes('installed') && (
                        <Mark tone="good">
                          {/* i18n-new: mark of an extension this database has */ t('Installed')}
                        </Mark>
                      )}
                    </th>
                    {columns.map((c) => (
                      <td key={c.key} data-column={c.key} className="max-w-[26rem] align-top break-words">
                        {o.summary[c.key] === null || o.summary[c.key] === undefined ? (
                          ''
                        ) : (
                          <PropertyValue name={c.key} cell={o.summary[c.key]} />
                        )}
                      </td>
                    ))}
                    <td className="align-top whitespace-nowrap">{actions(o)}</td>
                  </tr>
                )
              })}
            </tbody>
          </Table>
        </div>
      )}
      {pending?.type === 'create' && (
        <ObjectEditor
          kind={spec}
          parent={parent}
          {...(pending.preset !== undefined ? { preset: pending.preset, lockName: true } : {})}
          onClose={() => setPending(null)}
        />
      )}
      {pending?.type === 'edit' && (
        <ObjectEditor
          kind={spec}
          parent={parentOf(pending.object)}
          object={pending.object}
          onClose={() => setPending(null)}
        />
      )}
      {pending?.type === 'drop' && (
        <DropDialog kind={spec} object={pending.object} onClose={() => setPending(null)} />
      )}
      {pending?.type === 'deps' && (
        <DependenciesDialog object={pending.object} onClose={() => setPending(null)} />
      )}
    </div>
  )
}

/**
 * What can be made below the object a list page shows (a database below the server, a schema below
 * a database): a button per kind, and a link to the kind's own list where it is managed.
 */
export function LevelActions({ parent }: { parent: ObjectRef }) {
  const kinds = useObjectKinds(parent)
  const [creating, setCreating] = useState<ObjectKindSpec | null>(null)
  const leaf = refLeaf(parent)
  const below = creatableBelow(kinds.data ?? [], leaf === null ? null : leaf.kind)
  if (below.length === 0) return null
  const base = safeHref(parent)
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2" data-testid="engine-level-actions">
      {below.map((k) => (
        <span key={k.kind} className="flex items-center gap-2">
          <Button size="sm" onClick={() => setCreating(k)} data-create={k.kind}>
            <PmaIcon name="b_newdb" />{' '}
            {
              /* i18n-new: button that opens the form of a new object; %s is its kind */ t(
                'Create: %s',
              ).replace('%s', k.label)
            }
          </Button>
          {base !== null && (
            <Link to={`${base}/objects/${k.kind}` as never} className="text-[13px]" data-manage={k.kind}>
              {/* i18n-new: link to the list where objects of a kind (databases, schemas) are changed and dropped; %s is the kind */}
              {t('Manage: %s').replace('%s', k.label)}
            </Link>
          )}
        </span>
      ))}
      {creating !== null && (
        <ObjectEditor kind={creating} parent={parent} onClose={() => setCreating(null)} />
      )}
    </div>
  )
}
