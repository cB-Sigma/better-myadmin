import type { ObjectRef, TreeNode } from '@bettermyadmin/engine-api'
import { refKey } from '@bettermyadmin/engine-api'
import { Loading, MessageBox, NativeCheckbox, PmaIcon, Table } from '@bettermyadmin/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link, useLocation, useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { kindIcon, kindPlural, kindSingular } from '../../lib/engine/kinds.ts'
import { refHref } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { nodeHref } from '../navigation/engine/model.ts'
import { EngineErrorBox, useNeutral } from './common.tsx'

const LIMIT = 200

/**
 * The kinds the search form offers: the record containers of the engine, then the other kinds its
 * search finds on this connection (`ServerScope.neutral.searchKinds`). Nothing is assumed of an
 * engine: one whose search finds tables and views only gets those two boxes.
 */
export function objectSearchKinds(
  neutral: { containers: readonly string[]; searchKinds?: readonly string[] | undefined } | undefined,
): string[] {
  return [...new Set([...(neutral?.containers ?? []), ...(neutral?.searchKinds ?? [])])]
}

/** `?q=<text>&kinds=a,b`: the search is in the address, so it can be linked and gone back to. */
export function parseObjectSearch(search: string): { text: string; kinds: string[] } {
  const p = new URLSearchParams(search)
  return {
    text: p.get('q') ?? '',
    kinds: (p.get('kinds') ?? '').split(',').filter((k) => k !== ''),
  }
}
export function formatObjectSearch(text: string, kinds: readonly string[]): string {
  const p = new URLSearchParams()
  if (text !== '') p.set('q', text)
  if (kinds.length > 0) p.set('kinds', kinds.join(','))
  const qs = p.toString()
  return qs === '' ? '' : `?${qs}`
}

/**
 * The Search tab of a database or a schema: objects by name
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice), over the neutral
 * search route — a part of the name, the kinds to look among, and the matches with where they
 * are. It finds objects, not rows: searching the data of a table is the table's own Search tab.
 */
export function ObjectSearchPage({ scope }: { scope: ObjectRef }) {
  const router = useRouter()
  const search = useLocation({ select: (l) => l.searchStr })
  const at = useMemo(() => parseObjectSearch(search), [search])
  const neutral = useNeutral(scope.server)
  const kinds = useMemo(() => objectSearchKinds(neutral), [neutral])
  const [text, setText] = useState(at.text)
  useEffect(() => setText(at.text), [at.text])
  const base = `${refHref(scope)}/search`
  const go = (nextText: string, nextKinds: readonly string[]) =>
    router.history.replace(`${base}${formatObjectSearch(nextText, nextKinds)}`)
  // typing searches after a pause; the address follows
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the typed text starts the timer
  useEffect(() => {
    if (text === at.text) return
    const id = setTimeout(() => go(text, at.kinds), 250)
    return () => clearTimeout(id)
  }, [text])
  const wanted = at.kinds.filter((k) => kinds.includes(k))
  const q = useQuery({
    queryKey: qk.engineSearch(scope, at.text, { kinds: wanted, limit: LIMIT }),
    queryFn: async () =>
      (
        await engineApi.search(scope, at.text, {
          limit: LIMIT,
          ...(wanted.length > 0 ? { kinds: wanted } : {}),
        })
      ).nodes,
    enabled: at.text.trim() !== '',
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  })
  const toggle = (kind: string) =>
    go(text, wanted.includes(kind) ? wanted.filter((k) => k !== kind) : [...wanted, kind])
  const nodes = at.text.trim() === '' ? undefined : q.data
  return (
    <div className="space-y-3" data-testid="engine-object-search">
      <form
        className="space-y-2 text-[13px]"
        onSubmit={(e) => {
          e.preventDefault()
          go(text, wanted)
        }}
      >
        <label className="flex flex-wrap items-center gap-2">
          {/* i18n-new: label of the name box of the object search page */}
          {t('Name contains:')}
          <input
            type="search"
            name="q"
            className="h-7 w-72 max-w-full rounded border border-border bg-bg px-2"
            value={text}
            onChange={(e) => setText(e.target.value)}
            // biome-ignore lint/a11y/noAutofocus: the page is its search box
            autoFocus
            data-testid="engine-object-search-text"
          />
        </label>
        <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {/* i18n-new: legend of the kinds of objects the object search looks among */}
          <legend className="float-start me-3 text-fg-muted">{t('Among:')}</legend>
          {kinds.map((k) => (
            // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
            <label key={k} className="flex items-center gap-1 whitespace-nowrap">
              <NativeCheckbox checked={wanted.includes(k)} onChange={() => toggle(k)} data-kind-filter={k} />
              {kindPlural(k)}
            </label>
          ))}
          <span className="text-fg-muted text-xs">
            {/* i18n-new: next to the kind checkboxes of the object search: none ticked means all */}
            {wanted.length === 0 ? t('(all kinds)') : ''}
          </span>
        </fieldset>
      </form>
      {at.text.trim() === '' && (
        <p className="text-[13px] text-fg-muted" data-testid="engine-object-search-hint">
          {/* i18n-new: the object search page before anything was typed; %s is the list of the kinds of object it finds ("Tables, Views, Sequences") */}
          {t('Type a part of a name to search among: %s.', kinds.map((k) => kindPlural(k)).join(', '))}
        </p>
      )}
      {at.text.trim() !== '' && q.isPending && <Loading />}
      {q.isError && <EngineErrorBox error={q.error} />}
      {nodes !== undefined && nodes.length === 0 && (
        // i18n-new: shown when a name filter or the object search finds nothing
        <MessageBox type="info" text={t('No matches found')} />
      )}
      {nodes !== undefined && nodes.length > 0 && (
        <>
          <div className="overflow-x-auto">
            <Table zebra className="min-w-[28rem]" data-testid="engine-object-search-results">
              <thead>
                <tr>
                  <th>{t('Name')}</th>
                  <th>{t('Type')}</th>
                  {/* i18n-new: column of the object search results: the schema (and database) an object is in */}
                  <th>{t('In')}</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => (
                  <ResultRow key={refKey(n.ref)} node={n} />
                ))}
              </tbody>
            </Table>
          </div>
          <p className="text-fg-muted text-xs" data-testid="engine-object-search-count">
            {nodes.length >= LIMIT
              ? // i18n-new: the object search shows only its first matches
                t('The first %d matches are shown; type more of the name to narrow them.', nodes.length)
              : // i18n-new: how many objects the object search found
                t('Matches: %d', nodes.length)}
          </p>
        </>
      )}
    </div>
  )
}

function ResultRow({ node }: { node: TreeNode }) {
  const href = nodeHref(node)
  const where = node.ref.path.slice(0, -1)
  const parent: ObjectRef = { server: node.ref.server, path: where }
  return (
    <tr data-kind={node.kind} data-name={node.ref.path.at(-1)?.name}>
      <th scope="row" className="text-left font-normal">
        <span className="inline-flex items-center gap-1">
          <PmaIcon name={kindIcon(node.icon)} />
          {href === null ? node.label : <Link to={href as never}>{node.label}</Link>}
        </span>
      </th>
      <td>{kindSingular(node.kind)}</td>
      <td>
        {where.length > 0 && (
          <Link to={`${refHref(parent)}/` as never}>{where.map((s) => s.name).join('.')}</Link>
        )}
      </td>
    </tr>
  )
}
