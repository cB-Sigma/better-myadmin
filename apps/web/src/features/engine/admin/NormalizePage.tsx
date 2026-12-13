import type { EngineNormalizeRequest } from '@bettermyadmin/contracts'
import { type ObjectRef, refKey, refLeaf } from '@bettermyadmin/engine-api'
import { Button, Input, Loading, MessageBox, NativeCheckbox, PageHeader } from '@bettermyadmin/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { adminApi, statementsText } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { Section } from '../objects/forms.tsx'

type Step = EngineNormalizeRequest['step']

/**
 * The normalization wizard of a table on an engine with the normalization port
 * (capability `structure.normalize`): 1NF moves a repeating group to a table of its own, 2NF
 * moves the fields a part of the primary key decides (found from the records), 3NF moves the
 * fields another field decides. Each step shows its statements before it runs, all or nothing.
 * pma: resources/templates/table/normalization/normalization.twig, resources/js/normalization.ts
 */
export default function NormalizePage({ table }: { table: ObjectRef }) {
  const key = ['engine-normalize', refKey(table)]
  const facts = useQuery({
    queryKey: [...key, 'facts'],
    queryFn: async () => ({
      d: await engineApi.describe(table),
      primaryKey: (await adminApi.normalizeFacts(table)).primaryKey,
    }),
  })
  const name = refLeaf(table)?.name ?? ''
  if (facts.isPending) return <Loading />
  if (facts.isError) return <EngineErrorBox error={facts.error} />
  const fields = facts.data.d.fields.map((f) => f.path.join('.'))
  const pk = facts.data.primaryKey
  const nonKey = fields.filter((f) => !pk.includes(f))
  return (
    <div className="space-y-5" data-testid="engine-normalize">
      <PageHeader>{t('Improve table structure (Normalization):')}</PageHeader>
      <p className="text-[13px]" data-testid="norm-table">
        <strong>{name}</strong> ({fields.join(', ')}){' '}
        <span data-testid="norm-key">{pk.length > 0 ? `PRIMARY KEY (${pk.join(', ')})` : ''}</span>
      </p>
      <Section title={t('First step of normalization (1NF)')} testId="norm-1nf">
        <FirstForm table={table} name={name} pk={pk} candidates={nonKey} />
      </Section>
      <Section title={t('Second step of normalization (2NF)')} testId="norm-2nf">
        <SecondForm table={table} name={name} pk={pk} />
      </Section>
      <Section title={t('Third step of normalization (3NF)')} testId="norm-3nf">
        <ThirdForm table={table} name={name} candidates={nonKey} />
      </Section>
    </div>
  )
}

function Picks({
  names,
  value,
  onChange,
  testId,
}: { names: readonly string[]; value: readonly string[]; onChange: (v: string[]) => void; testId: string }) {
  return (
    <span className="flex flex-wrap gap-3" data-testid={testId}>
      {names.map((n) => (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label key={n} className="flex items-center gap-1 text-[13px]">
          <NativeCheckbox
            value={n}
            checked={value.includes(n)}
            onChange={(e) => onChange(e.target.checked ? [...value, n] : value.filter((x) => x !== n))}
          />
          {n}
        </label>
      ))}
    </span>
  )
}

function TextField({
  label,
  value,
  onChange,
  testId,
}: { label: string; value: string; onChange: (v: string) => void; testId: string }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
    <label className="flex items-center gap-2 text-[13px]">
      {label}
      <Input className="w-56" value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId} />
    </label>
  )
}

