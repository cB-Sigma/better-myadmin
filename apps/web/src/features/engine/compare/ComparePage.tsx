import type { EngineCompareResponse } from '@bettermyadmin/contracts'
import { type ObjectRef, refKey } from '@bettermyadmin/engine-api'
import {
  Button,
  Loading,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../../lib/api.ts'
import { adminKey } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { engineInfoOf } from '../../../lib/engine/caps.ts'
import { gapsApi } from '../../../lib/engine/gaps.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { sqlDraft } from '../admin/sql-draft.ts'
import { EngineErrorBox } from '../common.tsx'
import { ClassMarks, PlanView } from '../designer/PlanView.tsx'
import { classSummary } from '../designer/plan.ts'
import { Mark, PropertyForm, type Values, cleanValues, defaultValues } from '../objects/forms.tsx'
import { compareGroups, keptDestroys, scriptOf } from './model.ts'

const nameOf = (ref: ObjectRef, kind: string): string => ref.path.find((p) => p.kind === kind)?.name ?? ''

/** The names of the children of one kind below a parent (the databases of a server, the schemas of a database). */
function useNames(parent: ObjectRef | null, kind: string) {
  return useQuery({
    queryKey: adminKey(parent?.server ?? 0, 'compare-names', parent === null ? '' : refKey(parent), kind),
    queryFn: async () =>
      (await engineApi.treeChildren(parent as ObjectRef, { kinds: [kind], limit: 500 })).nodes
        .filter((n) => n.kind === kind)
        .map((n) => n.ref.path.at(-1)?.name ?? ''),
    enabled: parent !== null,
    staleTime: 60_000,
  })
}

const changeLabel = (change: 'create' | 'alter' | 'drop' | null): string => {
  switch (change) {
    case 'create':
      // i18n-new: schema comparison: the object is missing on the target and would be created
      return t('Missing here')
    case 'alter':
      // i18n-new: schema comparison: the object differs between the two sides
      return t('Different')
    case 'drop':
      // i18n-new: schema comparison: the object exists only on the target and would be dropped
      return t('Only here')
    default:
      return ''
  }
}

/**
 * Compares the database or schema of the page (the target) with another one (the source) and shows
 * the statements that would make the target hold what the source holds. Nothing is run from here:
 * the statements a person keeps are copied, downloaded or handed to the query page of the target.
 */
export default function ComparePage({ target }: { target: ObjectRef }) {
  const server = target.server
  const scope = useServerScope(server)
  const navigate = useNavigate()
  const schemaLevel = target.path.some((p) => p.kind === 'schema')
  const auth = useQuery({ queryKey: qk.auth, queryFn: api.authState })
  const engine = engineInfoOf(scope.data).engine
  const servers = useMemo(
    () => (auth.data?.servers ?? []).filter((s) => s.engine?.id === engine),
    [auth.data, engine],
  )

  const [sourceServer, setSourceServer] = useState(server)
  const [database, setDatabase] = useState('')
  const [schema, setSchema] = useState('')
  const databases = useNames(
    useMemo(() => ({ server: sourceServer, path: [] }), [sourceServer]),
    'database',
  )
  const schemas = useNames(
    useMemo(
      () =>
        schemaLevel && database !== ''
          ? { server: sourceServer, path: [{ kind: 'database', name: database }] }
          : null,
      [schemaLevel, database, sourceServer],
    ),
    'schema',
  )
  const options = useQuery({
    queryKey: adminKey(server, 'compare-options'),
    queryFn: () => gapsApi.compareOptions(server),
    staleTime: 300_000,
  })
  const [values, setValues] = useState<Values | null>(null)
  useEffect(() => {
    if (options.data !== undefined && values === null) setValues(defaultValues(options.data))
  }, [options.data, values])

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [result, setResult] = useState<EngineCompareResponse | null>(null)
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set())

  const source: ObjectRef | null =
    database === '' || (schemaLevel && schema === '')
      ? null
      : {
          server: sourceServer,
          path: [
            { kind: 'database', name: database },
            ...(schemaLevel ? [{ kind: 'schema', name: schema }] : []),
          ],
        }
  const same = source !== null && refKey(source) === refKey(target)

  const run = async () => {
    if (source === null || same) return
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const got = await gapsApi.compare(target, source, cleanValues(options.data ?? [], values ?? {}))
      setResult(got)
      // a statement that loses data is left out until a person ticks its object
      setKept(
        new Set(
          compareGroups(got)
            .filter(
              (g) => g.plan.steps.length > 0 && !g.plan.steps.some((s) => s.classes.includes('destructive')),
            )
            .map((g) => g.object),
        ),
      )
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const groups = useMemo(() => (result === null ? [] : compareGroups(result)), [result])
  const script = result === null ? '' : scriptOf(result, kept)
  const destroys = result !== null && keptDestroys(result, kept)
  const [understood, setUnderstood] = useState(false)
  const blocked = script === '' || (destroys && !understood)
  const toggle = (object: string, on: boolean) => {
    const next = new Set(kept)
    if (on) next.add(object)
    else next.delete(object)
    setKept(next)
    setUnderstood(false)
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${script}\n`], { type: 'application/sql;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `compare-${target.path
      .map((p) => p.name)
      .join('.')
      .replace(/[^\w.-]+/g, '_')}.sql`
    a.click()
    URL.revokeObjectURL(url)
  }
  const targetName = target.path.map((p) => p.name).join('.')

  return (
    <div className="space-y-3" data-testid="engine-compare">
      <PageHeader>
        {/* i18n-new: title of the page that compares two databases or two schemas */}
        <PmaIcon name="b_tblanalyse" /> {t('Compare')}
      </PageHeader>
      <p className="max-w-3xl text-[13px] text-fg-muted">
        {/* i18n-new: explanation of the schema comparison page; %s is the database or schema of the page */}
        {t(
          'Shows what would have to run here, in %s, for it to hold the same objects as the other side. Nothing is run from this page.',
        ).replace('%s', targetName)}
      </p>
      <div className="flex flex-wrap items-end gap-3 text-[13px]">
        {servers.length > 1 && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex flex-col gap-1">
            {t('Server')}
            <NativeSelect
              value={String(sourceServer)}
              onChange={(e) => {
                setSourceServer(Number(e.target.value))
                setDatabase('')
                setSchema('')
              }}
              data-testid="compare-server"
            >
              {servers.map((s) => (
                <option key={s.index} value={s.index}>
                  {s.label}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-1">
          {/* i18n-new: schema comparison: the database to compare with */}
          {t('Compare with database')}
          <NativeSelect
            value={database}
            onChange={(e) => {
              setDatabase(e.target.value)
              setSchema('')
            }}
            data-testid="compare-database"
          >
            <option value="" />
            {(databases.data ?? []).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </NativeSelect>
        </label>
        {schemaLevel && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex flex-col gap-1">
            {/* i18n-new: schema comparison: the schema to compare with */}
            {t('Schema')}
            <NativeSelect
              value={schema}
              onChange={(e) => setSchema(e.target.value)}
              disabled={database === ''}
              data-testid="compare-schema"
            >
              <option value="" />
              {(schemas.data ?? []).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <Button
          variant="primary"
          disabled={busy || source === null || same}
          onClick={() => void run()}
          data-testid="compare-go"
        >
          {/* i18n-new: schema comparison: the button that compares the two sides */}
          {t('Compare')}
        </Button>
      </div>
      {databases.isError && <EngineErrorBox error={databases.error} />}
      {same && (
        // i18n-new: schema comparison: both sides are the same database or schema
        <p className="text-[13px] text-fg-muted">{t('Both sides are the same: choose another one.')}</p>
      )}
      {options.data !== undefined && options.data.length > 0 && values !== null && (
        <details className="text-[13px]">
          <summary className="cursor-pointer">{t('Options')}</summary>
          <div className="mt-2">
            <PropertyForm specs={options.data} values={values} onChange={setValues} disabled={busy} />
          </div>
        </details>
      )}
      {busy && <Loading />}
      {error !== null && <EngineErrorBox error={error} />}
      {result !== null && (
        <div className="space-y-3" data-testid="compare-result">
          {groups.length === 0 && result.refused.length === 0 ? (
            <p className="text-[13px]" data-testid="compare-same">
              {/* i18n-new: schema comparison: the two sides hold the same objects */}
              {t('No difference was found.')}
            </p>
          ) : (
            <p className="text-[13px]" data-testid="compare-count">
              {/* i18n-new: schema comparison: how many objects differ; %d is the number */}
              {t('%d objects differ.').replace('%d', String(groups.length))}
            </p>
          )}
          {result.warnings.length > 0 && (
            <ul
              className="list-disc space-y-0.5 rounded-(--radius) border border-warning/60 bg-bg-subtle py-1.5 ps-6 pe-2 text-[13px]"
              data-testid="compare-warnings"
            >
              {result.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {result.refused.length > 0 && (
            <div className="text-[13px]" data-testid="compare-refused">
              {/* i18n-new: schema comparison: differences no statement can be written for */}
              <p className="font-medium">{t('Differences without a statement:')}</p>
              <ul className="list-disc ps-6">
                {result.refused.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          {groups.map((g) => (
            <section
              key={g.object}
              className="rounded-(--radius) border border-border p-2"
              data-testid="compare-group"
              data-object={g.object}
              data-change={g.change ?? ''}
            >
              {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
              <label className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
                <NativeCheckbox
                  checked={kept.has(g.object)}
                  disabled={g.plan.steps.length === 0}
                  onChange={(e) => toggle(g.object, e.target.checked)}
                  data-testid="compare-keep"
                />
                <span className="font-mono font-medium">{g.object}</span>
                {g.change !== null && (
                  <Mark tone={g.change === 'drop' ? 'bad' : g.change === 'create' ? 'good' : 'warn'}>
                    {changeLabel(g.change)}
                  </Mark>
                )}
                <ClassMarks classes={classSummary(g.plan)} />
              </label>
              {g.plan.steps.length > 0 && <PlanView plan={g.plan} editor={editorLanguageOf(scope.data)} />}
            </section>
          ))}
          {groups.length > 0 && (
            <div className="sticky bottom-0 space-y-2 border-t border-border bg-bg py-2 text-[13px]">
              {destroys && (
                // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                <label className="flex items-center gap-2 font-medium text-error">
                  <NativeCheckbox
                    checked={understood}
                    onChange={(e) => setUnderstood(e.target.checked)}
                    data-testid="compare-understood"
                  />
                  {/* i18n-new: the tick a script that loses data waits for before it leaves the page */}
                  {t('I understand that this destroys data and cannot be undone.')}
                </label>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span data-testid="compare-kept">
                  {/* i18n-new: schema comparison: how many of the differing objects are in the script; %1$d of %2$d */}
                  {t('%1$d of %2$d in the script')
                    .replace('%1$d', String(groups.filter((g) => kept.has(g.object)).length))
                    .replace('%2$d', String(groups.length))}
                </span>
                <Button
                  disabled={blocked}
                  onClick={() => {
                    void navigator.clipboard?.writeText(script)
                    // i18n-new: toast after a value or a definition was copied
                    showMessage(t('Copied to clipboard'), null, 'success')
                  }}
                  data-testid="compare-copy"
                >
                  {t('Copy to clipboard')}
                </Button>
                <Button disabled={blocked} onClick={download} data-testid="compare-download">
                  {t('Download')}
                </Button>
                <Button
                  variant="primary"
                  disabled={blocked}
                  onClick={() => {
                    sqlDraft.set(script)
                    void navigate({ to: `${refHref(target)}/sql` as never })
                  }}
                  data-testid="compare-to-sql"
                >
                  {/* i18n-new: hands the statements of the page to the SQL page, where they can be read again and run */}
                  {t('Open in the query page')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
