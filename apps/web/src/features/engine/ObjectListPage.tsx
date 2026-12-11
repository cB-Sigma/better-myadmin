import { type ObjectRef, type TreeNode, refKey, refLeaf } from '@bettermyadmin/engine-api'
import { Loading, MessageBox, PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { kindIcon, kindPlural, kindSingular } from '../../lib/engine/kinds.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { FavoriteStar } from '../navigation/engine/EngineQuickWarp.tsx'
import { kindsOf, nodeAddress, nodeHref } from '../navigation/engine/model.ts'
import { isTablePath } from '../navigation/engine/recents.ts'
import { EngineErrorBox } from './common.tsx'

const PAGE = 500

/**
 * What is in a namespace, as the engine's catalog lists it: the databases of a server, the schemas
 * of a database, the objects of a schema. Where the list mixes kinds (tables, views, sequences,
 * functions, …) each kind gets its own section. Long lists load in pages.
 * docs/architecture/18-multi-engine.md#catalog
 */
export function ObjectListPage({ parent }: { parent: ObjectRef }) {
  const [filter, setFilter] = useState('')
  const q = useInfiniteQuery({
    queryKey: qk.engineTreeChildren(parent, { list: true, filter }),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      engineApi.treeChildren(parent, {
        pos: pageParam,
        limit: PAGE,
        ...(filter !== '' ? { search: filter } : {}),
      }),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.nodes.length, 0)
      return last.nodes.length > 0 && last.total !== null && loaded < last.total ? loaded : undefined
    },
  })
  const nodes = useMemo(() => q.data?.pages.flatMap((p) => p.nodes) ?? [], [q.data])
  const kinds = kindsOf(nodes)
  const total = q.data?.pages.at(-1)?.total ?? null
  const leaf = refLeaf(parent)
  return (
    <div className="space-y-4" data-testid="engine-object-list">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-[13px]">
          {/* i18n-new: label of the name filter above a list of databases, schemas or objects */}
          {t('Containing the word:')}
          <input
            type="search"
            name="filter"
            className="h-7 w-56 rounded border border-border bg-bg px-2"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        {total !== null && (
          <span className="text-xs text-fg-muted" data-testid="engine-object-count">
            {/* i18n-new: how many objects of a list are shown out of all of them */}
            {t('%1$d of %2$d shown', nodes.length, total)}
          </span>
        )}
      </div>
      {q.isPending && <Loading />}
      {q.isError && <EngineErrorBox error={q.error} />}
      {q.isSuccess && nodes.length === 0 && (
        <MessageBox
          type="info"
          text={
            filter !== ''
              ? // i18n-new: shown when a name filter or the object search finds nothing
                t('No matches found')
              : leaf === null
                ? t('No databases')
                : // i18n-new: an empty database or schema on the neutral Structure page
                  t('Nothing here')
          }
        />
      )}
      {kinds.length === 1 && <NodeTable nodes={nodes} />}
      {kinds.length > 1 &&
        kinds.map((kind) => {
          const members = nodes.filter((n) => n.kind === kind)
          return (
            <section key={kind} aria-label={kindPlural(kind)} data-kind-section={kind}>
              <PageHeader className="mb-2 text-base">
                <PmaIcon name={kindIcon(kind)} /> {kindPlural(kind)}
                <span className="text-xs font-normal text-fg-muted">{members.length}</span>
              </PageHeader>
              <NodeTable nodes={members} />
            </section>
          )
        })}
      {q.hasNextPage && (
        <button
          type="button"
          className="text-[13px] text-accent hover:underline"
          disabled={q.isFetchingNextPage}
          onClick={() => void q.fetchNextPage()}
        >
          {/* i18n-new: loads the next page of a long list */}
          {q.isFetchingNextPage ? t('Loading…') : t('Show more')}
        </button>
      )}
    </div>
  )
}

function NodeTable({ nodes }: { nodes: readonly TreeNode[] }) {
  if (nodes.length === 0) return null
  return (
    <Table zebra className="min-w-[28rem]">
      <thead>
        <tr>
          <th>{t('Name')}</th>
          <th>{t('Type')}</th>
          <th>{t('Action')}</th>
        </tr>
      </thead>
      <tbody>
        {nodes.map((n) => (
          <NodeRow key={refKey(n.ref)} node={n} />
        ))}
      </tbody>
    </Table>
  )
}

function NodeRow({ node }: { node: TreeNode }) {
  const href = nodeHref(node)
  const browsable = href !== null && node.features.includes('browse')
  // a record container can be kept as a favourite, by the address of its page
  const address = browsable ? nodeAddress(node) : null
  return (
    <tr data-kind={node.kind} data-name={node.ref.path.at(-1)?.name}>
      <th scope="row" className="text-left font-normal">
        <span className="inline-flex items-center gap-1">
          {address !== null && isTablePath(address.path) && <FavoriteStar target={address} />}
          <PmaIcon name={kindIcon(node.icon)} />
          {href === null ? node.label : <Link to={href}>{node.label}</Link>}
          {node.badges?.map((b) => (
            <span
              key={b.text}
              title={b.title}
              className="ml-1 rounded border border-border px-1 text-[11px] text-fg-muted"
            >
              {b.text}
            </span>
          ))}
        </span>
      </th>
      <td>{kindSingular(node.kind)}</td>
      <td className="whitespace-nowrap">
        {browsable && (
          <span className="inline-flex gap-3">
            <Link to={`${href}browse` as never} className="inline-flex items-center gap-1">
              <PmaIcon name="b_browse" /> {t('Browse')}
            </Link>
            <Link to={`${href}structure` as never} className="inline-flex items-center gap-1">
              <PmaIcon name="b_props" /> {t('Structure')}
            </Link>
          </span>
        )}
        {href !== null && !browsable && (
          <Link to={href} className="inline-flex items-center gap-1">
            <PmaIcon name="b_props" />{' '}
            {href.includes('/o/')
              ? // i18n-new: link from a list of objects to the page of a sequence, function or type
                t('Properties')
              : t('Structure')}
          </Link>
        )}
      </td>
    </tr>
  )
}
