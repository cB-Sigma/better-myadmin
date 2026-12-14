import type { ContainerDescription, FieldDescription, FieldPath, ObjectRef } from '@bettermyadmin/engine-api'
import { Button, PageHeader, PmaIcon, Table, showMessage } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { Suspense, lazy, useState } from 'react'
import { kindSingular } from '../../lib/engine/kinds.ts'
import { queryLanguagesOf } from '../../lib/engine/language.ts'
import { UnaddressableRefError, objectHref, refHref } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { CodeBlock, sqlPageHref } from './ObjectPage.tsx'
import { useDatabaseCaps } from './admin/tabs.ts'
import { EngineErrorBox } from './common.tsx'
import { designHref, designRequest } from './designer/design-address.ts'
import { relationExtras, useObjectStatement } from './objectFacts.ts'
import { useObjectKinds } from './objects/ObjectActions.tsx'
import { formKindOf, hasRecords } from './objects/model.ts'
import { readableName, readableValue } from './readable.ts'
import { copyText } from './resultExport.ts'
import { StoreColumns } from './store/Transformations.tsx'
import { nativeFacts } from './structureFacts.ts'

// what changes the container: loaded only where a page of one is opened
const TableObjects = lazy(() => import('./designer/TableObjects.tsx'))
const TableDesigner = lazy(() => import('./designer/TableDesigner.tsx'))
const RecordDrop = lazy(() => import('./designer/TableDesigner.tsx').then((m) => ({ default: m.RecordDrop })))
/**
 * Facts of the engine's bag the page does not print: the kind is in the page's first line in
 * words, and a mask of bits says nothing to a reader.
 */
const RAW_FACTS = ['relkind', 'updatable'] as const

const path = (p: FieldPath) => p.join('.')
const paths = (ps: readonly (FieldPath | null)[]) => ps.map((p) => (p === null ? '(…)' : path(p))).join(', ')
const yesNo = (v: boolean | null) => (v === null ? '' : v ? t('Yes') : t('No'))

/**
 * The Structure page of a record container (table, view, collection) on an engine served by the
 * neutral pages: read-only, from the catalog's description. Fields, keys, indexes, references and
 * conditions, each shown only when the container has any, then what the engine adds of its own.
 * docs/architecture/18-multi-engine.md#catalog
 */
export function ContainerStructure({ d }: { d: ContainerDescription }) {
  // `?design` on the address of the Structure page is the container's designer, as a page
  const search = useLocation({ select: (l) => l.searchStr })
  const design = designRequest(search)
  if (design !== null)
    return (
      <Suspense fallback={null}>
        <TableDesigner container={d.ref} request={design} />
      </Suspense>
    )
  return <StructureView d={d} />
}

