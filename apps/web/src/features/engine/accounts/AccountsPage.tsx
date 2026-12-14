import type { ObjectRef } from '@bettermyadmin/engine-api'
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
  Textarea,
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import { CellTable, ChangeDialog, Mark, Section, useChangeDialog } from '../objects/forms.tsx'
import PrivilegesPage from './PrivilegesPage.tsx'
import {
  POLICY_FLAGS,
  type PolicyFlag,
  ROLE_FLAGS,
  type Role,
  type RoleFlag,
  type RoleForm,
  hasAttribute,
  roleChange,
  roleFormOf,
  roleOf,
  withheldKinds,
} from './model.ts'

const FLAG_LABEL: Record<RoleFlag, string> = {
  // i18n-new: role attribute: may connect to the server
  login: 'Can log in',
  // i18n-new: role attribute: bypasses every permission check
  superuser: 'Superuser',
  // i18n-new: role attribute: may create databases
  createDb: 'Create databases',
  // i18n-new: role attribute: may create and change other roles
  createRole: 'Create roles',
  // i18n-new: role attribute: uses the privileges of the roles it is a member of without switching to them
  inherit: 'Inherit privileges of its groups',
  // i18n-new: role attribute: may start replication connections
  replication: 'Replication',
  // i18n-new: role attribute: is not subject to row-level security policies
  bypassRls: 'Bypass row security',
}
const POLICY_LABEL: Record<PolicyFlag, string> = {
  // i18n-new: SQL Server login option: the password must follow the Windows password policy
  checkPolicy: 'Enforce password policy',
  // i18n-new: SQL Server login option: the password expires as the Windows policy says
  checkExpiration: 'Enforce password expiration',
}
const flagLabel = (f: RoleFlag | PolicyFlag): string =>
  t(f in FLAG_LABEL ? FLAG_LABEL[f as RoleFlag] : POLICY_LABEL[f as PolicyFlag])

/** How a login signs in, where it is not a password of the server's own. */
const AUTHENTICATION_LABEL: Record<string, string> = {
  // i18n-new: label of a SQL Server login of a Windows account
  windows: 'Windows login',
  // i18n-new: label of a SQL Server login of a Windows group
  'windows-group': 'Windows group',
  // i18n-new: label of a SQL Server login of a Microsoft Entra ID account or group
  entra: 'Microsoft Entra ID',
  'entra-group': 'Microsoft Entra ID',
  // i18n-new: label of a SQL Server login mapped to a certificate or an asymmetric key
  certificate: 'Certificate',
  key: 'Asymmetric key',
}

const accountHref = (server: number, name: string) =>
  `/s/${server}/privileges/account/${encodeURIComponent(name)}`

/**
 * The accounts of the server. With an engine whose accounts are roles: the list with attributes
 * and memberships, creating, changing, renaming and dropping a role, passwords, and one role's
 * page with its memberships, stored settings and what it was granted. Every change shows its
 * statements first; a password is never part of what is shown.
 */
export default function AccountsPage({ server, rest }: { server: number; rest: string }) {
  const q = useQuery({ queryKey: adminKey(server, 'accounts'), queryFn: () => adminApi.accounts(server) })
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const roles = q.data.accounts.map(roleOf)
  const kinds = new Set(q.data.changeKinds)
  // what the engine has a form for and this role may not do is not offered; the page says so once
  const withheld = withheldKinds(q.data, ACCOUNT_CHANGES)
  const hint =
    withheld.length > 0 ? (
      <p
        className="mb-2 text-fg-muted text-xs"
        data-testid="accounts-withheld"
        data-kinds={withheld.join(' ')}
      >
        {/* i18n-new: on the accounts pages, when the role signed in may not create, change or drop roles (or only some of it) */}
        {t('Your role may not make every change to accounts here: what it cannot do is not offered.')}
      </p>
    ) : null
  if (rest === 'server' && q.data.serverPrivileges === true)
    return <PrivilegesPage target={{ server, path: [] }} />
  if (rest.startsWith('account/')) {
    const name = rest.slice('account/'.length)
    const role = roles.find((r) => r.name === name)
    if (role === undefined)
      return (
        <EngineErrorBox
          // i18n-new: the address names a user or role the server does not have; %s is the name
          error={new Error(t('There is no account named %s.').replace('%s', name))}
        />
      )
    return (
      <>
        {hint}
        <AccountDetail server={server} role={role} roles={roles} kinds={kinds} current={q.data.current} />
      </>
    )
  }
  return (
    <>
      {hint}
      {q.data.serverPrivileges === true && (
        <p className="mb-2 text-[13px]">
          <Link to={`/s/${server}/privileges/server` as never} data-testid="accounts-server-privileges">
            {/* i18n-new: link to the privileges granted on the server itself (SQL Server: CONNECT SQL, VIEW SERVER STATE, ...) */}
            {t('Server privileges')}
          </Link>
        </p>
      )}
      <AccountList server={server} roles={roles} kinds={kinds} current={q.data.current} />
    </>
  )
}

