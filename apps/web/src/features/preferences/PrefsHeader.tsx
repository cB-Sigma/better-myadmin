import type { PrefsHeader as PrefsHeaderData } from '@bettermyadmin/contracts'
import {
  IconText,
  MessageBox,
  NavPills,
  type PmaIconName,
  SafeHtml,
  type TabLinkComponent,
  pmaDocUrl,
} from '@bettermyadmin/ui'
import { Link } from '@tanstack/react-router'
import { t } from '../../lib/i18n'
import { useNeutralServer } from '../shell/scope.ts'

/** The eight preference pages in phpMyAdmin's order (route segment, label, TabsMode icon). */
export const PREFS_TABS: ReadonlyArray<{ key: string; label: string; icon?: PmaIconName }> = [
  { key: 'manage', label: 'Manage your settings' },
  { key: 'two-factor', label: 'Two-factor authentication' },
  { key: 'features', label: 'Features', icon: 'b_tblops' },
  { key: 'sql', label: 'SQL queries', icon: 'b_sql' },
  { key: 'navigation', label: 'Navigation panel', icon: 'b_select' },
  { key: 'main-panel', label: 'Main panel', icon: 'b_props' },
  { key: 'export', label: 'Export', icon: 'b_export' },
  { key: 'import', label: 'Import', icon: 'b_import' },
]

/**
 * The pages a server of the engine-neutral pages has. Export and Import set the options of the
 * dump and import formats of the MySQL pages, which nothing reads there. Two-factor authentication
 * needs storage that lasts (the configuration storage there is none of; the local store).
 */
export function prefsTabsOf(neutral: boolean, permanent: boolean): typeof PREFS_TABS {
  if (!neutral) return PREFS_TABS
  return PREFS_TABS.filter(
    (p) => p.key !== 'export' && p.key !== 'import' && (p.key !== 'two-factor' || permanent),
  )
}

const PillLink: TabLinkComponent = ({ href, className, children, ...rest }) => (
  <Link to={href} className={className} {...rest}>
    {children}
  </Link>
)

/**
 * The preferences pills, the "saved" banner after a redirect with `?saved=1` and the session-only
 * notice without pma__userconfig.
 * pma: resources/templates/preferences/header.twig
 */
export function PrefsHeader({
  server,
  active,
  saved,
  header,
}: {
  server: number
  active: string
  saved: boolean
  header: PrefsHeaderData | undefined
}) {
  const neutral = useNeutralServer(server)
  const tabs = prefsTabsOf(neutral, header?.hasConfigStorage !== false)
  const docLink = `<a href="${pmaDocUrl('setup', 'linked-tables')}" target="_blank" rel="noopener noreferrer">`
  return (
    <div className="container-fluid">
      <NavPills
        id="user_prefs_tabs"
        link={PillLink}
        items={tabs.map((p) => ({
          key: p.key,
          href: `/s/${server}/preferences/${p.key}`,
          active: p.key === active,
          label:
            p.icon === undefined ? t(p.label) : <IconText icon={p.icon} text={t(p.label)} mode="TabsMode" />,
        }))}
      />
      {saved && <MessageBox type="success" text={t('Configuration has been saved.')} />}
      {header !== undefined && !header.hasConfigStorage && neutral && (
        <MessageBox type="notice">
          {/* i18n-new: Settings of a server that is not MySQL, when no data directory is configured */}
          {t(
            'Your preferences will be saved for current session only. Storing them permanently requires a data directory (the DataDir setting).',
          )}
        </MessageBox>
      )}
      {neutral && active !== 'manage' && active !== 'two-factor' && (
        <MessageBox type="info">
          {/* i18n-new: above a Settings form on a server that is not MySQL or MariaDB */}
          {t('Some of these settings only take effect on MySQL and MariaDB servers.')}
        </MessageBox>
      )}
      {header !== undefined && !header.hasConfigStorage && !neutral && (
        <MessageBox type="notice">
          <SafeHtml
            html={t(
              'Your preferences will be saved for current session only. Storing them permanently requires %sphpMyAdmin configuration storage%s.',
              docLink,
              '</a>',
            )}
          />
        </MessageBox>
      )}
    </div>
  )
}
