import { PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { Link } from '@tanstack/react-router'
import { capsOf, usesNeutralPages } from '../../lib/engine/caps.ts'
import { t } from '../../lib/i18n'
import { useServerScope } from '../shell/scope.ts'

/**
 * The home page of a server of the engine-neutral pages: what it is, who is connected, and what
 * this connection can do (its capabilities, by area).
 * docs/architecture/18-multi-engine.md#capabilities
 */
export function ServerHomePage({ server }: { server: number }) {
  const scope = useServerScope(server).data
  if (scope === undefined || !usesNeutralPages(scope)) return null
  const caps: string[] = capsOf(scope).toJSON()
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
        <p className="mt-3 flex gap-4 text-[13px]">
          <Link to={`/s/${server}/databases` as never} className="inline-flex items-center gap-1">
            <PmaIcon name="s_db" /> {t('Databases')}
          </Link>
          <Link to={`/s/${server}/sql` as never} className="inline-flex items-center gap-1">
            <PmaIcon name="b_sql" /> {t('SQL')}
          </Link>
        </p>
      </section>
      <section>
        <PageHeader className="text-base">
          {/* i18n-new: heading of what this connection can do on the neutral home page */}
          {t('What this connection offers')}
        </PageHeader>
        <Table zebra className="min-w-[32rem]" data-testid="engine-home-caps">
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
      </section>
    </div>
  )
}