/** The kinds of change the accounts pages have a button for. */
const ACCOUNT_CHANGES = [
  'create-role',
  'alter-role',
  'drop-roles',
  'membership',
  'setting',
  'reassign-owned',
  'drop-owned',
] as const

function useAccountChange(server: number) {
  const qc = useQueryClient()
  const dialog = useChangeDialog()
  const run = (
    title: string,
    changes: object[],
    opts: { destructive?: boolean; warning?: string; done?: () => void; database?: string } = {},
  ) => {
    // with a database the statements run there (what a role owns is per database)
    const scope: ObjectRef = {
      server,
      path: opts.database ? [{ kind: 'database', name: opts.database }] : [],
    }
    return dialog.ask({
      title,
      ...(opts.destructive === true ? { destructive: true } : {}),
      ...(opts.warning !== undefined ? { warning: opts.warning } : {}),
      preview: async () => {
        const parts: string[] = []
        for (const c of changes) parts.push(statementsText(await adminApi.previewAccountChange(scope, c)))
        return parts.join('\n')
      },
      apply: async () => {
        for (const c of changes) await adminApi.applyAccountChange(scope, c)
        // i18n-new: a change of users, roles or privileges was carried out
        showMessage(t('The change was made.'), null, 'success')
        void qc.invalidateQueries({ queryKey: adminKey(server) })
        opts.done?.()
      },
    })
  }
  return { dialog, run }
}

function RoleBadges({ role }: { role: Role }) {
  return (
    <span className="space-x-1">
      {role.superuser && <Mark tone="bad">{flagLabel('superuser')}</Mark>}
      {!role.login && (
        // i18n-new: label of a role that cannot connect and is used as a group
        <Mark>{t('Group role')}</Mark>
      )}
      {role.createDb && <Mark>{flagLabel('createDb')}</Mark>}
      {role.createRole && <Mark>{flagLabel('createRole')}</Mark>}
      {role.replication && <Mark>{flagLabel('replication')}</Mark>}
      {role.bypassRls && <Mark tone="warn">{flagLabel('bypassRls')}</Mark>}
      {role.predefined && (
        // i18n-new: label of a role that comes with the server
        <Mark tone="good">{t('Predefined')}</Mark>
      )}
      {role.authentication !== null && AUTHENTICATION_LABEL[role.authentication] !== undefined && (
        <Mark>{t(AUTHENTICATION_LABEL[role.authentication] as string)}</Mark>
      )}
    </span>
  )
}

