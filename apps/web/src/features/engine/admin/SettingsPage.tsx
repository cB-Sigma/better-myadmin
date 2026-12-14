import { type ObjectRef, refKey } from '@bettermyadmin/engine-api'
import type { SettingRow } from '@bettermyadmin/engine-api/server'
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
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { type SettingScopeValue, adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { ChangeDialog, Mark, Pills, useChangeDialog } from '../objects/forms.tsx'

/** What an engine may say about a setting beyond the port's fields; every one optional. */
export type RichSetting = SettingRow & {
  unit?: string | null
  category?: string | null
  context?: string | null
  type?: string | null
  source?: string | null
  min?: string | null
  max?: string | null
  enumValues?: string[] | null
  bootValue?: string | null
  resetValue?: string | null
  pendingRestart?: boolean
  needsRestart?: boolean
}

export interface SettingFilter {
  text: string
  category: string
  changed: boolean
  pending: boolean
}

/** The settings a filter keeps: the text is looked for in the name and the description. */
export function filterSettings(rows: readonly RichSetting[], f: SettingFilter): RichSetting[] {
  const needle = f.text.trim().toLowerCase()
  return rows.filter((r) => {
    if (
      needle !== '' &&
      !r.name.toLowerCase().includes(needle) &&
      !(r.description ?? '').toLowerCase().includes(needle)
    )
      return false
    if (f.category !== '' && (r.category ?? '') !== f.category) return false
    if (f.changed && (r.source === undefined || r.source === null || r.source === 'default')) return false
    if (f.pending && r.pendingRestart !== true) return false
    return true
  })
}

/** The categories of the settings, sorted; empty when the engine names none. */
export function settingCategories(rows: readonly RichSetting[]): string[] {
  return [...new Set(rows.map((r) => r.category ?? '').filter((c) => c !== ''))].sort((a, b) =>
    a.localeCompare(b),
  )
}

const scopeLabel = (level: 'system' | 'stored', database: boolean): string =>
  level === 'system'
    ? database
      ? // i18n-new: where a setting's value is written: the database itself (a SQLite file's PRAGMA)
        t('The database')
      : // i18n-new: where a setting's value is written: the configuration of the whole server
        t('The server configuration')
    : // i18n-new: where a setting's value is written: stored for a database and/or a user, applied when they connect
      t('Stored for a database or an account')

/**
 * The settings of the server: searched and filtered by category, each with where its value takes
 * effect; a value is set or reset in a scope after its statement was shown. The values stored per
 * database and account are a part of their own.
 */
export default function SettingsPage({ server, database }: { server: number; database?: ObjectRef }) {
  const root = useMemo(() => database ?? { server, path: [] }, [server, database])
  // the settings of one database (an engine whose settings live in each database): its own keys
  const at = database === undefined ? null : refKey(database)
  const qc = useQueryClient()
  const [part, setPart] = useState<'all' | 'stored'>('all')
  const [filter, setFilter] = useState<SettingFilter>({
    text: '',
    category: '',
    changed: false,
    pending: false,
  })
  const [editing, setEditing] = useState<RichSetting | null>(null)
  const [error, setError] = useState<unknown>(null)
  const dialog = useChangeDialog()
  const q = useQuery({ queryKey: adminKey(server, 'settings', at), queryFn: () => adminApi.settings(root) })
  const stored = useQuery({
    queryKey: adminKey(server, 'settings-stored'),
    queryFn: () => adminApi.storedSettings(server),
    enabled: part === 'stored',
  })
  const rows = (q.data?.settings ?? []) as RichSetting[]
  const shown = useMemo(() => filterSettings(rows, filter), [rows, filter])
  const categories = useMemo(() => settingCategories(rows), [rows])
  const scopes = q.data?.scopes ?? []
  const pending = rows.filter((r) => r.pendingRestart === true).length
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: adminKey(server, 'settings', at) })
    void qc.invalidateQueries({ queryKey: adminKey(server, 'settings-stored') })
  }

  const change = (name: string, value: string | null, scope?: SettingScopeValue) =>
    dialog.ask({
      title:
        value === null
          ? // i18n-new: title of the confirmation of putting a server setting back to its default; %s is its name
            t('Reset %s').replace('%s', name)
          : // i18n-new: title of the confirmation of changing a server setting; %s is its name
            t('Set %s').replace('%s', name),
      preview: async () =>
        statementsText(
          await adminApi.previewSetting(root, { name, value, ...(scope !== undefined ? { scope } : {}) }),
        ),
      apply: async () => {
        await adminApi.applySetting(root, { name, value, ...(scope !== undefined ? { scope } : {}) })
        // i18n-new: a server setting was changed
        showMessage(t('The setting was changed.'), null, 'success')
        setEditing(null)
        refresh()
      },
    })

  const reload = async () => {
    setError(null)
    try {
      await adminApi.reloadSettings(server)
      // i18n-new: the server was told to read its configuration files again
      showMessage(t('The server read its configuration again.'), null, 'success')
      refresh()
    } catch (e) {
      setError(e)
    }
  }

  return (
    <div className="space-y-3" data-testid="engine-settings">
      <PageHeader>
        <PmaIcon name="s_vars" /> {/* i18n-new: heading of the page of the server's settings */}
        {t('Configuration')}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3">
        {database === undefined && (
          <Pills
            testId="settings-parts"
            value={part}
            onChange={setPart}
            items={[
              // i18n-new: every setting of the server
              { key: 'all' as const, label: t('All settings') },
              // i18n-new: values of settings kept for one database and/or one user
              { key: 'stored' as const, label: t('Per database and account') },
            ]}
          />
        )}
        {pending > 0 && (
          <Mark tone="warn">
            {/* i18n-new: %d settings were changed but only take effect when the server restarts */}
            {t('%d waiting for a restart').replace('%d', String(pending))}
          </Mark>
        )}
        {q.data?.canReload === true && (
          <Button size="sm" className="ms-auto" onClick={() => void reload()} data-testid="settings-reload">
            {/* i18n-new: makes the server read its configuration files again */}
            {t('Reload configuration')}
          </Button>
        )}
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {dialog.previewError !== null && editing === null && <EngineErrorBox error={dialog.previewError} />}
      {part === 'all' && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            <Input
              className="max-w-64"
              placeholder={t('Containing the word:')}
              value={filter.text}
              onChange={(e) => setFilter({ ...filter, text: e.target.value })}
              data-testid="settings-filter"
            />
            {categories.length > 0 && (
              <NativeSelect
                className="max-w-80"
                value={filter.category}
                onChange={(e) => setFilter({ ...filter, category: e.target.value })}
                data-testid="settings-category"
                // i18n-new: label of the list of setting categories
                aria-label={t('Category')}
              >
                {/* i18n-new: no category chosen: every one is shown */}
                <option value="">{t('All categories')}</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            )}
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              <NativeCheckbox
                checked={filter.changed}
                onChange={(e) => setFilter({ ...filter, changed: e.target.checked })}
                data-testid="settings-changed"
              />
              {/* i18n-new: filter: only settings whose value is not the built-in default */}
              {t('Changed from the default')}
            </label>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              <NativeCheckbox
                checked={filter.pending}
                onChange={(e) => setFilter({ ...filter, pending: e.target.checked })}
              />
              {/* i18n-new: filter: only settings whose new value waits for a server restart */}
              {t('Waiting for a restart')}
            </label>
            <span className="text-fg-muted" data-testid="settings-count">
              {shown.length} / {rows.length}
            </span>
          </div>
          {q.isPending ? (
            <Loading />
          ) : q.isError ? (
            <EngineErrorBox error={q.error} />
          ) : (
            <Table zebra data-testid="settings-table" className="w-full">
              <thead>
                <tr>
                  <th>{t('Name')}</th>
                  <th>{t('Value')}</th>
                  <th />
                  {scopes.length > 0 && <th />}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.name} data-setting={r.name}>
                    <td className="align-top">
                      <span className="font-mono text-[13px]">{r.name}</span>
                      {r.description !== undefined && (
                        <div className="max-w-[44rem] text-xs text-fg-muted">{r.description}</div>
                      )}
                    </td>
                    <td className="max-w-[22rem] align-top font-mono text-[13px] break-words" data-value>
                      {r.value ?? <i className="text-fg-muted">NULL</i>}
                      {r.unit !== undefined && r.unit !== null && r.value !== null && (
                        <span className="text-fg-muted"> {r.unit}</span>
                      )}
                    </td>
                    <td className="space-x-1 align-top whitespace-nowrap">
                      {r.context !== undefined && r.context !== null && (
                        // i18n-new: tooltip of the label that says when a changed setting takes effect
                        <Mark title={t('When a change takes effect')}>{r.context}</Mark>
                      )}
                      {r.source !== undefined && r.source !== null && r.source !== 'default' && (
                        // i18n-new: tooltip of the label that says where a setting's value comes from
                        <Mark tone="good" title={t('Where the value comes from')}>
                          {r.source}
                        </Mark>
                      )}
                      {r.pendingRestart === true && (
                        <Mark tone="warn">
                          {/* i18n-new: the setting's new value only takes effect when the server restarts */}
                          {t('restart pending')}
                        </Mark>
                      )}
                    </td>
                    {scopes.length > 0 && (
                      <td className="align-top whitespace-nowrap">
                        {r.editable && (
                          <Button size="sm" variant="link" onClick={() => setEditing(r)} data-action="edit">
                            {t('Edit')}
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </>
      )}
      {part === 'stored' &&
        (stored.isPending ? (
          <Loading />
        ) : stored.isError ? (
          <EngineErrorBox error={stored.error} />
        ) : stored.data.stored.length === 0 ? (
          // i18n-new: no setting has a value kept for one database or one user
          <p className="text-[13px] text-fg-muted">
            {
              /* i18n-new: the list of settings stored per database and account is empty */ t(
                'No setting is stored for a database or an account.',
              )
            }
          </p>
        ) : (
          <Table zebra data-testid="settings-stored">
            <thead>
              <tr>
                <th>{t('Database')}</th>
                {/* i18n-new: column: the user or role a stored setting applies to */}
                <th>{t('Account')}</th>
                <th>{t('Name')}</th>
                <th>{t('Value')}</th>
                {scopes.includes('stored') && <th />}
              </tr>
            </thead>
            <tbody>
              {stored.data.stored.map((s) => (
                <tr key={`${s.database}\u0001${s.account}\u0001${s.name}`} data-stored={s.name}>
                  {/* i18n-new: a stored setting applies to every database, or to every account */}
                  <td>{s.database ?? <i className="text-fg-muted">{t('every one')}</i>}</td>
                  <td>
                    {s.account ?? (
                      <i className="text-fg-muted">
                        {
                          /* i18n-new: a default privilege that applies in every schema, or a stored setting for every database or account */ t(
                            'every one',
                          )
                        }
                      </i>
                    )}
                  </td>
                  <td className="font-mono text-[13px]">{s.name}</td>
                  <td className="font-mono text-[13px]">{s.value}</td>
                  {scopes.includes('stored') && (
                    <td>
                      <Button
                        size="sm"
                        variant="link"
                        data-action="reset"
                        onClick={() =>
                          void change(s.name, null, {
                            level: 'stored',
                            database: s.database,
                            account: s.account,
                          })
                        }
                      >
                        {t('Reset')}
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        ))}
      {editing !== null && (
        <SettingEditor
          key={editing.name}
          setting={editing}
          scopes={scopes}
          ofDatabase={database !== undefined}
          error={dialog.previewError}
          onClose={() => {
            setEditing(null)
            dialog.clearError()
          }}
          onChange={(value, scope) => void change(editing.name, value, scope)}
          hidden={dialog.change !== null}
        />
      )}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}

function SettingEditor({
  setting,
  scopes,
  error,
  onClose,
  onChange,
  hidden,
  ofDatabase,
}: {
  setting: RichSetting
  scopes: readonly ('system' | 'stored')[]
  /** A setting of one database: written to it, with no default to go back to. */
  ofDatabase: boolean
  error: unknown
  onClose: () => void
  onChange: (value: string | null, scope: SettingScopeValue) => void
  /** The confirmation is open above this. */
  hidden: boolean
}) {
  const [value, setValue] = useState(setting.value ?? '')
  const [level, setLevel] = useState<'system' | 'stored'>(scopes[0] ?? 'system')
  const [database, setDatabase] = useState('')
  const [account, setAccount] = useState('')
  const scope = (): SettingScopeValue =>
    level === 'system'
      ? { level: 'system' }
      : {
          level: 'stored',
          database: database === '' ? null : database,
          account: account === '' ? null : account,
        }
  const choices = setting.enumValues ?? (setting.type === 'bool' ? ['on', 'off'] : null)
  return (
    <Modal
      open={!hidden}
      onClose={onClose}
      title={setting.name}
      closeLabel={t('Close')}
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          {!ofDatabase && (
            <Button onClick={() => onChange(null, scope())} data-testid="setting-reset">
              {t('Reset')}
            </Button>
          )}
          <Button variant="primary" onClick={() => onChange(value, scope())} data-testid="setting-set">
            {t('Save')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="setting-editor">
        {setting.description !== undefined && <p className="text-fg-muted">{setting.description}</p>}
        <Table className="[&_td]:border-0 [&_th]:border-0">
          <tbody>
            <tr>
              <th scope="row" className="font-normal">
                {t('Value')}
              </th>
              <td>
                {choices !== null ? (
                  <NativeSelect
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    data-testid="setting-value"
                  >
                    {!choices.includes(value) && <option value={value}>{value}</option>}
                    {choices.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <Input
                    className="max-w-72 font-mono"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    data-testid="setting-value"
                  />
                )}
                {setting.unit !== undefined && setting.unit !== null && (
                  <span className="ms-1 text-fg-muted">{setting.unit}</span>
                )}
                {(setting.min ?? null) !== null && (setting.max ?? null) !== null && (
                  <div className="text-xs text-fg-muted">
                    {setting.min} … {setting.max}
                  </div>
                )}
              </td>
            </tr>
            {setting.resetValue !== undefined && (
              <tr>
                <th scope="row" className="font-normal">
                  {t('Default')}
                </th>
                <td className="font-mono">{setting.bootValue ?? setting.resetValue ?? ''}</td>
              </tr>
            )}
            <tr>
              <th scope="row" className="font-normal">
                {/* i18n-new: label of the choice where a setting's value is written */}
                {t('Apply to')}
              </th>
              <td className="space-y-1">
                <NativeSelect
                  value={level}
                  onChange={(e) => setLevel(e.target.value as 'system' | 'stored')}
                  data-testid="setting-scope"
                >
                  {scopes.map((s) => (
                    <option key={s} value={s}>
                      {scopeLabel(s, ofDatabase)}
                    </option>
                  ))}
                </NativeSelect>
                {level === 'stored' && (
                  <div className="flex flex-wrap gap-2">
                    <Input
                      className="max-w-44"
                      // i18n-new: placeholder: leave empty for every database
                      placeholder={t('Database (empty: all)')}
                      value={database}
                      onChange={(e) => setDatabase(e.target.value)}
                      data-testid="setting-database"
                    />
                    <Input
                      className="max-w-44"
                      // i18n-new: placeholder: leave empty for every user or role
                      placeholder={t('Account (empty: all)')}
                      value={account}
                      onChange={(e) => setAccount(e.target.value)}
                      data-testid="setting-account"
                    />
                  </div>
                )}
              </td>
            </tr>
          </tbody>
        </Table>
        {setting.needsRestart === true && level === 'system' && (
          <p>
            <Mark tone="warn">
              {/* i18n-new: a change of this setting only takes effect after the server is restarted */}
              {t('Takes effect after a server restart')}
            </Mark>
          </p>
        )}
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}