function StructureView({ d }: { d: ContainerDescription }) {
  const scope = useServerScope(d.ref.server)
  const caps = useDatabaseCaps(d.ref)
  // what the engine has forms for: the container itself (its columns), and what hangs on it
  const kinds = useObjectKinds(d.ref)
  const self = formKindOf(kinds.data ?? [], d.kind)
  const designs =
    self !== undefined && hasRecords(self) && self.actions.includes('alter') && caps.has('structure.alter')
  const listsIndexes = (kinds.data ?? []).some((k) => k.kind === 'index' && k.parentKinds.includes(d.kind))
  const [dropping, setDropping] = useState<string | null>(null)
  const language = queryLanguagesOf(scope.data)[0]
  const editor = language?.editor ?? 'sql'
  const refresh = useObjectStatement(d.ref, 'refresh', d.kind === 'matview').text
  const ns: ObjectRef = { server: d.ref.server, path: d.ref.path.slice(0, -1) }
  const [filter, setFilter] = useState('')
  const keyOf = new Map<string, 'primary' | 'unique'>()
  for (const k of d.keys)
    for (const f of k.fields)
      if (keyOf.get(path(f)) !== 'primary') keyOf.set(path(f), k.primary ? 'primary' : 'unique')
  // a column that points at another table says so where it is listed
  const pointsAt = new Map<string, { target: ObjectRef; field: string }>()
  for (const r of d.relations)
    r.fields.forEach((f, i) => {
      const to = r.targetFields[i]
      if (f !== null && !pointsAt.has(path(f)))
        pointsAt.set(path(f), { target: r.target, field: to === null || to === undefined ? '' : path(to) })
    })
  // a primary key that is no index (SQLite's INTEGER PRIMARY KEY is the rowid) is listed with them
  const primaryWithoutIndex = d.keys.find(
    (k) => k.primary && !d.indexes.some((ix) => paths(ix.fields) === paths(k.fields)),
  )
  const needle = filter.trim().toLowerCase()
  const shown = d.fields
    .map((f, i) => ({ f, i }))
    .filter(
      ({ f }) =>
        needle === '' ||
        path(f.path).toLowerCase().includes(needle) ||
        f.nativeType.toLowerCase().includes(needle) ||
        (f.comment ?? '').toLowerCase().includes(needle),
    )
  const copyNames = async () => {
    const names = shown.map(({ f }) => path(f.path))
    if (await copyText(names.join(', ')))
      // i18n-new: after the names of a table's columns were put on the clipboard
      showMessage(t('Column names copied to the clipboard.'), null, 'success')
  }
  return (
    <div className="space-y-4" data-kind={d.kind} data-testid="engine-structure">
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        <span>
          <strong>{kindSingular(d.kind)}</strong>
        </span>
        {d.rowEstimate !== null && (
          <span data-testid="engine-row-estimate">
            {t('Rows:')} {d.rowEstimate.quality === 'estimated' ? '~' : ''}
            {d.rowEstimate.value.toLocaleString()}
          </span>
        )}
        {d.comment !== null && d.comment !== '' && <span className="italic">“{d.comment}”</span>}
        {refresh !== undefined && (
          <Link
            to={sqlPageHref(ns, refresh) as never}
            className="inline-flex items-center gap-1"
            data-testid="engine-matview-refresh"
          >
            <PmaIcon name="s_reload" />
            {/* i18n-new: opens the query page with the statement that recomputes a materialized view */}
            {t('Refresh…')}
          </Link>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <label className="flex items-center gap-2">
          {/* i18n-new: label of the box that narrows the column list of the Structure page */}
          {t('Filter columns:')}
          <input
            type="search"
            className="h-7 w-48 max-w-full rounded border border-border bg-bg px-2"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            data-testid="engine-column-filter"
          />
        </label>
        <Button size="sm" onClick={() => void copyNames()} data-testid="engine-copy-columns">
          {/* i18n-new: copies the names of the listed columns, separated by commas */}
          {t('Copy column names')}
        </Button>
        {needle !== '' && (
          <span className="text-fg-muted text-xs" data-testid="engine-column-count">
            {/* i18n-new: how many columns the filter of the Structure page leaves, out of all */}
            {t('%1$d of %2$d shown', shown.length, d.fields.length)}
          </span>
        )}
      </div>
      <div className="overflow-x-auto">
        <Table zebra data-testid="engine-columns">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Name')}</th>
              <th>{t('Type')}</th>
              <th>{t('Null')}</th>
              <th>{t('Default')}</th>
              <th>{t('Comments')}</th>
              {designs && <th>{t('Action')}</th>}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ f, i }) => (
              <tr key={path(f.path)} data-column={path(f.path)}>
                <td className="text-right">{i + 1}</td>
                <th scope="row" className="text-left">
                  <span className={keyOf.get(path(f.path)) === 'primary' ? 'underline' : undefined}>
                    {path(f.path)}
                  </span>
                  {pointsAt.has(path(f.path)) && (
                    <span
                      className="ms-2 whitespace-nowrap font-normal text-xs"
                      data-testid="engine-column-fk"
                    >
                      → <TargetLink target={(pointsAt.get(path(f.path)) as { target: ObjectRef }).target} />
                      {pointsAt.get(path(f.path))?.field !== '' && `.${pointsAt.get(path(f.path))?.field}`}
                    </span>
                  )}
                </th>
                <td>
                  <bdo dir="ltr" lang="en">
                    {f.nativeType}
                  </bdo>
                  {typeof f.native.affinity === 'string' && (
                    <span
                      className="ms-2 whitespace-nowrap text-fg-muted text-xs"
                      data-testid="engine-column-affinity"
                    >
                      {/* i18n-new: after a column's declared type: the type affinity the engine gives it (SQLite) */}
                      {t('%s affinity', f.native.affinity)}
                    </span>
                  )}
                </td>
                <td>{yesNo(f.nullable)}</td>
                <td data-testid="engine-column-default">
                  <DefaultCell f={f} />
                </td>
                <td>{f.comment ?? ''}</td>
                {designs && (
                  <td className="whitespace-nowrap">
                    <Link
                      to={designHref(d.ref, { column: path(f.path) }) as never}
                      className="inline-flex items-center gap-1"
                      data-action="column-change"
                    >
                      <PmaIcon name="b_edit" /> {t('Change')}
                    </Link>{' '}
                    <Button
                      size="sm"
                      variant="link"
                      className="text-error"
                      onClick={() => setDropping(path(f.path))}
                      data-action="column-drop"
                    >
                      <PmaIcon name="b_drop" /> {t('Drop')}
                    </Button>
                  </td>
                )}
              </tr>
            ))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="text-fg-muted italic">
                  {/* i18n-new: shown when a name filter or the object search finds nothing */}
                  {t('No matches found')}
                </td>
              </tr>
            )}
          </tbody>
        </Table>
      </div>
      {designs && (
        <div>
          <Button asChild size="sm">
            <Link to={designHref(d.ref, { add: true }) as never} data-testid="engine-column-add">
              <PmaIcon name="b_insrow" /> {t('Add column')}
            </Link>
          </Button>
        </div>
      )}
      {dropping !== null && (
        <Suspense fallback={null}>
          <RecordDrop key={dropping} container={d.ref} name={dropping} onClose={() => setDropping(null)} />
        </Suspense>
      )}
      <Suspense fallback={null}>
        <TableObjects container={d.ref} {...(designs ? { designHref: designHref(d.ref) } : {})} />
      </Suspense>
      <StoreColumns container={d.ref} />
      {d.provenance === 'inferred' && (
        <p className="text-xs text-fg-muted">
          {/* i18n-new: fields of a schemaless container (a document collection) were sampled, not declared */}
          {t('These fields were found by sampling records; others may exist.')}
        </p>
      )}

      {/* the indexes are listed, with their actions, where the engine has a form for them */}
      {(d.indexes.length > 0 || primaryWithoutIndex !== undefined) && !listsIndexes && (
        <section data-testid="engine-indexes">
          <PageHeader>{t('Indexes')}</PageHeader>
          <div className="overflow-x-auto">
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
                {primaryWithoutIndex !== undefined && (
                  <tr data-index="PRIMARY">
                    <th scope="row" className="text-left">
                      PRIMARY
                    </th>
                    <td />
                    <td>{yesNo(true)}</td>
                    <td>{paths(primaryWithoutIndex.fields)}</td>
                  </tr>
                )}
                {d.indexes.map((ix) => (
                  <tr key={ix.name} data-index={ix.name}>
                    <th scope="row" className="text-left">
                      {ix.name}
                    </th>
                    <td>{ix.method ?? ''}</td>
                    <td>{yesNo(ix.unique)}</td>
                    <td>
                      {indexTerms(ix)}
                      {typeof ix.native.predicate === 'string' && (
                        <code className="ml-2 text-xs">WHERE {ix.native.predicate}</code>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </section>
      )}

      {d.relations.length > 0 && (
        <section>
          <PageHeader>{t('Foreign key constraints')}</PageHeader>
          <div className="overflow-x-auto">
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
          </div>
        </section>
      )}

      {d.referencedBy.length > 0 && (
        <section>
          {/* i18n-new: heading of the foreign keys of other tables that point at this one */}
          <PageHeader>{t('Referenced by')}</PageHeader>
          <div className="overflow-x-auto">
            <Table zebra>
              <thead>
                <tr>
                  <th>{t('Constraint name')}</th>
                  <th>{t('Table')}</th>
                  <th>{t('Column')}</th>
                </tr>
              </thead>
              <tbody>
                {d.referencedBy.map((r, i) => (
                  <tr key={r.name ?? i}>
                    <th scope="row" className="text-left">
                      {r.name ?? ''}
                    </th>
                    <td>{r.source !== undefined && <TargetLink target={r.source} />}</td>
                    <td>
                      {paths(r.fields)} → {paths(r.targetFields)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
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
      <CatalogExtras d={d} />
      {d.native !== undefined && <NativeFacts native={d.native} editor={editor} />}
    </div>
  )
}

/** Triggers, partitions and inheritance, each shown only when the description carries any. */
function CatalogExtras({ d }: { d: ContainerDescription }) {
  const target = d.ref
  const x = relationExtras(d)
  const ns = target.path.slice(0, 1)
  const link = (r: { schema: string; name: string }) => (
    <TargetLink
      target={{
        server: target.server,
        path: [...ns, { kind: 'schema', name: r.schema }, { kind: 'table', name: r.name }],
      }}
    />
  )
  return (
    <>
      {x.triggers.length > 0 && (
        <section data-testid="engine-triggers">
          <PageHeader>{t('Triggers')}</PageHeader>
          <div className="overflow-x-auto">
            <div className="overflow-x-auto">
              <Table zebra>
                <thead>
                  <tr>
                    <th>{t('Name')}</th>
                    <th>{t('Function')}</th>
                    <th>{t('Status')}</th>
                    <th>{t('Definition')}</th>
                  </tr>
                </thead>
                <tbody>
                  {x.triggers.map((tr) => {
                    const fn = objectHref({
                      server: target.server,
                      path: [
                        ...target.path.slice(0, -1),
                        { kind: 'function', name: unqualified(tr.function) },
                      ],
                    })
                    return (
                      <tr key={tr.name} data-trigger={tr.name}>
                        <th scope="row" className="text-left align-top">
                          {tr.name}
                        </th>
                        <td className="align-top">
                          {fn !== null && sameSchema(tr.function, target) ? (
                            <Link to={fn as never}>{tr.function}</Link>
                          ) : (
                            tr.function
                          )}
                        </td>
                        <td className="align-top">
                          {tr.enabled ? t('Enabled') : <span className="text-fg-muted">{t('Disabled')}</span>}
                        </td>
                        <td>
                          <code className="whitespace-pre-wrap break-words text-xs">{tr.definition}</code>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </Table>
            </div>
          </div>
        </section>
      )}
      {x.partitions.length > 0 && (
        <section data-testid="engine-partitions">
          <PageHeader>{t('Partitions')}</PageHeader>
          <div className="overflow-x-auto">
            <Table zebra className="w-auto min-w-[24rem]">
              <thead>
                <tr>
                  <th>{t('Table')}</th>
                  {/* i18n-new: column of a partitioned table's partitions: the values each one holds */}
                  <th>{t('Bounds')}</th>
                </tr>
              </thead>
              <tbody>
                {x.partitions.map((p) => (
                  <tr key={`${p.schema}.${p.name}`} data-partition={p.name}>
                    <th scope="row" className="text-left">
                      {link(p)}
                    </th>
                    <td>
                      <code className="text-xs">{p.bound}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </section>
      )}
      {(x.parents.length > 0 || x.children.length > 0) && (
        <section data-testid="engine-inheritance">
          {/* i18n-new: heading of the tables a table inherits its columns from, and those that inherit from it */}
          <PageHeader>{t('Inheritance')}</PageHeader>
          <ul className="space-y-1 text-[13px]">
            {x.parents.length > 0 && (
              <li data-testid="engine-inherits">
                {/* i18n-new: before the list of tables a table inherits its columns from */}
                {t('Inherits from:')}{' '}
                {x.parents.map((p, i) => (
                  <span key={`${p.schema}.${p.name}`}>
                    {i > 0 && ', '}
                    {link(p)}
                  </span>
                ))}
              </li>
            )}
            {x.children.length > 0 && (
              <li data-testid="engine-inherited-by">
                {/* i18n-new: before the list of tables that inherit a table's columns */}
                {t('Inherited by:')}{' '}
                {x.children.map((p, i) => (
                  <span key={`${p.schema}.${p.name}`}>
                    {i > 0 && ', '}
                    {link(p)}
                  </span>
                ))}
              </li>
            )}
          </ul>
        </section>
      )}
      {x.triggers.length === 0 &&
        x.partitions.length === 0 &&
        x.parents.length === 0 &&
        x.children.length === 0 && <span hidden data-testid="engine-extras-none" />}
    </>
  )
}

/**
 * The indexed columns; an expression (a field of null) as the engine wrote it when it says
 * (`native.terms`, one per field), else `(…)`.
 */
function indexTerms(ix: ContainerDescription['indexes'][number]): string {
  const terms = Array.isArray(ix.native.terms) ? (ix.native.terms as unknown[]) : null
  return ix.fields
    .map((f, i) => {
      if (f !== null) return path(f)
      const term = terms?.[i]
      return typeof term === 'string' ? term : '(…)'
    })
    .join(', ')
}

/** `shop.touch()` → `touch()`: the tree's name of a function is without its schema. */
const unqualified = (regprocedure: string): string => {
  const paren = regprocedure.indexOf('(')
  const head = paren === -1 ? regprocedure : regprocedure.slice(0, paren)
  const dot = head.lastIndexOf('.')
  return regprocedure.slice(dot + 1)
}
/** The function is in the table's schema (the server prints the schema unless it is on the path). */
const sameSchema = (regprocedure: string, target: ObjectRef): boolean => {
  const paren = regprocedure.indexOf('(')
  const head = paren === -1 ? regprocedure : regprocedure.slice(0, paren)
  const dot = head.lastIndexOf('.')
  if (dot === -1) return true
  const schema = target.path.find((s) => s.kind === 'schema')?.name
  return head.slice(0, dot).replace(/^"|"$/g, '') === schema
}

/**
 * The engine's own facts about the container (owner, storage, sizes, partitioning): the bag's keys
 * as words, values by what they are — a size, a switch, a link to another table, a statement.
 */
export function NativeFacts({
  native,
  editor,
  heading = true,
}: { native: Readonly<Record<string, unknown>>; editor: string; heading?: boolean }) {
  // what the page says already in words (the kind) or what is a mask of bits is not repeated raw
  const facts = nativeFacts(native, RAW_FACTS)
  if (facts.length === 0) return null
  const lines = facts.filter((f) => f.type !== 'code')
  const blocks = facts.filter((f) => f.type === 'code')
  return (
    <section data-testid="engine-native">
      {/* i18n-new: heading of the engine-specific facts of a table (owner, storage, options) */}
      {heading && <PageHeader>{t('Details')}</PageHeader>}
      <div className="overflow-x-auto">
        <Table className="w-auto min-w-[20rem]">
          <tbody>
            {lines.map((f) => (
              <tr key={f.key} data-fact={f.key}>
                <th scope="row" className="whitespace-nowrap text-left">
                  {readableName(f.key)}
                </th>
                <td className="break-words font-mono text-xs">
                  {f.type === 'bool' ? (
                    yesNo(f.value)
                  ) : f.type === 'ref' ? (
                    <TargetLink target={f.ref} />
                  ) : f.type === 'text' ? (
                    (readableValue(f.key, f.text) ?? f.text)
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {blocks.map((f) =>
        f.type === 'code' ? (
          <div key={f.key} className="mt-3" data-fact={f.key}>
            <h3 className="mb-1 font-semibold text-[13px]">{f.label}</h3>
            <CodeBlock text={f.text.replace(/^\n+|\s+$/g, '')} editor={editor} />
          </div>
        ) : null,
      )}
    </section>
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
    // a record container's page address is `t/<name>` whatever the engine calls its kind
    const leaf = target.path.at(-1)
    const address: ObjectRef =
      leaf === undefined
        ? target
        : { server: target.server, path: [...target.path.slice(0, -1), { kind: 'table', name: leaf.name }] }
    href = `${refHref(address)}/`
  } catch (e) {
    if (e instanceof UnaddressableRefError) return <>{names}</>
    throw e
  }
  return <Link to={href}>{names}</Link>
}

/**
 * The Default column: the default's expression, or what fills the field instead (an identity, a
 * computed expression, a value the server sets itself).
 */
function DefaultCell({ f }: { f: FieldDescription }) {
  if (f.default !== null) return <code>{f.default}</code>
  if (f.generationExpression != null && f.generationExpression !== '')
    return (
      <span>
        {/* i18n-new: the Default column of a computed column, before its expression */}
        {t('Computed:')} <code>{f.generationExpression}</code>
        {/* i18n-new: a computed column whose values are stored, not computed when read */}
        {f.generatedKind === 'stored' && <em> ({t('stored')})</em>}
      </span>
    )
  // i18n-new: the Default column of a column the server numbers
  if (f.identity != null) return <em>{t('Identity')}</em>
  // i18n-new: the Default column of a column whose value the server sets (a row version)
  if (f.generated) return <em>{t('Set by the server')}</em>
  return <em>{t('None')}</em>
}
