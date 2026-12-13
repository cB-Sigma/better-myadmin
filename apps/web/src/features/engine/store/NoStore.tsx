import { MessageBox } from '@bettermyadmin/ui'
import { t } from '../../../lib/i18n'

/** A page that keeps what it shows in BetterMyAdmin's own store, on an installation without one. */
export function NoStore() {
  return (
    <MessageBox type="notice">
      <span data-testid="engine-no-store">
        {/* i18n-new: on a page that needs BetterMyAdmin's local store (central columns, tracking, transformations) when the DataDir directive is empty */}
        {t(
          'This page keeps what it shows in the data directory of BetterMyAdmin, which is switched off (the DataDir directive is empty).',
        )}
      </span>
    </MessageBox>
  )
}
