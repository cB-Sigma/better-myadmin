import { type TreeNode, refKey } from '@bettermyadmin/engine-api'
import {
  Loading,
  MessageBox,
  PageHeader,
  PmaIcon,
  type PmaIconName,
  Table,
  pmaIcons,
} from '@bettermyadmin/ui'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ApiError } from '../../lib/api.ts'
import { engineApi } from '../../lib/engine/api.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { nodeHref } from '../navigation/engine/model.ts'
import { useObjectRef } from '../shell/scope.ts'

const errorText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e))

/**
 * The Structure page of a namespace on an engine served by the neutral pages: what is in the
 * database or schema, as the engine's catalog lists it. A node that groups others (Tables, Views,
 * Sequences, …) becomes a section with its members; anything else is a row.
 * docs/architecture/18-multi-engine.md#catalog
 */
export function ObjectListPage() {
  const ref = useObjectRef()
  const top = useQuery({
    queryKey: qk.engineTreeChildren(ref),
    queryFn: () => engineApi.treeChildren(ref),
  })
  const nodes = top.data?.nodes ?? []
  const groups = nodes.filter((n) => n.hasChildren && nodeHref(n) === null)
  const members = useQueries({
    queries: groups.map((g) => ({
      queryKey: qk.engineTreeChildren(g.ref),
      queryFn: () => engineApi.treeChildren(g.ref),
    })),
  })
  if (top.isPending) return <Loading />
  if (top.isError) return <MessageBox type="error" text={errorText(top.error)} />
  const plain = nodes.filter((n) => !groups.includes(n))
  return (
    <div className="space-y-4">
      {plain.length > 0 && <NodeTable nodes={plain} total={groups.length === 0 ? top.data.total : null} />}
      {groups.map((g, i) => {
        const q = members[i]
        return (
          <section key={refKey(g.ref)} aria-label={g.label}>
            <PageHeader>{g.label}</PageHeader>
            {q === undefined || q.isPending ? (
              <Loading />
            ) : q.isError ? (
              <MessageBox type="error" text={errorText(q.error)} />
            ) : q.data.nodes.length === 0 ? (
              // i18n-new: an empty group of objects (no views, no sequences) on the neutral Structure page
              <p className="text-sm text-fg-muted">{t('Nothing here')}</p>
            ) : (
              <NodeTable nodes={q.data.nodes} total={q.data.total} />
            )}
          </section>
        )
      })}
      {nodes.length === 0 && <MessageBox type="info" text={t('No tables found in database.')} />}
    </div>
  )
}

function NodeTable({ nodes, total }: { nodes: readonly TreeNode[]; total: number | null }) {
  return (
    <>
      <Table zebra>
        <thead>
          <tr>
            <th>{t('Name')}</th>
            <th>{t('Type')}</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => (
            <NodeRow key={refKey(n.ref)} node={n} />
          ))}
        </tbody>
      </Table>
      {total !== null && total > nodes.length && (
        <p className="text-xs text-fg-muted">
          {/* i18n-new: the neutral Structure page lists the first objects of a long group */}
          {t('Showing %1$d of %2$d. Use the navigation tree to reach the others.', nodes.length, total)}
        </p>
      )}
    </>
  )
}

function NodeRow({ node }: { node: TreeNode }) {
  const href = nodeHref(node)
  const icon: PmaIconName = Object.hasOwn(pmaIcons, node.icon) ? (node.icon as PmaIconName) : 's_tbl'
  return (
    <tr data-kind={node.kind}>
      <th scope="row" className="text-left font-normal">
        <PmaIcon name={icon} /> {href === null ? node.label : <Link to={href}>{node.label}</Link>}
        {node.badges?.map((b) => (
          <span
            key={b.text}
            title={b.title}
            className="ml-1 rounded border border-border px-1 text-[11px] text-fg-muted"
          >
            {b.text}
          </span>
        ))}
      </th>
      <td>{node.kind}</td>
    </tr>
  )
}
