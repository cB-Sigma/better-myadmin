import { PreferencesTab } from '@bettermyadmin/contracts'
import { useQuery } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { api } from '../../../lib/api'
import { qk } from '../../../lib/queryKeys.ts'
import { ManagePage } from '../../preferences/ManagePage.tsx'
import { PreferencesFormPage } from '../../preferences/PreferencesFormPage.tsx'
import { prefsTabsOf } from '../../preferences/PrefsHeader.tsx'
import { TwoFactorPage } from '../../preferences/TwoFactorPage.tsx'
import { NotAvailable } from '../common.tsx'

/**
 * Settings on a server of the engine-neutral pages: the same pages as on a MySQL server, at the
 * same addresses (`/s/N/preferences/…`). The preferences are the user's, not the engine's; they are
 * kept in the local store, or in the session without one. A page that has nothing to set here
 * (`prefsTabsOf`) is no page.
 */
export function EnginePreferences({ server, page }: { server: number; page: string }) {
  const search = useLocation({ select: (l) => l.searchStr })
  const hash = useLocation({ select: (l) => l.hash })
  const saved = new URLSearchParams(search).has('saved')
  const key = page === '' || page === 'preferences' ? 'manage' : page
  // whether the storage lasts decides if the second factor can be set up
  const manage = useQuery({
    queryKey: qk.preferencesManage(server),
    queryFn: () => api.preferencesManage(server),
    enabled: key === 'two-factor',
  })
  const offered = prefsTabsOf(true, true).some((p) => p.key === key)
  if (!offered) return <NotAvailable />
  if (key === 'manage') return <ManagePage server={server} saved={saved} />
  if (key === 'two-factor') {
    if (manage.isPending) return null
    if (manage.data?.hasConfigStorage === false) return <NotAvailable />
    return <TwoFactorPage server={server} />
  }
  const tab = PreferencesTab.safeParse(key)
  if (!tab.success) return <NotAvailable />
  return (
    <PreferencesFormPage
      key={tab.data}
      server={server}
      tab={tab.data}
      saved={saved}
      hash={hash.replace(/^#/, '')}
    />
  )
}
