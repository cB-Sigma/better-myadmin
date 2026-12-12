import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button, Loading, NativeCheckbox, NativeSelect, Table } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { type ChangePlan, parsePlan } from '../designer/plan.ts'
import { Section } from '../objects/forms.tsx'
import { type GrantableKind, type GrantableObject, manyChange, sharedPrivileges } from './model.ts'

type Ask = (c: {
  title: string
  destructive?: boolean
  preview: () => Promise<string | { sql: string; plan: ChangePlan }>
  apply: () => Promise<unknown>
}) => Promise<void>

/**
 * A grant (or revoke) of the same privileges to the same roles on many objects of a schema at
 * once: the objects picked from a list, the privileges those that every selected kind has. A kind
 * selected whole is named whole, so the server also covers objects past the list's limit.
 */
export default function ManyGrants({
  db,
  schema,
  accounts,
  ask,
  error,
}: {
  db: ObjectRef
  schema: string
  accounts: string[]
  ask: Ask
  error: unknown
}) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: adminKey(db.server, 'grantable', db, schema),
    queryFn: () => adminApi.grantable(db, schema),
  })
  const kinds: GrantableKind[] = q.data?.kinds ?? []
  const objects: GrantableObject[] = q.data?.objects ?? []
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  const [grantees, setGrantees] = useState<ReadonlySet<string>>(new Set())
  const [privileges, setPrivileges] = useState<ReadonlySet<string>>(new Set())
  const [action, setAction] = useState<'grant' | 'revoke'>('grant')
  const [grantOption, setGrantOption] = useState(false)

  const shown = objects
    .map((o, i) => [o, i] as const)
    .filter(([o]) => filter === '' || o.target.kind === filter)
  const chosenKinds = useMemo(
    () => new Set(objects.filter((_, i) => selected.has(i)).map((o) => o.target.kind)),
    [objects, selected],
  )
  const offered = sharedPrivileges(kinds, chosenKinds)
  const wanted = offered.filter((p) => privileges.has(p))
  const allShown = shown.length > 0 && shown.every(([, i]) => selected.has(i))
  const present = kinds.filter((k) => objects.some((o) => o.target.kind === k.kind))
  const toggle = <T,>(set: ReadonlySet<T>, v: T, on: boolean): ReadonlySet<T> => {
    const next = new Set(set)
    if (on) next.add(v)
    else next.delete(v)
    return next
  }
  const named = [...grantees].map((g) => (g === '\u0000' ? null : g))
  const everyPrivilege = offered.length > 0 && wanted.length === offered.length

  const submit = () => {
    const change = manyChange(
      action,
      schema,
      kinds,
      objects,
      selected,
      everyPrivilege ? 'ALL' : wanted,
      named,
      grantOption && named.some((g) => g !== null),
      q.data?.truncated !== true,
    )
    void ask({
      title:
        action === 'grant'
          ? // i18n-new: title of the confirmation of a grant on many objects of a schema
            t('Grant on many objects')
          : // i18n-new: title of the confirmation of a revoke on many objects of a schema
            t('Revoke on many objects'),
      destructive: action === 'revoke',
      preview: async () => {
        const r = await adminApi.previewAccountChange(db, change)
        return { sql: statementsText(r), plan: parsePlan(r.statements) }
      },
      apply: async () => {
        await adminApi.applyAccountChange(db, change)
        void qc.invalidateQueries({ queryKey: adminKey(db.server) })
        setSelected(new Set())
      },
    })
  }

  return (
    <Section
      // i18n-new: heading of the form that grants privileges on many objects of a schema at once
      title={t('Grant on many objects')}
      testId="many-grants"
    >
      <p className="max-w-3xl text-[13px] text-fg-muted">
        {/* i18n-new: explanation under the heading of the grant on many objects */}
        {t(
          'Grant or revoke the same privileges for the same accounts on many objects of this schema at once, in one transaction. A kind of object selected whole is named whole.',
        )}
      </p>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <EngineErrorBox error={q.error} />
      ) : (
        <div className="space-y-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-3">
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-2">
              {/* i18n-new: filter of the object list of the grant on many objects by kind */ t('Show')}
              <NativeSelect
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                data-testid="many-kind"
              >
                {/* i18n-new: the filter shows objects of every kind */}
                <option value="">{t('Every kind')}</option>
                {present.map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.label}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <span className="text-fg-muted" data-testid="many-count" data-count={selected.size}>
              {/* i18n-new: how many objects of the list are selected; %d is the number */}
              {t('%d selected').replace('%d', String(selected.size))}
            </span>
            {q.data.truncated && (
              <span className="text-warning">
                {/* i18n-new: the object list of the grant on many objects stops at a limit */}
                {t('Only the first objects are listed; select a whole kind to cover the rest.')}
              </span>
            )}
          </div>
          <div className="max-h-80 max-w-3xl overflow-y-auto rounded-(--radius) border border-border">
            <Table zebra data-testid="many-objects">
              <thead>
                <tr>
                  <th className="w-8">
                    <NativeCheckbox
                      checked={allShown}
                      // i18n-new: checkbox that selects every object the list shows
                      aria-label={t('Check all')}
                      onChange={(e) => {
                        const next = new Set(selected)
                        for (const [, i] of shown) {
                          if (e.target.checked) next.add(i)
                          else next.delete(i)
                        }
                        setSelected(next)
                      }}
                      data-testid="many-all"
                    />
                  </th>
                  <th>{t('Name')}</th>
                  <th>{t('Type')}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(([o, i]) => (
                  <tr key={i} data-object={o.name} data-kind={o.target.kind}>
                    <td>
                      <NativeCheckbox
                        checked={selected.has(i)}
                        aria-label={o.name}
                        onChange={(e) => setSelected(toggle(selected, i, e.target.checked))}
                      />
                    </td>
                    <td className="font-mono text-xs">{o.name}</td>
                    <td className="text-fg-muted">{o.type}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <div className="flex flex-wrap items-start gap-6">
            <fieldset className="space-y-1">
              <legend className="font-medium">
                {/* i18n-new: the roles privileges are granted to or revoked from */ t('Accounts')}
              </legend>
              <div className="flex max-h-40 flex-col overflow-y-auto" data-testid="many-grantees">
                {[
                  // i18n-new: the grantee that stands for every account of the server (PostgreSQL's PUBLIC)
                  { value: '\u0000', label: t('Everyone (PUBLIC)') },
                  ...accounts.map((a) => ({ value: a, label: a })),
                ].map((g) => (
                  // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                  <label key={g.value} className="flex items-center gap-1">
                    <NativeCheckbox
                      checked={grantees.has(g.value)}
                      onChange={(e) => setGrantees(toggle(grantees, g.value, e.target.checked))}
                      data-grantee={g.value === '\u0000' ? 'PUBLIC' : g.value}
                    />
                    {g.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="max-w-md space-y-1">
              <legend className="font-medium">{t('Privileges')}</legend>
              {chosenKinds.size === 0 ? (
                <p className="text-fg-muted">
                  {/* i18n-new: the privileges of the grant on many objects are offered once objects are selected */}
                  {t('Select objects first.')}
                </p>
              ) : (
                <>
                  <span className="flex flex-wrap gap-x-3" data-testid="many-privileges">
                    {offered.map((p) => (
                      // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                      <label key={p} className="flex items-center gap-1 font-mono text-xs">
                        <NativeCheckbox
                          checked={privileges.has(p)}
                          onChange={(e) => setPrivileges(toggle(privileges, p, e.target.checked))}
                          data-privilege={p}
                        />
                        {p}
                      </label>
                    ))}
                  </span>
                  <p className="text-xs text-fg-muted" data-testid="many-privileges-why">
                    {/* i18n-new: why the grant on many objects offers fewer privileges than one object has */}
                    {t('Only the privileges that every selected kind of object has are offered:')}{' '}
                    {kinds
                      .filter((k) => chosenKinds.has(k.kind))
                      .map((k) => `${k.label}: ${k.privileges.join(', ')}`)
                      .join(' · ')}
                  </p>
                  {offered.length === 0 && (
                    <p className="text-warning">
                      {/* i18n-new: the kinds of object selected for a grant on many objects share no privilege */}
                      {t('The selected kinds of object have no privilege in common: select fewer kinds.')}
                    </p>
                  )}
                </>
              )}
            </fieldset>
            <fieldset className="space-y-1">
              {/* i18n-new: whether privileges are granted or revoked by the grant on many objects */}
              <legend className="font-medium">{t('Action')}</legend>
              <NativeSelect
                value={action}
                onChange={(e) => setAction(e.target.value as 'grant' | 'revoke')}
                data-testid="many-action"
              >
                <option value="grant">{t('Grant')}</option>
                <option value="revoke">{t('Revoke')}</option>
              </NativeSelect>
              {action === 'grant' && (
                // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                <label className="flex items-center gap-1">
                  <NativeCheckbox
                    checked={grantOption}
                    onChange={(e) => setGrantOption(e.target.checked)}
                    data-testid="many-grant-option"
                  />
                  {/* i18n-new: the grantee may grant the privilege on to others */ t('With grant option')}
                </label>
              )}
            </fieldset>
          </div>
          <Button
            variant="primary"
            disabled={selected.size === 0 || grantees.size === 0 || wanted.length === 0}
            onClick={submit}
            data-testid="many-preview"
          >
            {t('Preview SQL')}
          </Button>
          {error !== null && <EngineErrorBox error={error} />}
        </div>
      )}
    </Section>
  )
}
