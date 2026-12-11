import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button } from '@bettermyadmin/ui'
import { useNavigate } from '@tanstack/react-router'
import { capsOf } from '../../../lib/engine/caps.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { explainDraft } from './explain-draft.ts'

/** The query page's way to the plan of what is in its editor; nothing where the connection has no plans. */
export function ExplainLink({ ns, text }: { ns: ObjectRef; text: () => string }) {
  const scope = useServerScope(ns.server)
  const navigate = useNavigate()
  if (!capsOf(scope.data).has('query.explain') || scope.data?.neutral?.ports.includes('explain') !== true)
    return null
  return (
    <Button
      onClick={() => {
        explainDraft.set(text())
        void navigate({ to: `${refHref(ns)}/explain` as never })
      }}
      data-testid="engine-explain"
    >
      {t('Explain SQL')}
    </Button>
  )
}