/** The statements of a step, then the step itself. */
function StepRunner({ table, step, testId }: { table: ObjectRef; step: Step | null; testId: string }) {
  const qc = useQueryClient()
  const scope = useServerScope(table.server)
  const [shown, setShown] = useState<string | null>(null)
  const preview = useMutation({
    mutationFn: (s: Step) => adminApi.normalize(false, table, s),
    onSuccess: (r) => setShown(statementsText(r)),
  })
  const run = useMutation({
    mutationFn: (s: Step) => adminApi.normalize(true, table, s),
    onSuccess: async () => {
      setShown(null)
      await qc.invalidateQueries({ queryKey: ['engine-normalize', refKey(table)] })
      await qc.invalidateQueries({ queryKey: qk.engineDescription(table) })
      await qc.invalidateQueries({ queryKey: qk.engineContainer(table) })
    },
  })
  return (
    <div className="space-y-2" data-testid={testId}>
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={step === null || preview.isPending}
          onClick={() => step !== null && preview.mutate(step)}
          data-testid={`${testId}-preview`}
        >
          {t('Preview SQL')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={step === null || run.isPending}
          onClick={() => {
            if (step !== null) run.mutate(step)
          }}
          data-testid={`${testId}-apply`}
        >
          {t('Go')}
        </Button>
      </div>
      {shown !== null && (
        <EngineCode
          text={shown}
          editor={editorLanguageOf(scope.data)}
          className="rounded-(--radius) border border-border bg-bg-subtle p-2"
        />
      )}
      {preview.isError && <EngineErrorBox error={preview.error} />}
      {run.isError && <EngineErrorBox error={run.error} />}
      {run.isSuccess && (
        <MessageBox type="success">
          <span data-testid={`${testId}-done`}>{t('Done')}</span>
          <EngineCode
            text={statementsText(run.data)}
            editor={editorLanguageOf(scope.data)}
            className="mt-1"
          />
        </MessageBox>
      )}
    </div>
  )
}

function FirstForm({
  table,
  name,
  pk,
  candidates,
}: { table: ObjectRef; name: string; pk: string[]; candidates: string[] }) {
  const [group, setGroup] = useState<string[]>([])
  const [target, setTarget] = useState(`${name}_group`)
  const [field, setField] = useState('')
  const step: Step | null =
    group.length > 0 && target !== '' && field !== ''
      ? { kind: 'move-group', key: pk, group, target, field }
      : null
  return (
    <div className="space-y-2">
      <p className="text-[13px] font-medium">{t('Move repeating groups')}</p>
      <p className="text-[13px] text-fg-muted">
        {t(
          'Do you have a group of two or more columns that are closely related and are all repeating the same attribute? For example, a table that holds data on books might have columns such as book_id, author1, author2, author3 and so on which form a repeating group. In this case a new table (book_id, author) should be created.',
        )}
      </p>
      <Picks names={candidates} value={group} onChange={setGroup} testId="norm-group" />
      <div className="flex flex-wrap gap-3">
        <TextField
          label={t('New table name')}
          value={target}
          onChange={setTarget}
          testId="norm-group-table"
        />
        <TextField label={t('New column name')} value={field} onChange={setField} testId="norm-group-field" />
      </div>
      <StepRunner table={table} step={step} testId="norm-group-run" />
    </div>
  )
}

function SecondForm({ table, name, pk }: { table: ObjectRef; name: string; pk: string[] }) {
  const deps = useQuery({
    queryKey: ['engine-normalize', refKey(table), 'dependencies'],
    queryFn: () => adminApi.normalizeDependencies(table),
    enabled: false,
  })
  const [names, setNames] = useState<Record<string, string>>({})
  if (pk.length < 2)
    return (
      <p className="text-[13px]" data-testid="norm-2nf-none">
        {t('No partial dependencies possible as the primary key ( %1$s ) has just one column.').replace(
          '%1$s',
          pk.join(', '),
        )}
      </p>
    )
  return (
    <div className="space-y-2">
      <Button size="sm" onClick={() => void deps.refetch()} data-testid="norm-find">
        {t('Find partial dependencies')}
      </Button>
      {deps.isError && <EngineErrorBox error={deps.error} />}
      {deps.data?.dependencies.length === 0 && (
        <p className="text-[13px]" data-testid="norm-2nf-found-none">
          {/* i18n-new: no field depends on a part of the primary key (normalization, 2NF) */}
          {t('No column depends on a part of the primary key.')}
        </p>
      )}
      {deps.data?.dependencies.map((d) => {
        const k = d.determinant.join(', ')
        const target = names[k] ?? `${name}_${d.determinant.join('_')}`
        return (
          <div key={k} className="space-y-1 rounded border border-border p-2" data-dependency={k}>
            <p className="text-[13px]">
              <strong>{k}</strong> → {d.dependents.join(', ')}
            </p>
            <TextField
              label={t('New table name')}
              value={target}
              onChange={(v) => setNames((n) => ({ ...n, [k]: v }))}
              testId="norm-split-table"
            />
            <StepRunner
              table={table}
              step={{ kind: 'split', key: d.determinant, dependents: d.dependents, target }}
              testId="norm-split-run"
            />
          </div>
        )
      })}
    </div>
  )
}

function ThirdForm({ table, name, candidates }: { table: ObjectRef; name: string; candidates: string[] }) {
  const [key, setKey] = useState<string[]>([])
  const [dependents, setDependents] = useState<string[]>([])
  const [target, setTarget] = useState(`${name}_lookup`)
  const step: Step | null =
    key.length > 0 && dependents.length > 0 && target !== ''
      ? { kind: 'split', key, dependents: dependents.filter((d) => !key.includes(d)), target }
      : null
  return (
    <div className="space-y-2">
      <p className="text-[13px] text-fg-muted">
        {/* i18n-new: how to use the 3NF step of the normalization wizard */}
        {t('Check the columns that decide others, then the columns they decide: these move to a new table.')}
      </p>
      <Picks names={candidates} value={key} onChange={setKey} testId="norm-3nf-key" />
      <Picks
        names={candidates.filter((c) => !key.includes(c))}
        value={dependents}
        onChange={setDependents}
        testId="norm-3nf-dependents"
      />
      <TextField label={t('New table name')} value={target} onChange={setTarget} testId="norm-3nf-table" />
      <StepRunner table={table} step={step} testId="norm-3nf-run" />
    </div>
  )
}
