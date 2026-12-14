import { type ObjectRef, refLeaf, refSchema } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  Modal,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Table,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { ChangeDialog, Section, useChangeDialog } from '../objects/forms.tsx'
import ManyGrants from './ManyGrants.tsx'
import {
  type AclEntry,
  type DefaultPrivilegeClass,
  type GranteeRow,
  databaseRefOf,
  granteeRows,
  privilegeChanges,
  withheldKinds,
} from './model.ts'

// i18n-new: the grantee that stands for every account of the server (PostgreSQL's PUBLIC)
const everyone = () => t('Everyone (PUBLIC)')

interface DefaultEntry {
  role: string
  schema: string | null
  objects: string
  entries: AclEntry[]
}

/**
 * Who may do what with the object of the page: a matrix of grantees and the privileges this kind
 * of object has, changed per grantee with the statements shown first. For a database or a schema
 * also the default privileges: what objects created later are granted on their own.
 */
export default function PrivilegesPage({ target }: { target: ObjectRef }) {
  const server = target.server
  const db = useMemo(() => databaseRefOf(target), [target])
  const qc = useQueryClient()
  const dialog = useChangeDialog()
  const [editing, setEditing] = useState<GranteeRow | 'new' | null>(null)
  const [many, setMany] = useState(false)
  const accounts = useQuery({
    queryKey: adminKey(server, 'accounts'),
    queryFn: () => adminApi.accounts(server),
  })
  // who a privilege can go to, where the engine says (SQL Server: the database's users and roles)
  const grantees = useQuery({
    queryKey: adminKey(server, 'grantees', db ?? target),
    queryFn: () =>
      adminApi.grantees(db ?? target).then(
        (r) => r.grantees,
        () => null,
      ),
    retry: false,
    // only an engine that says it has a list of its own is asked for it
    enabled: accounts.data?.grantees === true,
  })
  const granteeNames = grantees.data ?? (accounts.data?.accounts ?? []).map((a) => a.name)
  const report = useQuery({
    queryKey: adminKey(server, 'privileges', target),
    queryFn: () => adminApi.privileges(target),
    // the server itself (an empty path) where the engine has server-level privileges
    enabled: target.path.length > 0 || accounts.data?.serverPrivileges === true,
  })
  // the object as the engine names it in a grant: the server made it of the page's reference
  const what = report.data?.target ?? null
  const withheld = withheldKinds(accounts.data, ['privilege', 'privilege-many', 'default-privilege'])
  const kinds = new Set(accounts.data?.changeKinds ?? [])
  const canChange = kinds.has('privilege')
  const rows = useMemo(() => granteeRows((report.data?.entries ?? []) as AclEntry[]), [report.data])
  const available = report.data?.available ?? []
  const leaf = refLeaf(target)

  const run = (title: string, changes: object[], destructive = false, done?: () => void) =>
    dialog.ask({
      title,
      destructive,
      preview: async () => {
        const parts: string[] = []
        for (const c of changes) parts.push(statementsText(await adminApi.previewAccountChange(db, c)))
        return parts.join('\n')
      },
      apply: async () => {
        // privileges of an object are changed on a connection to its database
        for (const c of changes) await adminApi.applyAccountChange(db, c)
        void qc.invalidateQueries({ queryKey: adminKey(server) })
        done?.()
      },
    })

  if (target.path.length === 0 && accounts.data?.serverPrivileges !== true) return null
  return (
    <div className="space-y-5" data-testid="engine-privileges">
      <PageHeader>
        <PmaIcon name="s_rights" /> {t('Privileges')}:{' '}
        {leaf?.name ??
          /* i18n-new: the server itself, on the page of server-level privileges */ t('the server')}
      </PageHeader>
      {report.isPending ? (
        <Loading />
      ) : report.isError ? (
        <EngineErrorBox error={report.error} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            {report.data.owner !== null && (
              <span data-testid="privileges-owner">
                {/* i18n-new: label of the role that owns the object of the privileges page */}
                {t('Owner:')} <b>{report.data.owner}</b>
              </span>
            )}
            {!report.data.explicit && (
              <span className="text-fg-muted">
                {/* i18n-new: the object of the privileges page has no grants of its own; what is shown is what the server gives by default */}
                {t('Nothing was granted explicitly: these are the defaults of the server.')}
              </span>
            )}
            {leaf?.kind === 'schema' && kinds.has('privilege-many') && (
              <Button
                size="sm"
                className="ms-auto"
                aria-pressed={many}
                onClick={() => {
                  setMany(!many)
                  dialog.clearError()
                }}
                data-testid="privileges-many"
              >
                {/* i18n-new: shows or hides the form that grants on many objects of the schema at once */}
                {t('Grant on many objects')}
              </Button>
            )}
            {canChange && (
              <Button
                size="sm"
                variant="primary"
                className={leaf?.kind === 'schema' && kinds.has('privilege-many') ? '' : 'ms-auto'}
                onClick={() => setEditing('new')}
                data-testid="privileges-add"
              >
                {/* i18n-new: opens the form that grants privileges on the object to one more account */}
                {t('Grant to an account')}
              </Button>
            )}
          </div>
          {dialog.previewError !== null && editing === null && !many && (
            <EngineErrorBox error={dialog.previewError} />
          )}
          <div className="max-w-full overflow-x-auto">
            <Table zebra data-testid="privileges-matrix">
              <thead>
                <tr>
                  {/* i18n-new: column of the privileges matrix: who holds the privileges */}
                  <th>{t('Grantee')}</th>
                  {available.map((p) => (
                    <th key={p} className="text-center text-xs whitespace-nowrap">
                      {p}
                    </th>
                  ))}
                  {canChange && <th />}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.grantee ?? '\u0000'} data-grantee={r.grantee ?? 'PUBLIC'}>
                    <th scope="row" className="font-normal whitespace-nowrap">
                      {r.grantee ?? <i>{everyone()}</i>}
                    </th>
                    {available.map((p) => {
                      const h = r.held.get(p)
                      if (r.denied.has(p))
                        return (
                          <td key={p} className="text-center" data-privilege={p} data-denied="true">
                            {/* i18n-new: tooltip of a privilege denied to a grantee (SQL Server DENY) */}
                            <span className="font-medium text-error" title={t('Denied')}>
                              ✗
                            </span>
                          </td>
                        )
                      return (
                        <td
                          key={p}
                          className="text-center"
                          data-privilege={p}
                          data-held={h !== undefined}
                          title={
                            h === undefined
                              ? ''
                              : // i18n-new: tooltip of a held privilege: who granted it
                                `${t('Granted by')}: ${h.grantors.join(', ')}`
                          }
                        >
                          {h === undefined ? (
                            <span className="text-fg-subtle">·</span>
                          ) : (
                            <span className="font-medium text-success">
                              ✓
                              {h.grantable && (
                                // i18n-new: tooltip of the star beside a privilege: its holder may grant it to others
                                <sup title={t('With grant option')}>★</sup>
                              )}
                            </span>
                          )}
                        </td>
                      )
                    })}
                    {canChange && (
                      <td className="whitespace-nowrap">
                        <Button size="sm" variant="link" onClick={() => setEditing(r)} data-action="edit">
                          {t('Edit')}
                        </Button>{' '}
                        <Button
                          size="sm"
                          variant="link"
                          className="text-error"
                          data-action="revoke-all"
                          onClick={() =>
                            void run(
                              // i18n-new: title of the confirmation of taking every privilege on the object from one account; %s is the account
                              t('Revoke all from %s').replace('%s', r.grantee ?? 'PUBLIC'),
                              [
                                {
                                  kind: 'privilege',
                                  action: 'revoke',
                                  target: what,
                                  privileges: 'ALL',
                                  grantees: [r.grantee],
                                },
                              ],
                              true,
                            )
                          }
                        >
                          {t('Revoke')}
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={available.length + 2} className="text-fg-muted">
                      {/* i18n-new: an empty list */ t('None.')}
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </div>
          <p className="text-xs text-fg-muted">
            {/* i18n-new: legend of the privileges matrix */}
            {t('✓ held · ★ may be granted on to others. The owner and superusers can always do everything.')}
            {report.data?.deny === true &&
              // i18n-new: legend of the privileges matrix of an engine with DENY
              ` ${t('✗ denied: a denial wins over every grant; revoking it removes it.')}`}
          </p>
        </>
      )}
      {editing !== null && (
        <GranteeEditor
          row={editing === 'new' ? null : editing}
          taken={rows.map((r) => r.grantee)}
          available={available}
          accounts={granteeNames}
          error={dialog.previewError}
          hidden={dialog.change !== null}
          onClose={() => {
            setEditing(null)
            dialog.clearError()
          }}
          deny={report.data?.deny === true}
          onSubmit={(grantee, held, want, denied) => {
            const changes = what === null ? [] : privilegeChanges(what, grantee, held, want, denied)
            if (changes.length === 0) return setEditing(null)
            void run(`${t('Privileges')}: ${grantee ?? 'PUBLIC'}`, changes, false, () => setEditing(null))
          }}
        />
      )}
      {many && leaf?.kind === 'schema' && kinds.has('privilege-many') && (
        <ManyGrants
          db={db}
          schema={leaf.name}
          accounts={granteeNames}
          ask={dialog.ask}
          error={dialog.previewError}
        />
      )}
      {(leaf?.kind === 'database' || leaf?.kind === 'schema') && kinds.has('default-privilege') && (
        <DefaultPrivileges
          db={db}
          schema={refSchema(target)}
          accounts={granteeNames}
          current={accounts.data?.current ?? ''}
          run={run}
        />
      )}
      {withheld.length > 0 && (
        <p
          className="text-fg-muted text-xs"
          data-testid="privileges-withheld"
          data-kinds={withheld.join(' ')}
        >
          {/* i18n-new: under the privileges of an object, when the role signed in may read them but not change them */}
          {t('Your role may not change these privileges, so the changes are not offered.')}
        </p>
      )}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}

function GranteeEditor({
  row,
  taken,
  available,
  accounts,
  error,
  hidden,
  deny,
  onClose,
  onSubmit,
}: {
  row: GranteeRow | null
  /** The engine has DENY: a privilege can be denied as well as granted. */
  deny: boolean
  taken: (string | null)[]
  available: string[]
  accounts: string[]
  error: unknown
  hidden: boolean
  onClose: () => void
  onSubmit: (
    grantee: string | null,
    held: GranteeRow['held'],
    want: Map<string, { grantable: boolean; denied?: boolean }>,
    denied: ReadonlySet<string>,
  ) => void
}) {
  const [grantee, setGrantee] = useState<string>(row === null ? '' : (row.grantee ?? '\u0000'))
  const [want, setWant] = useState(
    () =>
      new Map<string, { grantable: boolean; denied?: boolean }>([
        ...[...(row?.held ?? new Map())].map(([p, h]) => [p, { grantable: h.grantable as boolean }] as const),
        ...[...(row?.denied ?? [])].map((p) => [p, { grantable: false, denied: true }] as const),
      ]),
  )
  const granted = (p: string) => want.has(p) && want.get(p)?.denied !== true
  const toggle = (p: string, on: boolean) => {
    const next = new Map(want)
    if (on) next.set(p, { grantable: false })
    else next.delete(p)
    setWant(next)
  }
  const denyIt = (p: string, on: boolean) => {
    const next = new Map(want)
    if (on) next.set(p, { grantable: false, denied: true })
    else next.delete(p)
    setWant(next)
  }
  const grantable = (p: string, on: boolean) => setWant(new Map(want).set(p, { grantable: on }))
  const choices = [
    ...(taken.includes(null) ? [] : [{ value: '\u0000', label: everyone() }]),
    ...accounts.filter((a) => !taken.includes(a)).map((a) => ({ value: a, label: a })),
  ]
  return (
    <Modal
      open={!hidden}
      onClose={onClose}
      title={
        row === null
          ? /* i18n-new: opens the form that grants privileges on an object to a role */ t(
              'Grant to an account',
            )
          : `${t('Privileges')}: ${row.grantee ?? 'PUBLIC'}`
      }
      closeLabel={t('Close')}
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button
            variant="primary"
            disabled={grantee === ''}
            data-testid="grantee-submit"
            onClick={() =>
              onSubmit(
                grantee === '\u0000' ? null : grantee,
                row?.held ?? new Map(),
                want,
                row?.denied ?? new Set(),
              )
            }
          >
            {t('Preview SQL')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="grantee-editor">
        {row === null && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex items-center gap-2">
            {/* i18n-new: the role privileges are granted to */ t('Grantee')}
            <NativeSelect
              value={grantee}
              onChange={(e) => setGrantee(e.target.value)}
              data-testid="grantee-name"
            >
              <option value="" />
              {choices.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <Table>
          <thead>
            <tr>
              <th>{/* i18n-new: column: the name of a privilege */ t('Privilege')}</th>
              {/* i18n-new: column of the grant form: the privilege is held */}
              <th className="text-center">{t('Granted')}</th>
              <th className="text-center">
                {/* i18n-new: the grantee may grant the privilege on to others */ t('With grant option')}
              </th>
              {deny && (
                <th className="text-center">
                  {
                    /* i18n-new: column of the grant form: the privilege is denied (SQL Server DENY) */ t(
                      'Deny',
                    )
                  }
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {available.map((p) => (
              <tr key={p} data-privilege={p}>
                <td className="font-mono text-xs">{p}</td>
                <td className="text-center">
                  <NativeCheckbox
                    checked={granted(p)}
                    onChange={(e) => toggle(p, e.target.checked)}
                    data-grant
                  />
                </td>
                <td className="text-center">
                  <NativeCheckbox
                    checked={want.get(p)?.grantable === true}
                    disabled={!granted(p) || grantee === '\u0000'}
                    onChange={(e) => grantable(p, e.target.checked)}
                    data-grant-option
                  />
                </td>
                {deny && (
                  <td className="text-center">
                    <NativeCheckbox
                      checked={want.get(p)?.denied === true}
                      disabled={grantee === '\u0000'}
                      onChange={(e) => denyIt(p, e.target.checked)}
                      data-deny
                    />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => setWant(new Map(available.map((p) => [p, want.get(p) ?? { grantable: false }])))}
            data-testid="grantee-all"
          >
            {t('Check all')}
          </Button>
          <Button size="sm" onClick={() => setWant(new Map())}>
            {/* i18n-new: clears every checkbox of a form */ t('Uncheck all')}
          </Button>
        </div>
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}

function DefaultPrivileges({
  db,
  schema,
  accounts,
  current,
  run,
}: {
  db: ObjectRef
  schema: string | null
  accounts: string[]
  current: string
  run: (title: string, changes: object[], destructive?: boolean, done?: () => void) => Promise<void>
}) {
  const q = useQuery({
    queryKey: adminKey(db.server, 'default-privileges', db),
    queryFn: () => adminApi.defaultPrivileges(db),
  })
  // the classes of future object and what each can be granted: the server's description
  const classes: DefaultPrivilegeClass[] = q.data?.classes ?? []
  const [form, setForm] = useState({ forRole: '', inSchema: schema ?? '', objects: '', grantee: '' })
  const chosenClass = classes.find((c) => c.key === form.objects) ?? classes[0]
  const [chosen, setChosen] = useState<string[]>([])
  const entries = ((q.data?.entries ?? []) as DefaultEntry[]).filter(
    (e) => schema === null || e.schema === schema || e.schema === null,
  )
  const change = (
    action: 'grant' | 'revoke',
    e: { role: string; schema: string | null; objects: string },
    privileges: string[],
    grantee: string | null,
  ) => ({
    kind: 'default-privilege',
    action,
    ...(e.role !== '' ? { forRole: e.role } : {}),
    ...(e.schema !== null && e.schema !== '' ? { inSchema: e.schema } : {}),
    objects: e.objects,
    privileges,
    grantees: [grantee],
  })
  return (
    <Section
      // i18n-new: heading of the privileges that objects created later get on their own
      title={t('Default privileges')}
      testId="default-privileges"
    >
      <p className="max-w-3xl text-[13px] text-fg-muted">
        {/* i18n-new: explanation under the default privileges heading */}
        {t(
          'What a role grants automatically on the objects it creates from now on. Objects that exist already are not changed.',
        )}
      </p>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <EngineErrorBox error={q.error} />
      ) : (
        entries.length > 0 && (
          <Table zebra data-testid="default-privileges-table">
            <thead>
              <tr>
                {/* i18n-new: column of default privileges: the role whose new objects are meant */}
                <th>{t('Objects created by')}</th>
                <th>{/* i18n-new: a namespace inside a database */ t('Schema')}</th>
                {/* i18n-new: column of default privileges: the kind of object (tables, sequences, functions) */}
                <th>{t('On')}</th>
                <th>{/* i18n-new: the role privileges are granted to */ t('Grantee')}</th>
                <th>{t('Privileges')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.flatMap((e) =>
                e.entries.map((a) => (
                  <tr
                    key={`${e.role}\u0001${e.schema}\u0001${e.objects}\u0001${a.grantee}\u0001${a.grantor}`}
                    data-default={`${e.objects}:${a.grantee ?? 'PUBLIC'}`}
                  >
                    <td>{e.role}</td>
                    <td>
                      {e.schema ?? (
                        <i className="text-fg-muted">
                          {
                            /* i18n-new: a default privilege that applies in every schema, or a stored setting for every database or account */ t(
                              'every one',
                            )
                          }
                        </i>
                      )}
                    </td>
                    <td>{e.objects}</td>
                    <td>{a.grantee ?? <i>{everyone()}</i>}</td>
                    <td className="font-mono text-xs">{a.privileges.map((p) => p.privilege).join(', ')}</td>
                    <td>
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        data-action="revoke"
                        onClick={() =>
                          void run(
                            // i18n-new: title of the confirmation of removing a default privilege
                            t('Revoke default privileges'),
                            [
                              change(
                                'revoke',
                                e,
                                a.privileges.map((p) => p.privilege),
                                a.grantee,
                              ),
                            ],
                            true,
                          )
                        }
                      >
                        {t('Revoke')}
                      </Button>
                    </td>
                  </tr>
                )),
              )}
            </tbody>
          </Table>
        )
      )}
      <div className="flex flex-wrap items-end gap-3 text-[13px]" data-testid="default-privileges-form">
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {
            /* i18n-new: the role whose future objects a default privilege applies to */ t(
              'Objects created by',
            )
          }
          <NativeSelect
            value={form.forRole}
            onChange={(e) => setForm({ ...form, forRole: e.target.value })}
            data-testid="default-for-role"
          >
            <option value="">{current}</option>
            {accounts
              .filter((a) => a !== current)
              .map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
          </NativeSelect>
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {/* i18n-new: a namespace inside a database */ t('Schema')}
          <Input
            className="w-36"
            // i18n-new: placeholder of the schema field of default privileges: empty means all schemas
            placeholder={t('every one')}
            value={chosenClass?.perNamespace === false ? '' : form.inSchema}
            disabled={chosenClass?.perNamespace === false}
            onChange={(e) => setForm({ ...form, inSchema: e.target.value })}
            data-testid="default-schema"
          />
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {/* i18n-new: column: the class of objects a default privilege applies to */ t('On')}
          <NativeSelect
            value={chosenClass?.key ?? ''}
            onChange={(e) => {
              setForm({ ...form, objects: e.target.value })
              setChosen([])
            }}
            data-testid="default-objects"
          >
            {classes.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </NativeSelect>
        </label>
        <span className="flex flex-wrap gap-x-3" data-testid="default-privileges-choice">
          {(chosenClass?.privileges ?? []).map((p) => (
            // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
            <label key={p} className="flex items-center gap-1 font-mono text-xs">
              <NativeCheckbox
                checked={chosen.includes(p)}
                onChange={(e) => setChosen(e.target.checked ? [...chosen, p] : chosen.filter((x) => x !== p))}
                data-privilege={p}
              />
              {p}
            </label>
          ))}
        </span>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {/* i18n-new: the role privileges are granted to */ t('Grantee')}
          <NativeSelect
            value={form.grantee}
            onChange={(e) => setForm({ ...form, grantee: e.target.value })}
            data-testid="default-grantee"
          >
            <option value="" />
            <option value={'\u0000'}>{everyone()}</option>
            {accounts.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </NativeSelect>
        </label>
        <Button
          size="sm"
          disabled={form.grantee === '' || chosen.length === 0}
          data-testid="default-grant"
          onClick={() =>
            void run(
              /* i18n-new: privileges granted automatically on objects created later */ t(
                'Default privileges',
              ),
              [
                change(
                  'grant',
                  {
                    role: form.forRole,
                    // a class that is of the database takes no schema
                    schema:
                      form.inSchema === '' || chosenClass?.perNamespace === false ? null : form.inSchema,
                    objects: chosenClass?.key ?? '',
                  },
                  chosen,
                  form.grantee === '\u0000' ? null : form.grantee,
                ),
              ],
              false,
              () => setChosen([]),
            )
          }
        >
          {t('Grant')}
        </Button>
      </div>
    </Section>
  )
}
