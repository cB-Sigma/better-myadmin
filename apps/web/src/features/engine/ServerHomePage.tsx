import { PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { Link } from '@tanstack/react-router'
import { capsOf, usesNeutralPages } from '../../lib/engine/caps.ts'
import { refHref, scopeRef } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { useServerScope } from '../shell/scope.ts'
import { tabItems } from '../shell/tab-items.ts'

/**
 * The home page of a server of the engine-neutral pages: what it is and who is connected, a link
 * to each page of the server this connection offers, and, folded away, its capabilities by area.
 * docs/architecture/18-multi-engine.md#capabilities
 */
export function ServerHomePage({ server }: { server: number }) {
  const scope = useServerScope(server).data
  if (scope === undefined || !usesNeutralPages(scope)) return null
  const caps: string[] = capsOf(scope).toJSON()
  // the pages of the server's menu, but this one
  const base = refHref(scopeRef(server))
  const pages = tabItems(
    'server',
    [...scope.tabs.map((x) => x.key), ...(scope.neutral.adminTabs ?? [])],
    base,
    '',
  ).filter((p) => p.href !== `${base}/` && p.href !== base)
  const areas = new Map<string, string[]>()
  for (const key of caps) {
    const [area = key, ...rest] = key.split('.')
    const list = areas.get(area) ?? []
    list.push(rest.join('.'))
    areas.set(area, list)
  }
  return (
    <div className="space-y-5" data-testid="engine-home">
      <section>
        <PageHeader>
          <PmaIcon name="s_host" /> {scope.neutral.label}
        </PageHeader>
        <Table className="min-w-[32rem]">
          <tbody>
            <tr>
              <th scope="row">{t('Server:')}</th>
              <td data-testid="engine-home-server">{scope.name}</td>
            </tr>
            <tr>
              <th scope="row">{t('Server type:')}</th>
              <td>{scope.neutral.label}</td>
            </tr>
            <tr>
              <th scope="row">{t('Server version:')}</th>
              <td data-testid="engine-home-version">
                {scope.version}
                {scope.versionComment !== '' && (
                  <div className="text-xs text-fg-muted">{scope.versionComment}</div>
                )}
              </td>
            </tr>
            <tr>
              <th scope="row">{t('User:')}</th>
              <td data-testid="engine-home-user">{scope.neutral.user}</td>
            </tr>
            <tr>
              <th scope="row">
                {/* i18n-new: the query languages of the server's editor, on the neutral home page */}
                {t('Query language:')}
              </th>
              <td>{scope.neutral.languages.map((l) => l.label).join(', ')}</td>
            </tr>
          </tbody>
        </Table>
        {pages.length > 0 && (
          <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[13px]" data-testid="engine-home-pages">
            {pages.map((p) => (
              <li key={p.key}>
                <Link to={p.href as never} className="inline-flex items-center gap-1">
                  <PmaIcon name={p.icon} /> {p.label}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <details className="text-[13px]">
        <summary className="cursor-pointer text-fg-muted">
          {/* i18n-new: folded list of what this connection can do on the neutral home page */}
          {t('What this connection offers')}
        </summary>
        <Table zebra className="mt-2 min-w-[32rem]" data-testid="engine-home-caps">
          <tbody>
            {[...areas].map(([area, rest]) => (
              <tr key={area}>
                <th scope="row" className="whitespace-nowrap align-top">
                  {area}
                </th>
                <td className="text-fg-muted">{rest.filter((r) => r !== '').join(', ') || t('Yes')}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </details>
    </div>
  )
}
