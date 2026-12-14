import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button, Loading, MessageBox, NativeSelect, PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, Suspense, lazy, useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { kindIcon, kindSingular } from '../../lib/engine/kinds.ts'
import { queryLanguagesOf } from '../../lib/engine/language.ts'
import { refHref } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { EngineCode, EngineErrorBox, NotAvailable, isNotFound } from './common.tsx'
import {
  type CallValue,
  type RoutineFacts,
  type SequenceFacts,
  type TypeFacts,
  callProblems,
  initialCallValue,
  readRoutine,
  readSequence,
  readType,
  readsObjectFacts,
  useCallStatement,
} from './objectFacts.ts'
import { copyText } from './resultExport.ts'

/** The query page of a namespace with a statement put in its editor (not run). */
// change and drop, where the engine has a form for the kind: loaded with the first object page
const SelfActions = lazy(() => import('./designer/SelfActions.tsx'))

export const sqlPageHref = (ns: ObjectRef, statement: string): string =>
  `${refHref(ns)}/sql?${new URLSearchParams({ sql: statement }).toString()}`

const yesNo = (v: boolean) => (v ? t('Yes') : t('No'))

function Facts({ rows, testId }: { rows: readonly (readonly [string, ReactNode])[]; testId?: string }) {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== '')
  if (shown.length === 0) return null
  return (
    <Table className="w-auto min-w-[20rem]" data-testid={testId}>
      <tbody>
        {shown.map(([k, v]) => (
          <tr key={k}>
            <th scope="row" className="whitespace-nowrap text-left align-top">
              {k}
            </th>
            <td className="break-words">{v}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

/** A block of statements with a button that copies it. */
export function CodeBlock({ text, editor, testId }: { text: string; editor: string; testId?: string }) {
  return (
    <div className="relative rounded-(--radius) border border-border bg-bg-soft p-3" data-testid={testId}>
      <Button
        size="sm"
        className="absolute end-2 top-2"
        onClick={() => void copyText(text)}
        aria-label={t('Copy to clipboard')}
      >
        {t('Copy')}
      </Button>
      <EngineCode text={text} editor={editor} className="pe-16" />
    </div>
  )
}

/**
 * The page of an object that is no record container — a sequence, a function, a procedure, a type
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice). It is read-only: what
 * the catalog says of the object and the statements that recreate it. A routine has a form that
 * writes the statement calling it; the statement goes to the query page, nothing is run from here.
 *
 * What the neutral API answers for every engine is the definition; the facts above it are the
 * server's own (`objectFacts.ts`), where its engine reads objects.
 */
export function ObjectPage({ target }: { target: ObjectRef }) {
  const scope = useServerScope(target.server)
  const language = queryLanguagesOf(scope.data)[0]
  const leaf = target.path.at(-1)
  const ns: ObjectRef = useMemo(
    () => ({ server: target.server, path: target.path.slice(0, -1) }),
    [target.server, target.path],
  )
  if (leaf === undefined) return <NotAvailable />
  const kind = leaf.kind
  const known = kind === 'sequence' || kind === 'function' || kind === 'procedure' || kind === 'type'
  const pg = readsObjectFacts(scope.data)
  const editor = language?.editor ?? 'sql'
  return (
    <div className="space-y-4" data-testid="engine-object" data-kind={kind} data-name={leaf.name}>
      <PageHeader className="flex flex-wrap items-center gap-2 text-base">
        <PmaIcon name={kindIcon(kind)} />
        <span className="text-fg-muted font-normal">{kindSingular(kind)}</span>
        <bdo dir="ltr" className="break-all" data-testid="engine-object-name">
          {leaf.name}
        </bdo>
      </PageHeader>
      <Suspense fallback={null}>
        <SelfActions object={target} />
      </Suspense>
      {pg && kind === 'sequence' && <SequenceBody target={target} editor={editor} />}
      {pg && (kind === 'function' || kind === 'procedure') && (
        <RoutineBody target={target} ns={ns} editor={editor} />
      )}
      {pg && kind === 'type' && <TypeBody target={target} editor={editor} />}
      {(!pg || !known) && <NeutralDefinition target={target} editor={editor} />}
    </div>
  )
}

/** The loading, error and "it is not there" states every body shares. */
function useFacts<T>(target: ObjectRef, read: (ref: ObjectRef) => Promise<T | null>) {
  return useQuery({
    queryKey: qk.engineObject(target),
    queryFn: () => read(target),
    staleTime: 15_000,
    retry: false,
  })
}

function Missing({ kind }: { kind: string }) {
  return (
    <MessageBox type="error">
      <span data-testid="engine-object-missing">
        {/* i18n-new: the address names a sequence, function or type that does not exist (any more) */}
        {t('%s not found. It may have been dropped or renamed.', kindSingular(kind))}
      </span>
    </MessageBox>
  )
}

/** What the neutral definition route gives: every engine's fallback, and a sequence's definition. */
function NeutralDefinition({
  target,
  editor,
  quiet = false,
}: { target: ObjectRef; editor: string; quiet?: boolean }) {
  const q = useQuery({
    queryKey: qk.engineDefinition(target, { object: true }),
    queryFn: () => engineApi.objectDefinition(target, { comments: true }),
    staleTime: 15_000,
    retry: false,
  })
  if (q.isPending) return <Loading />
  if (q.isError) {
    if (quiet) return null
    return isNotFound(q.error) ? <NotAvailable /> : <EngineErrorBox error={q.error} />
  }
  return (
    <section>
      <PageHeader className="mb-2 text-base">{t('Definition')}</PageHeader>
      {q.data.warnings.length > 0 && (
        <MessageBox type="notice">
          <ul className="list-disc ps-4" data-testid="engine-object-definition-warnings">
            {q.data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </MessageBox>
      )}
      {q.data.query.text !== '' && (
        <CodeBlock text={q.data.query.text} editor={editor} testId="engine-object-definition" />
      )}
    </section>
  )
}

function SequenceBody({ target, editor }: { target: ObjectRef; editor: string }) {
  const q = useFacts<SequenceFacts>(target, readSequence)
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const f = q.data
  if (f === null) return <Missing kind="sequence" />
  return (
    <>
      {f.comment !== null && f.comment !== '' && <p className="text-[13px] italic">“{f.comment}”</p>}
      <Facts
        testId="engine-object-facts"
        rows={[
          [
            // i18n-new: a sequence's value handed out last
            t('Last value'),
            f.lastValue === null ? (
              <em key="l" className="text-fg-muted" data-testid="engine-sequence-last">
                {/* i18n-new: a sequence has not handed out a value yet, or the role may not read it */}
                {t('none yet')}
              </em>
            ) : (
              <span key="l" className="font-mono" data-testid="engine-sequence-last">
                {f.lastValue}
              </span>
            ),
          ],
          [t('Type'), <bdo key="t">{f.dataType}</bdo>],
          // i18n-new: the value a sequence starts at
          [t('Start'), f.start],
          // i18n-new: the step between two values of a sequence
          [t('Increment'), f.increment],
          // i18n-new: the smallest value a sequence hands out
          [t('Minimum'), f.min],
          // i18n-new: the largest value a sequence hands out
          [t('Maximum'), f.max],
          // i18n-new: how many values of a sequence a session takes at once
          [t('Cache'), f.cache],
          // i18n-new: whether a sequence starts over after its last value
          [t('Cycles'), yesNo(f.cycle)],
          // i18n-new: the table column a sequence belongs to (a serial or identity column)
          [t('Owned by'), f.ownedBy === null ? '' : <bdo key="o">{f.ownedBy}</bdo>],
          // i18n-new: the role that owns a database object
          [t('Owner'), f.owner],
        ]}
      />
      <p className="text-fg-muted text-xs">
        {/* i18n-new: under a sequence's facts: reading them does not change the sequence */}
        {t('Reading this page does not take a value from the sequence.')}
      </p>
      <NeutralDefinition target={target} editor={editor} quiet />
    </>
  )
}

const VOLATILITY: Record<NonNullable<RoutineFacts['volatility']>, string> = {
  immutable: 'IMMUTABLE',
  stable: 'STABLE',
  volatile: 'VOLATILE',
}
const ARG_MODE: Record<string, string> = { i: 'IN', o: 'OUT', b: 'INOUT', v: 'VARIADIC', t: 'TABLE' }

function RoutineBody({ target, ns, editor }: { target: ObjectRef; ns: ObjectRef; editor: string }) {
  const q = useFacts<RoutineFacts>(target, readRoutine)
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const f = q.data
  if (f === null) return <Missing kind={target.path.at(-1)?.kind ?? 'function'} />
  // the editor's dialect reads SQL and PL/pgSQL; another language's body is shown as it is
  const highlighted = f.language === 'sql' || f.language === 'plpgsql'
  return (
    <>
      {f.comment !== null && f.comment !== '' && <p className="text-[13px] italic">“{f.comment}”</p>}
      <Facts
        testId="engine-object-facts"
        rows={[
          [
            // i18n-new: a function's name with its arguments and what it returns
            t('Signature'),
            <bdo key="s" dir="ltr" className="font-mono text-xs">
              {f.name}({f.arguments}){f.returns !== null ? ` → ${f.returns}` : ''}
            </bdo>,
          ],
          [t('Language'), f.language],
          ...(f.kind === 'procedure' || f.volatility === null || f.strict === null || f.parallel === null
            ? []
            : ([
                // i18n-new: whether a function's result depends only on its arguments (IMMUTABLE, STABLE, VOLATILE)
                [t('Volatility'), VOLATILITY[f.volatility]],
                // i18n-new: a function that returns NULL at once when an argument is NULL
                [t('Strict'), yesNo(f.strict)],
                // i18n-new: whether a function may run in a parallel query
                [t('Parallel'), f.parallel.toUpperCase()],
              ] as const)),
          ...(f.securityDefiner === null
            ? []
            : // i18n-new: a routine runs with the rights of its owner (SECURITY DEFINER) or of its caller
              ([[t('Security'), f.securityDefiner ? 'DEFINER' : 'INVOKER']] as const)),
          // i18n-new: the role that owns a database object
          ...(f.owner === '' ? [] : ([[t('Owner'), f.owner]] as const)),
        ]}
      />
      {f.args.length > 0 && (
        <section>
          <PageHeader className="mb-2 text-base">{t('Parameters')}</PageHeader>
          <Table zebra className="w-auto min-w-[20rem]" data-testid="engine-routine-args">
            <thead>
              <tr>
                <th>#</th>
                <th>{t('Direction')}</th>
                <th>{t('Name')}</th>
                <th>{t('Type')}</th>
              </tr>
            </thead>
            <tbody>
              {f.args.map((a, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional
                <tr key={i}>
                  <td className="text-right">{i + 1}</td>
                  <td>{ARG_MODE[a.mode] ?? a.mode}</td>
                  <td>{a.name === '' ? <em className="text-fg-muted">—</em> : a.name}</td>
                  <td>
                    <bdo dir="ltr">{a.type}</bdo>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}
      {(f.kind === 'function' || f.kind === 'procedure') && (
        <CallForm target={target} ns={ns} facts={f} editor={editor} />
      )}
      {f.source !== '' && (
        <section>
          {/* i18n-new: heading of a function's body as it is stored */}
          <PageHeader className="mb-2 text-base">{t('Source')}</PageHeader>
          {highlighted ? (
            <CodeBlock
              text={f.source.replace(/^\n+|\s+$/g, '')}
              editor={editor}
              testId="engine-routine-source"
            />
          ) : (
            <pre
              className="overflow-x-auto rounded-(--radius) border border-border bg-bg-soft p-3 font-mono text-xs"
              data-testid="engine-routine-source"
              dir="ltr"
            >
              {f.source}
            </pre>
          )}
        </section>
      )}
      {f.definition !== null && (
        <section>
          <PageHeader className="mb-2 text-base">{t('Definition')}</PageHeader>
          <CodeBlock text={f.definition.trimEnd()} editor={editor} testId="engine-object-definition" />
        </section>
      )}
    </>
  )
}

/**
 * Writes the statement that runs the routine from what is typed per argument. The statement is
 * shown as it will be sent and opens in the query page: the user reads it and runs it there, with
 * the page's session, transaction and Stop.
 */
function CallForm({
  target,
  ns,
  facts,
  editor,
}: { target: ObjectRef; ns: ObjectRef; facts: RoutineFacts; editor: string }) {
  const inputs = facts.args.filter((a) => a.mode === 'i' || a.mode === 'b' || a.mode === 'v')
  const [values, setValues] = useState<CallValue[]>(() => inputs.map(initialCallValue))
  const problems = callProblems(facts, values)
  const ready = problems.every((p) => p === null)
  const statement = useCallStatement(target, values, ready)
  const set = (i: number, patch: Partial<CallValue>) =>
    setValues((prev) => prev.map((v, k) => (k === i ? { ...v, ...patch } : v)))
  return (
    <section data-testid="engine-call-form">
      {/* i18n-new: heading of the form that writes the statement calling a function or procedure */}
      <PageHeader className="mb-2 text-base">{t('Execute')}</PageHeader>
      {inputs.length > 0 && (
        <div className="mb-2 grid max-w-3xl grid-cols-[minmax(6rem,auto)_auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-[13px]">
          {inputs.map((a, i) => {
            const v = values[i] ?? initialCallValue(a)
            const id = `engine_call_${i}`
            const problem = problems[i] ?? null
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional
              <div key={i} className="contents" data-arg={i}>
                <label htmlFor={id} className="min-w-0 break-words">
                  <span className="font-semibold">{a.name === '' ? `$${i + 1}` : a.name}</span>{' '}
                  <bdo dir="ltr" className="text-fg-muted text-xs">
                    {a.type}
                  </bdo>
                </label>
                <NativeSelect
                  value={v.mode}
                  onChange={(e) => set(i, { mode: e.target.value as CallValue['mode'] })}
                  // i18n-new: label of the choice between a typed value, NULL and the default for an argument
                  aria-label={t('How the argument is given')}
                  data-testid="engine-call-mode"
                >
                  <option value="value">{t('Value')}</option>
                  {/* i18n-new: give an argument the empty string, as opposed to NULL or nothing typed */}
                  <option value="empty">{t('Empty string')}</option>
                  <option value="null">NULL</option>
                  {a.hasDefault === true && (
                    // i18n-new: leave an argument out so that its declared default applies
                    <option value="default">{t('Default')}</option>
                  )}
                </NativeSelect>
                <input
                  id={id}
                  type="text"
                  className="h-7 min-w-0 rounded border border-border bg-bg px-2 font-mono text-xs disabled:opacity-50"
                  value={v.text}
                  disabled={v.mode !== 'value'}
                  onChange={(e) => set(i, { text: e.target.value })}
                  data-testid="engine-call-value"
                  aria-invalid={problem !== null ? true : undefined}
                  aria-describedby={problem !== null ? `${id}_problem` : undefined}
                  autoComplete="off"
                  spellCheck={false}
                />
                <span
                  id={`${id}_problem`}
                  className="text-error text-xs"
                  data-testid={problem !== null ? 'engine-call-problem' : undefined}
                  data-problem={problem ?? undefined}
                >
                  {problem === 'missing'
                    ? // i18n-new: an argument of a routine call has no value typed
                      t('Type a value, or choose Empty string or NULL.')
                    : problem === 'no-default'
                      ? // i18n-new: an argument of a routine call was left out but declares no default
                        t('This argument has no default.')
                      : problem === 'gap'
                        ? // i18n-new: an unnamed argument of a routine call was left out before one that is given
                          t('Arguments without names can only be left out at the end.')
                        : ''}
                </span>
              </div>
            )
          })}
        </div>
      )}
      <CodeBlock text={statement} editor={editor} testId="engine-call-statement" />
      <p className="mt-2 flex flex-wrap items-center gap-3 text-[13px]">
        {ready && statement !== '' ? (
          <Link
            to={sqlPageHref(ns, statement) as never}
            className="inline-flex items-center gap-1"
            data-testid="engine-call-open"
          >
            <PmaIcon name="b_sql" />
            {/* i18n-new: opens the query page with the statement that calls the routine, to read and run it there */}
            {t('Open in the query page')}
          </Link>
        ) : (
          <span
            className="inline-flex items-center gap-1 text-fg-muted"
            aria-disabled="true"
            data-testid="engine-call-open-disabled"
          >
            <PmaIcon name="b_sql" />
            {/* i18n-new: the same link while the statement cannot be written yet: shown, not usable */}
            {t('Open in the query page')}
          </span>
        )}
        <span className="text-fg-muted text-xs">
          {/* i18n-new: under the form that writes a routine call: nothing runs from this page */}
          {t('Nothing is run from here: the statement is put in the editor for you to send.')}
        </span>
      </p>
    </section>
  )
}

function TypeBody({ target, editor }: { target: ObjectRef; editor: string }) {
  const q = useFacts<TypeFacts>(target, readType)
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const f = q.data
  if (f === null) return <Missing kind="type" />
  return (
    <>
      {f.comment !== null && f.comment !== '' && <p className="text-[13px] italic">“{f.comment}”</p>}
      <Facts
        testId="engine-object-facts"
        rows={[
          [
            // i18n-new: which sort of data type it is (enum, composite, domain, range)
            t('Kind'),
            <span key="k" data-testid="engine-type-kind">
              {f.kind}
            </span>,
          ],
          // i18n-new: the role that owns a database object
          ...(f.owner === '' ? [] : ([[t('Owner'), f.owner]] as const)),
          ...(f.domain === null
            ? []
            : ([
                [
                  // i18n-new: the data type a domain is built on
                  t('Base type'),
                  <bdo key="b" dir="ltr">
                    {f.domain.base}
                  </bdo>,
                ],
                [t('Null'), yesNo(!f.domain.notNull)],
                [t('Default'), f.domain.default === null ? '' : <code key="d">{f.domain.default}</code>],
              ] as const)),
          ...(f.range === null
            ? []
            : ([
                [
                  // i18n-new: the data type whose values a range type spans
                  t('Subtype'),
                  <bdo key="s" dir="ltr">
                    {f.range.subtype}
                  </bdo>,
                ],
                // i18n-new: the multirange type that goes with a range type
                [t('Multirange type'), f.range.multirange ?? ''],
                [t('Collation'), f.range.collation ?? ''],
                // i18n-new: the operator class that orders a range type's subtype
                [t('Operator class'), f.range.opclass ?? ''],
              ] as const)),
        ]}
      />
      {f.labels.length > 0 && (
        <section>
          {/* i18n-new: heading of an enum type's values */}
          <PageHeader className="mb-2 text-base">{t('Labels')}</PageHeader>
          <ol className="list-decimal ps-8 font-mono text-[13px]" data-testid="engine-type-labels">
            {f.labels.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ol>
        </section>
      )}
      {f.attributes.length > 0 && (
        <section>
          {/* i18n-new: heading of a composite type's fields */}
          <PageHeader className="mb-2 text-base">{t('Attributes')}</PageHeader>
          <Table zebra className="w-auto min-w-[20rem]" data-testid="engine-type-attributes">
            <thead>
              <tr>
                <th>#</th>
                <th>{t('Name')}</th>
                <th>{t('Type')}</th>
                <th>{t('Comments')}</th>
              </tr>
            </thead>
            <tbody>
              {f.attributes.map((a, i) => (
                <tr key={a.name}>
                  <td className="text-right">{i + 1}</td>
                  <th scope="row" className="text-left">
                    {a.name}
                  </th>
                  <td>
                    <bdo dir="ltr">{a.type}</bdo>
                  </td>
                  <td>{a.comment ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}
      {f.domain !== null && f.domain.constraints.length > 0 && (
        <section>
          {/* i18n-new: CHECK constraints (and a collection's validator) on the neutral Structure page */}
          <PageHeader className="mb-2 text-base">{t('Check constraints')}</PageHeader>
          <ul className="list-disc ps-5 text-sm" data-testid="engine-type-constraints">
            {f.domain.constraints.map((c) => (
              <li key={c.name}>
                <strong>{c.name}: </strong>
                <code>{c.definition}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
      {f.definition !== null && f.definition !== '' && (
        <section>
          <PageHeader className="mb-2 text-base">{t('Definition')}</PageHeader>
          <CodeBlock text={f.definition.trimEnd()} editor={editor} testId="engine-object-definition" />
        </section>
      )}
    </>
  )
}
