import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Loading, MessageBox } from '@bettermyadmin/ui'
import { queryLanguagesOf } from '../../lib/engine/language.ts'
import { t } from '../../lib/i18n'
import { useServerScope } from '../shell/scope.ts'
import { NativeFacts } from './ContainerStructurePage.tsx'
import { useEngineScope } from './admin/tabs.ts'
import { EngineErrorBox } from './common.tsx'

/**
 * The Info tab of a database or a schema: the engine's own facts of it (`NodeFacts.native` of its
 * scope), for a SQLite database the file and its header. Shown only where the scope has any.
 */
export function NamespaceInfoPage({ ns }: { ns: ObjectRef }) {
  const scope = useEngineScope(ns)
  const server = useServerScope(ns.server)
  const editor = queryLanguagesOf(server.data)[0]?.editor ?? 'sql'
  if (scope.isPending) return <Loading />
  if (scope.isError) return <EngineErrorBox error={scope.error} />
  const native = scope.data.facts.native
  if (native === undefined || Object.keys(native).length === 0)
    // i18n-new: the Info tab of a database or schema the engine has no facts of its own for
    return <MessageBox type="info" text={t('Nothing here')} />
  return (
    <div data-testid="engine-namespace-info">
      <NativeFacts native={native} editor={editor} heading={false} />
    </div>
  )
}
