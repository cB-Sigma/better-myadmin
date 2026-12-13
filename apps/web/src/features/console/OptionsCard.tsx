import type { ConsoleSettings } from '@bettermyadmin/contracts'
import { t } from '../../lib/i18n'

export type ConsoleOptionKey =
  | 'AlwaysExpand'
  | 'StartHistory'
  | 'CurrentQuery'
  | 'EnterExecutes'
  | 'DarkTheme'

/** The console's Options card (console/display.twig #pma_console_options). */
export function OptionsCard({
  settings,
  set,
  onClose,
  without = [],
}: {
  settings: ConsoleSettings
  set: <K extends keyof ConsoleSettings>(k: K, v: ConsoleSettings[K]) => void
  /** the card's switch_button hides it (Console.hideCard) */
  onClose: () => void
  /** Options that mean nothing where the console is shown (a server of the engine-neutral pages). */
  without?: readonly ConsoleOptionKey[]
}) {
  const sw = (key: ConsoleOptionKey, label: string) =>
    without.includes(key) ? null : (
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          role="switch"
          aria-checked={settings[key]}
          id={`consoleOptions${key}Checkbox`}
          // console/display.twig names (always_expand, start_history, …)
          name={key.replace(/(?<=[a-z])(?=[A-Z])/g, '_').toLowerCase()}
          checked={settings[key]}
          onChange={(e) => set(key, e.target.checked)}
        />
        {label}
      </label>
    )
  return (
    <div id="pma_console_options">
      <div className="toolbar flex items-center gap-3 border-b border-border bg-bg-subtle px-2 py-1">
        <button type="button" className="switch_button font-semibold" onClick={onClose}>
          {t('Options')}
        </button>
        <button
          type="button"
          className="default rounded px-2 hover:bg-nav-pointer"
          onClick={() => {
            // one request per changed key
            const defaults = {
              AlwaysExpand: false,
              StartHistory: false,
              CurrentQuery: true,
              EnterExecutes: false,
              DarkTheme: false,
            } as const
            for (const [k, v] of Object.entries(defaults) as Array<[keyof typeof defaults, boolean]>) {
              if (settings[k] !== v && !without.includes(k)) set(k, v)
            }
          }}
        >
          {t('Restore default values')}
        </button>
      </div>
      <div className="content flex flex-col gap-1 p-3">
        {sw('AlwaysExpand', t('Always expand query messages'))}
        {sw('StartHistory', t('Show query history at start'))}
        {sw('CurrentQuery', t('Show current browsing query'))}
        {sw(
          'EnterExecutes',
          t(
            'Execute queries on Enter and insert new line with Shift+Enter. To make this permanent, view settings.',
          ),
        )}
        {sw('DarkTheme', t('Switch to dark theme'))}
      </div>
    </div>
  )
}