function AccountList({
  server,
  roles,
  kinds,
  current,
}: { server: number; roles: Role[]; kinds: Set<string>; current: string }) {
  const scope = useServerScope(server)
  const caps = capsOf(scope.data)
  const [predefined, setPredefined] = useState(false)
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<Role | 'new' | null>(null)
  const [password, setPassword] = useState(false)
  const { dialog, run } = useAccountChange(server)
  const shown = roles.filter(
    (r) =>
      (predefined || !r.predefined) && (text === '' || r.name.toLowerCase().includes(text.toLowerCase())),
  )
  const drop = (role: Role) =>
    run(
      // i18n-new: title of the confirmation of dropping a user or role; %s is its name
      t('Drop account %s').replace('%s', role.name),
      [{ kind: 'drop-roles', names: [role.name] }],
      {
        destructive: true,
        // i18n-new: warning in the confirmation of dropping a user or role; %s is its name
        warning: t('The account %s is removed from the server. This cannot be undone.').replace(
          '%s',
          role.name,
        ),
      },
    )
  return (
    <div className="space-y-3" data-testid="engine-accounts">
      <PageHeader>
        <PmaIcon name="s_rights" /> {t('User accounts overview')}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Input
          className="max-w-56"
          placeholder={t('Containing the word:')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          data-testid="accounts-filter"
        />
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1">
          <NativeCheckbox
            checked={predefined}
            onChange={(e) => setPredefined(e.target.checked)}
            data-testid="accounts-predefined"
          />
          {/* i18n-new: switch of the accounts list: also list the roles that come with the server */}
          {t('Show predefined roles')}
        </label>
        <span className="ms-auto flex gap-2">
          {caps.has('accounts.changeOwnPassword') && (
            <Button size="sm" onClick={() => setPassword(true)} data-testid="accounts-own-password">
              {t('Change password')}
            </Button>
          )}
          {kinds.has('create-role') && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => setEditing('new')}
              data-testid="accounts-create"
            >
              <PmaIcon name="b_usradd" /> {t('Add user account')}
            </Button>
          )}
        </span>
      </div>
      {dialog.previewError !== null && editing === null && <EngineErrorBox error={dialog.previewError} />}
      <Table zebra data-testid="accounts-table" className="w-full">
        <thead>
          <tr>
            <th>{t('User name')}</th>
            {/* i18n-new: column of the accounts list: what an account may do server-wide */}
            <th>{t('Attributes')}</th>
            {/* i18n-new: column of the accounts list: the group roles an account belongs to */}
            <th>{t('Member of')}</th>
            <th>{t('Comment')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.name} data-account={r.name}>
              <th scope="row" className="font-normal whitespace-nowrap">
                <Link to={accountHref(server, r.name) as never}>{r.name}</Link>
                {r.name === current && (
                  // i18n-new: marks the account this session is logged in as
                  <span className="ms-1 text-xs text-fg-muted">({t('you')})</span>
                )}
              </th>
              <td>
                <RoleBadges role={r} />
              </td>
              <td className="text-[13px]">{r.memberOf.map((m) => m.role).join(', ')}</td>
              <td className="max-w-[24rem] text-[13px] break-words">{r.comment ?? ''}</td>
              <td className="whitespace-nowrap">
                {kinds.has('alter-role') && !r.readOnly && (
                  <Button size="sm" variant="link" onClick={() => setEditing(r)} data-action="edit">
                    {t('Edit')}
                  </Button>
                )}{' '}
                {kinds.has('drop-roles') && !r.readOnly && r.name !== current && (
                  <Button
                    size="sm"
                    variant="link"
                    className="text-error"
                    onClick={() => void drop(r)}
                    data-action="drop"
                  >
                    {t('Drop')}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      {editing !== null && (
        <RoleEditor
          server={server}
          role={editing === 'new' ? null : editing}
          roles={roles}
          onClose={() => setEditing(null)}
        />
      )}
      {password && <OwnPassword server={server} onClose={() => setPassword(false)} />}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}

/** The form of a role: a new one, or the attributes, name, password and comment of an existing one. */
function RoleEditor({
  server,
  role,
  roles,
  onClose,
  onDone,
}: {
  server: number
  role: Role | null
  roles: Role[]
  onClose: () => void
  onDone?: (name: string) => void
}) {
  const [form, setForm] = useState<RoleForm>(roleFormOf(role))
  const [again, setAgain] = useState('')
  const { dialog, run } = useAccountChange(server)
  // the list's answer, already loaded: which attributes the engine's role model has
  const attributes = useQuery({
    queryKey: adminKey(server, 'accounts'),
    queryFn: () => adminApi.accounts(server),
  }).data?.attributes
  const has = (a: string) => hasAttribute(attributes, a)
  const change = roleChange(role, form, attributes)
  const mismatch = form.password !== again
  const groups = roles.filter((r) => r.name !== role?.name)
  const submit = () => {
    if (change === null) return
    void run(role === null ? t('Add user account') : `${t('Edit')}: ${role.name}`, [change], {
      done: () => {
        onDone?.(form.name)
        onClose()
      },
    })
  }
  return (
    <>
      <Modal
        open={dialog.change === null}
        onClose={onClose}
        title={role === null ? t('Add user account') : `${t('Edit')}: ${role.name}`}
        closeLabel={t('Close')}
        footer={
          <>
            <Button onClick={onClose}>{t('Cancel')}</Button>
            <Button
              variant="primary"
              disabled={change === null || form.name === '' || mismatch}
              onClick={submit}
              data-testid="role-submit"
            >
              {t('Preview SQL')}
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-[13px]" data-testid="role-editor">
          <Table className="[&_td]:border-0 [&_th]:border-0">
            <tbody>
              <tr>
                <th scope="row" className="font-normal">
                  {t('User name')}
                </th>
                <td>
                  <Input
                    className="max-w-72"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    data-testid="role-name"
                  />
                </td>
              </tr>
              <tr>
                <th scope="row" className="font-normal">
                  {t('Password')}
                </th>
                <td className="space-y-1">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    className="max-w-72"
                    value={form.password}
                    // i18n-new: placeholder of the password field when changing an account: empty keeps the password
                    placeholder={role === null ? '' : t('Unchanged')}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    data-testid="role-password"
                  />
                  <Input
                    type="password"
                    autoComplete="new-password"
                    className="max-w-72"
                    value={again}
                    placeholder={t('Re-type')}
                    onChange={(e) => setAgain(e.target.value)}
                    data-testid="role-password-again"
                  />
                  {mismatch && <div className="text-error">{t("The passwords aren't the same!")}</div>}
                </td>
              </tr>
              <tr>
                <th scope="row" className="align-top font-normal">
                  {t('Attributes')}
                </th>
                <td>
                  <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                    {[...ROLE_FLAGS, ...POLICY_FLAGS].filter(has).map((f) => (
                      // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                      <label key={f} className="flex items-center gap-1">
                        <NativeCheckbox
                          checked={form[f]}
                          onChange={(e) => setForm({ ...form, [f]: e.target.checked })}
                          data-flag={f}
                        />
                        {flagLabel(f)}
                      </label>
                    ))}
                  </div>
                </td>
              </tr>
              {has('connectionLimit') && (
                <tr>
                  <th scope="row" className="font-normal">
                    {/* i18n-new: role attribute: how many sessions it may have at once */}
                    {t('Connection limit')}
                  </th>
                  <td>
                    <Input
                      className="max-w-28"
                      inputMode="numeric"
                      // i18n-new: placeholder of a limit field left empty
                      placeholder={t('No limit')}
                      value={form.connectionLimit}
                      onChange={(e) => setForm({ ...form, connectionLimit: e.target.value })}
                      data-testid="role-limit"
                    />
                  </td>
                </tr>
              )}
              {has('validUntil') && (
                <tr>
                  <th scope="row" className="font-normal">
                    {/* i18n-new: role attribute: the time its password stops working */}
                    {t('Password valid until')}
                  </th>
                  <td>
                    <Input
                      className="max-w-72"
                      placeholder="2030-12-31 00:00:00+00"
                      value={form.validUntil}
                      onChange={(e) => setForm({ ...form, validUntil: e.target.value })}
                      data-testid="role-valid-until"
                    />
                  </td>
                </tr>
              )}
              {has('defaultDatabase') && (
                <tr>
                  <th scope="row" className="font-normal">
                    {/* i18n-new: SQL Server login option: the database a connection starts in */}
                    {t('Default database')}
                  </th>
                  <td>
                    <Input
                      className="max-w-72"
                      value={form.defaultDatabase}
                      placeholder="master"
                      onChange={(e) => setForm({ ...form, defaultDatabase: e.target.value })}
                      data-testid="role-default-database"
                    />
                  </td>
                </tr>
              )}
              {has('memberOf') && role === null && groups.length > 0 && (
                <tr>
                  <th scope="row" className="align-top font-normal">
                    {/* i18n-new: label of the group roles an account belongs to */ t('Member of')}
                  </th>
                  <td>
                    <select
                      multiple
                      size={5}
                      className="min-w-56 rounded-(--radius) border border-border bg-bg p-1"
                      value={form.memberOf}
                      onChange={(e) =>
                        setForm({ ...form, memberOf: [...e.target.selectedOptions].map((o) => o.value) })
                      }
                      data-testid="role-member-of"
                    >
                      {groups.map((g) => (
                        <option key={g.name} value={g.name}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              )}
              {has('comment') && (
                <tr>
                  <th scope="row" className="align-top font-normal">
                    {t('Comment')}
                  </th>
                  <td>
                    <Textarea
                      rows={2}
                      className="max-w-md"
                      value={form.comment}
                      onChange={(e) => setForm({ ...form, comment: e.target.value })}
                      data-testid="role-comment"
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </Table>
          {dialog.previewError !== null && <EngineErrorBox error={dialog.previewError} />}
        </div>
      </Modal>
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </>
  )
}

/** The password of the account this session uses. */
function OwnPassword({ server, onClose }: { server: number; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      await adminApi.ownPassword(server, password)
      showMessage(t('The profile has been updated.'), null, 'success')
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
      title={t('Change password')}
      closeLabel={t('Close')}
      size="md"
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button
            variant="primary"
            disabled={busy || password === '' || password !== again}
            onClick={() => void go()}
            data-testid="own-password-go"
          >
            {t('Go')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="own-password">
        <Input
          type="password"
          autoComplete="new-password"
          placeholder={t('Enter:')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          data-testid="own-password-new"
        />
        <Input
          type="password"
          autoComplete="new-password"
          placeholder={t('Re-type')}
          value={again}
          onChange={(e) => setAgain(e.target.value)}
          data-testid="own-password-again"
        />
        {password !== again && again !== '' && (
          <div className="text-error">{t("The passwords aren't the same!")}</div>
        )}
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}

const yes = (v: boolean | null) => (v === null ? '' : v ? t('Yes') : t('No'))

/** One role: its attributes, the groups it is in and its members, its stored settings, and what it was granted. */
function AccountDetail({
  server,
  role,
  roles,
  kinds,
  current,
}: { server: number; role: Role; roles: Role[]; kinds: Set<string>; current: string }) {
  const root = useMemo(() => ({ server, path: [] }), [server])
  const navigate = useNavigate()
  const [editing, setEditing] = useState(false)
  const [database, setDatabase] = useState('')
  const [group, setGroup] = useState('')
  const [options, setOptions] = useState({ admin: false, inherit: true, set: true })
  const [setting, setSetting] = useState({ name: '', value: '', database: '' })
  const [owned, setOwned] = useState('')
  const { dialog, run } = useAccountChange(server)
  const databases = useQuery({
    queryKey: adminKey(server, 'database-names'),
    queryFn: async () => (await engineApi.treeChildren(root, { limit: 1000 })).nodes.map((n) => n.label),
    staleTime: 60_000,
  })
  const grants = useQuery({
    queryKey: adminKey(server, 'grants', role.name, database),
    queryFn: () =>
      adminApi.grantsTo(
        { server, path: database === '' ? [] : [{ kind: 'database', name: database }] },
        role.name,
      ),
    retry: false,
  })
  const canMember = kinds.has('membership')
  const membership = (action: 'grant' | 'revoke', of: string, member: string, extra: object = {}) =>
    run(
      action === 'grant'
        ? // i18n-new: title of the confirmation of adding a role to a group role
          t('Grant membership')
        : // i18n-new: title of the confirmation of taking a role out of a group role
          t('Revoke membership'),
      [{ kind: 'membership', action, role: of, member, ...extra }],
      action === 'revoke' ? { destructive: true } : {},
    )
  const candidates = roles.filter(
    (r) => r.name !== role.name && !role.memberOf.some((m) => m.role === r.name),
  )
  const withOptions =
    role.memberOf.some((m) => m.inherit !== null) ||
    roles.some((r) => r.memberOf.some((m) => m.inherit !== null))
  return (
    <div className="space-y-5" data-testid="engine-account" data-account={role.name}>
      <PageHeader>
        <PmaIcon name="s_rights" /> {role.name}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Link to={`/s/${server}/privileges` as never}>{t('User accounts overview')}</Link>
        <RoleBadges role={role} />
        {kinds.has('alter-role') && !role.readOnly && (
          <Button size="sm" className="ms-auto" onClick={() => setEditing(true)} data-testid="account-edit">
            {t('Edit')}
          </Button>
        )}
      </div>
      {dialog.previewError !== null && <EngineErrorBox error={dialog.previewError} />}
      <Table zebra data-testid="account-attributes">
        <tbody>
          {ROLE_FLAGS.map((f) => (
            <tr key={f} data-flag={f}>
              <th scope="row" className="font-normal">
                {flagLabel(f)}
              </th>
              <td>{yes(role[f])}</td>
            </tr>
          ))}
          <tr>
            <th scope="row" className="font-normal">
              {/* i18n-new: label of the number of sessions an account may have open */ t('Connection limit')}
            </th>
            <td>
              {role.connectionLimit < 0
                ? /* i18n-new: an account may open any number of sessions */ t('No limit')
                : role.connectionLimit}
            </td>
          </tr>
          {role.validUntil !== null && (
            <tr>
              <th scope="row" className="font-normal">
                {/* i18n-new: label of the time an account's password expires */ t('Password valid until')}
              </th>
              <td>{role.validUntil}</td>
            </tr>
          )}
          {role.comment !== null && (
            <tr>
              <th scope="row" className="font-normal">
                {t('Comment')}
              </th>
              <td>{role.comment}</td>
            </tr>
          )}
        </tbody>
      </Table>

      <Section
        title={/* i18n-new: label of the group roles an account belongs to */ t('Member of')}
        testId="account-member-of"
      >
        {role.memberOf.length === 0 ? (
          <p className="text-[13px] text-fg-muted">{/* i18n-new: an empty list */ t('None.')}</p>
        ) : (
          <Table zebra>
            <thead>
              <tr>
                {/* i18n-new: column: a role other roles are members of */}
                <th>{t('Group role')}</th>
                {/* i18n-new: column: who granted a membership */}
                <th>{t('Granted by')}</th>
                {/* i18n-new: membership option: the member may add and remove other members */}
                <th>{t('Admin')}</th>
                {withOptions && (
                  <>
                    {/* i18n-new: membership option: the member uses the group's privileges without switching role */}
                    <th>{t('Inherit')}</th>
                    {/* i18n-new: membership option: the member may switch to the group role */}
                    <th>{t('Set role')}</th>
                  </>
                )}
                <th />
              </tr>
            </thead>
            <tbody>
              {role.memberOf.map((m) => (
                <tr key={`${m.role}\u0001${m.grantor}`} data-group={m.role}>
                  <td>
                    <Link to={accountHref(server, m.role) as never}>{m.role}</Link>
                  </td>
                  <td>{m.grantor ?? ''}</td>
                  <td>{yes(m.admin)}</td>
                  {withOptions && (
                    <>
                      <td>{yes(m.inherit)}</td>
                      <td>{yes(m.set)}</td>
                    </>
                  )}
                  <td>
                    {canMember && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        data-action="revoke"
                        onClick={() => void membership('revoke', m.role, role.name)}
                      >
                        {t('Revoke')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {canMember && candidates.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 text-[13px]" data-testid="membership-form">
            <NativeSelect
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              data-testid="membership-role"
            >
              <option value="" />
              {candidates.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name}
                </option>
              ))}
            </NativeSelect>
            {(['admin', ...(withOptions ? (['inherit', 'set'] as const) : [])] as const).map((o) => (
              // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
              <label key={o} className="flex items-center gap-1">
                <NativeCheckbox
                  checked={options[o]}
                  onChange={(e) => setOptions({ ...options, [o]: e.target.checked })}
                  data-option={o}
                />
                {o === 'admin'
                  ? /* i18n-new: membership option: the member may add and remove other members */ t('Admin')
                  : o === 'inherit'
                    ? /* i18n-new: membership option: the member uses the group's privileges without switching role */ t(
                        'Inherit',
                      )
                    : /* i18n-new: membership option: the member may switch to the group role */ t(
                        'Set role',
                      )}
              </label>
            ))}
            <Button
              size="sm"
              disabled={group === ''}
              data-testid="membership-grant"
              onClick={() =>
                void membership('grant', group, role.name, {
                  admin: options.admin,
                  ...(withOptions ? { inherit: options.inherit, set: options.set } : {}),
                })
              }
            >
              {/* i18n-new: adds a role to a group role */ t('Grant membership')}
            </Button>
          </div>
        )}
      </Section>

      {role.members.length > 0 && (
        <Section
          // i18n-new: heading of the roles that are members of the role shown
          title={t('Members')}
          testId="account-members"
        >
          <Table zebra>
            <tbody>
              {role.members.map((m) => (
                <tr key={`${m.member}\u0001${m.grantor}`} data-member={m.member}>
                  <td>
                    <Link to={accountHref(server, m.member) as never}>{m.member}</Link>
                  </td>
                  <td className="text-[13px] text-fg-muted">
                    {m.admin
                      ? /* i18n-new: membership option: the member may add and remove other members */ t(
                          'Admin',
                        )
                      : ''}
                  </td>
                  <td>
                    {canMember && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        onClick={() => void membership('revoke', role.name, m.member)}
                      >
                        {t('Revoke')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      )}

      {kinds.has('setting') && (
        <Section
          // i18n-new: heading of the server settings that have a value of their own for the role shown
          title={t('Settings stored for this account')}
          testId="account-settings"
        >
          {role.settings.length > 0 && (
            <Table zebra>
              <tbody>
                {role.settings.map((s) => (
                  <tr key={`${s.database ?? ''}\u0001${s.name}`} data-setting={s.name}>
                    <td className="font-mono text-[13px]">{s.name}</td>
                    <td className="font-mono text-[13px]">{s.value}</td>
                    <td className="text-[13px] text-fg-muted">{s.database ?? ''}</td>
                    <td>
                      <Button
                        size="sm"
                        variant="link"
                        data-action="reset"
                        onClick={() =>
                          void run(
                            /* i18n-new: title of the confirmation of putting a setting back to its default; %s is its name */ t(
                              'Reset %s',
                            ).replace('%s', s.name),
                            [
                              {
                                kind: 'setting',
                                role: role.name,
                                ...(s.database !== null && s.database !== undefined
                                  ? { database: s.database }
                                  : {}),
                                name: s.name,
                                value: null,
                              },
                            ],
                          )
                        }
                      >
                        {t('Reset')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <Input
              className="max-w-52 font-mono"
              placeholder={t('Name')}
              value={setting.name}
              onChange={(e) => setSetting({ ...setting, name: e.target.value })}
              data-testid="account-setting-name"
            />
            <Input
              className="max-w-52 font-mono"
              placeholder={t('Value')}
              value={setting.value}
              onChange={(e) => setSetting({ ...setting, value: e.target.value })}
              data-testid="account-setting-value"
            />
            <NativeSelect
              value={setting.database}
              onChange={(e) => setSetting({ ...setting, database: e.target.value })}
              aria-label={t('Database')}
            >
              {/* i18n-new: choice in a list of databases: the setting applies in every database */}
              <option value="">{t('In every database')}</option>
              {(databases.data ?? []).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </NativeSelect>
            <Button
              size="sm"
              disabled={setting.name.trim() === ''}
              data-testid="account-setting-set"
              onClick={() =>
                void run(
                  /* i18n-new: title of the confirmation of changing a setting; %s is its name */ t(
                    'Set %s',
                  ).replace('%s', setting.name),
                  [
                    {
                      kind: 'setting',
                      role: role.name,
                      ...(setting.database !== '' ? { database: setting.database } : {}),
                      name: setting.name.trim(),
                      value: setting.value,
                    },
                  ],
                )
              }
            >
              {t('Save')}
            </Button>
          </div>
        </Section>
      )}

      {kinds.has('database-user') && role.login && !role.readOnly && (
        <DatabaseUsers server={server} login={role.name} databaseNames={databases.data ?? []} />
      )}

      <Section
        // i18n-new: heading of the list of privileges on objects a role was granted
        title={t('Privileges granted to this account')}
        testId="account-grants"
        actions={
          <NativeSelect
            value={database}
            onChange={(e) => setDatabase(e.target.value)}
            aria-label={t('Database')}
            data-testid="account-grants-database"
          >
            {/* i18n-new: choice in a list of databases: the one this session is connected to */}
            <option value="">{t('Current database')}</option>
            {(databases.data ?? []).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </NativeSelect>
        }
      >
        {grants.isPending ? (
          <Loading />
        ) : grants.isError ? (
          <EngineErrorBox error={grants.error} />
        ) : (
          <CellTable
            columns={grants.data.columns}
            rows={grants.data.rows}
            testId="account-grants-table"
            // i18n-new: a role holds no privilege of its own on any object of the database chosen
            empty={t('Nothing was granted to this account in this database.')}
          />
        )}
      </Section>

      {(kinds.has('reassign-owned') || kinds.has('drop-owned')) && !role.predefined && (
        <Section
          // i18n-new: heading of the actions on everything a role owns
          title={t('Objects this account owns')}
          testId="account-owned"
        >
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="text-fg-muted" data-testid="owned-database" data-database={database}>
              {database === ''
                ? // i18n-new: says where "reassign owned" and "drop owned" act while no database is chosen in the list above
                  t('In the database of the connection.')
                : // i18n-new: says where "reassign owned" and "drop owned" act; %s is the database chosen in the list above
                  t('In database %s.').replace('%s', database)}
            </span>
            {kinds.has('reassign-owned') && (
              <>
                <NativeSelect value={owned} onChange={(e) => setOwned(e.target.value)} data-testid="owned-to">
                  <option value="" />
                  {roles
                    .filter((r) => r.name !== role.name && !r.predefined)
                    .map((r) => (
                      <option key={r.name} value={r.name}>
                        {r.name}
                      </option>
                    ))}
                </NativeSelect>
                <Button
                  size="sm"
                  disabled={owned === ''}
                  data-testid="owned-reassign"
                  onClick={() =>
                    void run(
                      // i18n-new: gives everything a role owns in the current database to another role
                      t('Reassign owned objects'),
                      [{ kind: 'reassign-owned', from: [role.name], to: owned }],
                      { database },
                    )
                  }
                >
                  {
                    /* i18n-new: gives everything a role owns in the current database to another role */ t(
                      'Reassign owned objects',
                    )
                  }
                </Button>
              </>
            )}
            {kinds.has('drop-owned') && (
              <Button
                size="sm"
                variant="destructive"
                data-testid="owned-drop"
                onClick={() =>
                  void run(
                    // i18n-new: drops everything a role owns in the current database and revokes what it was granted
                    t('Drop owned objects'),
                    [{ kind: 'drop-owned', roles: [role.name] }],
                    {
                      database,
                      destructive: true,
                      // i18n-new: warning before everything a role owns is dropped; %s is the role
                      warning: t(
                        'Everything %s owns in the current database is dropped, and its privileges there are revoked.',
                      ).replace('%s', role.name),
                    },
                  )
                }
              >
                {/* i18n-new: drops everything a role owns in the current database */ t('Drop owned objects')}
              </Button>
            )}
          </div>
        </Section>
      )}
      {editing && (
        <RoleEditor
          server={server}
          role={role}
          roles={roles}
          onClose={() => setEditing(false)}
          onDone={(name) => {
            if (name !== role.name) void navigate({ to: accountHref(server, name) as never })
          }}
        />
      )}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}

interface DatabaseUser {
  database: string
  user: string
  defaultSchema: string | null
  roles: string[]
}

/**
 * The users a login has in databases (SQL Server: a login is mapped to a user per database), with
 * their default schema and database roles: a user is added or dropped, its default schema changed
 * and its roles granted or revoked, each change shown first.
 */
function DatabaseUsers({
  server,
  login,
  databaseNames,
}: {
  server: number
  login: string
  databaseNames: string[]
}) {
  const q = useQuery({
    queryKey: adminKey(server, 'account', login),
    queryFn: () => adminApi.account(server, login),
  })
  const { dialog, run } = useAccountChange(server)
  const [add, setAdd] = useState({ database: '', schema: '', roles: '' })
  const [schemas, setSchemas] = useState<Record<string, string>>({})
  const [roleOf, setRoleOf] = useState<Record<string, string>>({})
  const users = (q.data?.account?.native.databases ?? []) as DatabaseUser[]
  const mapped = new Set(users.map((u) => u.database))
  const list = (v: string) =>
    v
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '')
  return (
    <Section
      // i18n-new: heading of the users a SQL Server login has in databases
      title={t('Database users')}
      testId="account-database-users"
    >
      {q.isError && <EngineErrorBox error={q.error} />}
      <Table zebra data-testid="database-users">
        <thead>
          <tr>
            <th>{t('Database')}</th>
            <th>{t('User')}</th>
            {/* i18n-new: column: the schema a database user's unqualified names are looked up and created in */}
            <th>{t('Default schema')}</th>
            {/* i18n-new: column: the database roles a user is a member of */}
            <th>{t('Database roles')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users.map((u) => {
            const schema = schemas[u.database] ?? u.defaultSchema ?? ''
            return (
              <tr key={u.database} data-database={u.database}>
                <td>{u.database}</td>
                <td>{u.user}</td>
                <td>
                  <span className="flex items-center gap-1">
                    <Input
                      className="max-w-40"
                      value={schema}
                      onChange={(e) => setSchemas({ ...schemas, [u.database]: e.target.value })}
                      data-testid="database-user-schema"
                    />
                    <Button
                      size="sm"
                      disabled={schema.trim() === '' || schema === (u.defaultSchema ?? '')}
                      onClick={() =>
                        void run(
                          `${/* i18n-new: the schema a database user's unqualified names resolve in */ t('Default schema')}: ${u.user}`,
                          [
                            {
                              kind: 'database-user',
                              action: 'alter',
                              database: u.database,
                              name: u.user,
                              defaultSchema: schema.trim(),
                            },
                          ],
                        )
                      }
                      data-testid="database-user-schema-set"
                    >
                      {t('Go')}
                    </Button>
                  </span>
                </td>
                <td>
                  <span className="flex flex-wrap items-center gap-1">
                    {u.roles.map((r) => (
                      <Mark key={r}>
                        {r}{' '}
                        <button
                          type="button"
                          className="text-error"
                          aria-label={`${t('Revoke')} ${r}`}
                          data-revoke-role={r}
                          onClick={() =>
                            void run(`${t('Revoke')}: ${r}`, [
                              {
                                kind: 'membership',
                                action: 'revoke',
                                role: r,
                                member: u.user,
                                database: u.database,
                              },
                            ])
                          }
                        >
                          ×
                        </button>
                      </Mark>
                    ))}
                    <Input
                      className="max-w-36"
                      value={roleOf[u.database] ?? ''}
                      placeholder="db_datareader"
                      onChange={(e) => setRoleOf({ ...roleOf, [u.database]: e.target.value })}
                      data-testid="database-user-role"
                    />
                    <Button
                      size="sm"
                      disabled={(roleOf[u.database] ?? '').trim() === ''}
                      onClick={() =>
                        void run(`${t('Add')}: ${roleOf[u.database]}`, [
                          {
                            kind: 'membership',
                            action: 'grant',
                            role: (roleOf[u.database] ?? '').trim(),
                            member: u.user,
                            database: u.database,
                          },
                        ])
                      }
                      data-testid="database-user-role-add"
                    >
                      {t('Add')}
                    </Button>
                  </span>
                </td>
                <td>
                  <Button
                    size="sm"
                    variant="link"
                    className="text-error"
                    onClick={() =>
                      void run(
                        `${t('Drop')}: ${u.user}`,
                        [{ kind: 'database-user', action: 'drop', database: u.database, name: u.user }],
                        { destructive: true },
                      )
                    }
                    data-action="drop-user"
                  >
                    {t('Drop')}
                  </Button>
                </td>
              </tr>
            )
          })}
          <tr data-testid="database-user-add">
            <td>
              <NativeSelect
                value={add.database}
                onChange={(e) => setAdd({ ...add, database: e.target.value })}
                data-testid="database-user-database"
              >
                <option value="" />
                {databaseNames
                  .filter((d) => !mapped.has(d))
                  .map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
              </NativeSelect>
            </td>
            <td>{login}</td>
            <td>
              <Input
                className="max-w-40"
                value={add.schema}
                placeholder="dbo"
                onChange={(e) => setAdd({ ...add, schema: e.target.value })}
                data-testid="database-user-new-schema"
              />
            </td>
            <td>
              <Input
                className="max-w-56"
                value={add.roles}
                placeholder="db_datareader, db_datawriter"
                onChange={(e) => setAdd({ ...add, roles: e.target.value })}
                data-testid="database-user-new-roles"
              />
            </td>
            <td>
              <Button
                size="sm"
                variant="primary"
                disabled={add.database === ''}
                onClick={() =>
                  void run(
                    // i18n-new: title of the confirmation of mapping a login to a user of a database; %s is the database
                    t('Add a user in %s').replace('%s', add.database),
                    [
                      {
                        kind: 'database-user',
                        action: 'create',
                        database: add.database,
                        login,
                        ...(add.schema.trim() !== '' ? { defaultSchema: add.schema.trim() } : {}),
                        ...(list(add.roles).length > 0 ? { roles: list(add.roles) } : {}),
                      },
                    ],
                    { done: () => setAdd({ database: '', schema: '', roles: '' }) },
                  )
                }
                data-testid="database-user-create"
              >
                {t('Add')}
              </Button>
            </td>
          </tr>
        </tbody>
      </Table>
      {dialog.previewError !== null && <EngineErrorBox error={dialog.previewError} />}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </Section>
  )
}
