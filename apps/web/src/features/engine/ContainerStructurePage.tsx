import type { ContainerDescription, FieldPath, ObjectRef } from '@bettermyadmin/engine-api'
import { Loading, MessageBox, PageHeader, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ApiError } from '../../lib/api.ts'
import { engineApi } from '../../lib/engine/api.ts'
import { UnaddressableRefError, refHref } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useObjectRef } from '../shell/scope.ts'

const path = (p: FieldPath) => p.join('.')
const paths = (ps: readonly (FieldPath | null)[]) => ps.map((p) => (p === null ? '(…)' : path(p))).join(', ')
const yesNo = (v: boolean | null) => (v === null ? '' : v ? t('Yes') : t('No'))

/**
 * The Structure page of a record container (table, view, collection) on an engine served by the
 * neutral pages: read-only, from the catalog's description. Fields, keys, indexes, references and
 * conditions, each shown only when the container has any.
 * docs/architecture/18-multi-engine.md#catalog
 */
export function ContainerStructurePage() {
  const ref = useObjectRef()
  const q = useQuery({ queryKey: qk.engineDescription(ref), queryFn: () => engineApi.describe(ref) })
  if (q.isPending) return <Loading />
  if (q.isError)
    return <MessageBox type="error" text={q.error instanceof ApiError ? q.error.message : String(q.error)} />
  return <ContainerStructure d={q.data} />
}

export function ContainerStructure({ d }: { d: ContainerDescription }) {
  const keyOf = new Map<string, 'primary' | 'unique'>()
  for (const k of d.keys)
    for (const f of k.fields)
      if (keyOf.get(path(f)) !== 'primary') keyOf.set(path(f), k.primary ? 'primary' : 'unique')
  return (
    <div className="space-y-4" data-kind={d.kind}>
      {d.comment !== null && d.comment !== '' && <p className="text-sm italic">{d.comment}</p>}
      <Table zebra>
        <thead>
          <tr>
            <th>#</th>
            <th>{t('Name')}</th>
            <th>{t('Type')}</th>
            <th>{t('Null')}</th>
            <th>{t('Default')}</th>
            <th>{t('Comments')}</th>
          </tr>
        </thead>
        <tbody>
          {d.fields.map((f, i) => (
            <tr key={path(f.path)}>
              <td className="text-right">{i + 1}</td>
              <th scope="row" className="text-left">
                <span className={keyOf.get(path(f.path)) === 'primary' ? 'underline' : undefined}>
                  {path(f.path)}
                </span>
              </th>
              <td>
                <bdo dir="ltr" lang="en">
                  {f.nativeType}
                </bdo>
              </td>
              <td>{yesNo(f.nullable)}</td>
              <td>
                {f.default === null ? <em>{f.generated ? '' : t('None')}</em> : <code>{f.default}</code>}
              </td>
              <td>{f.comment ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </Table>
      {d.provenance === 'inferred' && (
        <p className="text-xs text-fg-muted">
          {/* i18n-new: fields of a schemaless container (a document collection) were sampled, not declared */}
          {t('These fields were found by sampling records; others may exist.')}
        </p>
      )}

      {d.indexes.length > 0 && (
        <section>
          <PageHeader>{t('Indexes')}</PageHeader>
          <Table zebra>
            <thead>
              <tr>
                <th>{t('Keyname')}</th>
                <th>{t('Type')}</th>
                <th>{t('Unique')}</th>
                <th>{t('Column')}</th>
              </tr>
            </thead>
            <tbody>
              {d.indexes.map((ix) => (
                <tr key={ix.name}>
                  <th scope="row" className="text-left">
                    {ix.name}
                  </th>
                  <td>{ix.method ?? ''}</td>
                  <td>{yesNo(ix.unique)}</td>
                  <td>{paths(ix.fields)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}

      {d.relations.length > 0 && (
        <section>
          <PageHeader>{t('Foreign key constraints')}</PageHeader>
          <Table zebra>
            <thead>
              <tr>
                <th>{t('Constraint name')}</th>
                <th>{t('Column')}</th>
                <th>{t('Table')}</th>
                <th>ON DELETE</th>
                <th>ON UPDATE</th>
              </tr>
            </thead>
            <tbody>
              {d.relations.map((r, i) => (
                <tr key={r.name ?? i}>
                  <th scope="row" className="text-left">
                    {r.name ?? ''}
                  </th>
                  <td>{paths(r.fields)}</td>
                  <td>
                    <TargetLink target={r.target} /> ({paths(r.targetFields)})
                  </td>
                  <td>{r.onDelete ?? ''}</td>
                  <td>{r.onUpdate ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}

      {d.checks.length > 0 && (
        <section>
          {/* i18n-new: CHECK constraints (and a collection's validator) on the neutral Structure page */}
          <PageHeader>{t('Check constraints')}</PageHeader>
          <ul className="list-disc pl-5 text-sm">
            {d.checks.map((c, i) => (
              <li key={c.name ?? i}>
                {c.name !== null && <strong>{c.name}: </strong>}
                <code>{c.expression}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/** A referenced container, linked when it has a page. */
function TargetLink({ target }: { target: ObjectRef }) {
  const names = target.path
    .slice(1)
    .map((s) => s.name)
    .join('.')
  let href: string
  try {
    href = `${refHref(target)}/`
  } catch (e) {
    if (e instanceof UnaddressableRefError) return <>{names}</>
    throw e
  }
  return <Link to={href}>{names}</Link>
}
