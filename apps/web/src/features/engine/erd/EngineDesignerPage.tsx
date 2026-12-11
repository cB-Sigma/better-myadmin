import type { DesignerActionResponse, EngineDesignerResponse } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Alert, Button, Modal, showMessage } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState } from 'react'
import { errorMessage } from '../../../lib/api'
import { adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { type RelationAsk, designerApi } from '../../../lib/engine/designer.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { refNames } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { DesignerPage } from '../../database/designer/DesignerPage'
import { DesignerBackendProvider } from '../../database/designer/backend'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { PlanView } from '../designer/PlanView.tsx'
import { isDestructive, parsePlan } from '../designer/plan.ts'
import { useRefreshServer } from '../objects/ObjectActions.tsx'
import { engineDesigner } from './backend'

interface Pending {
  ask: RelationAsk
  done(answer: DesignerActionResponse): void
}

/** The most tables of one schema the server reads for the canvas (`TABLE_LIMIT` of its route). */
const TABLE_LIMIT = 300

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * The Designer of a database or a schema of an engine-neutral server: the Designer's own canvas,
 * menu and dialogs over this server's backend (./backend.ts). A relation drawn or deleted on the
 * canvas is shown as the statements it becomes before anything runs.
 */
export function EngineDesignerPage({ ns }: { ns: ObjectRef }) {
  const { server, db, schema } = refNames(ns)
  const page = useLocation({
    select: (l) => {
      const p = (l.search as Record<string, unknown>).page
      return typeof p === 'string' || typeof p === 'number' ? String(p) : undefined
    },
  })
  const navigate = useNavigate()
  const loaded = useRef<EngineDesignerResponse | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [shown, setShown] = useState<{ truncated: boolean; count: number } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the ref is the server, the database and the schema
  const backend = useMemo(
    () =>
      engineDesigner({
        ns,
        loaded,
        confirm: (ask) => new Promise<DesignerActionResponse>((done) => setPending({ ask, done })),
        go: (href) => void navigate({ to: href }),
        onError: (e) => showMessage(errorMessage(e).text, false),
        onLoaded: (got) => setShown({ truncated: got.truncated, count: got.tables.length }),
      }),
    [server, db, schema, navigate],
  )
  return (
    <DesignerBackendProvider value={backend}>
      {shown?.truncated === true && (
        <Alert variant="warning" className="mb-2" data-testid="erd-truncated">
          {
            /* i18n-new: Designer of a schema with very many tables: %1$s is the number of tables read, %2$s the most read of one schema */ t(
              'Only %1$s tables were read: at most %2$s of each schema. The others are not on the canvas.',
            )
              .replace('%1$s', String(shown.count))
              .replace('%2$s', String(TABLE_LIMIT))
          }
        </Alert>
      )}
      <DesignerPage
        key={`${db}\u0000${schema}`}
        server={server}
        db={db}
        {...(page !== undefined ? { page } : {})}
      />
      {pending !== null && (
        <RelationDialog
          server={server}
          db={db}
          ask={pending.ask}
          onDone={(answer) => {
            pending.done(answer)
            setPending(null)
          }}
        />
      )}
    </DesignerBackendProvider>
  )
}

/** What the change would run, with its safety classes; Go runs it. */
function RelationDialog({
  server,
  db,
  ask,
  onDone,
}: {
  server: number
  db: string
  ask: RelationAsk
  onDone(answer: DesignerActionResponse): void
}) {
  const scope = useServerScope(server)
  const refresh = useRefreshServer(server)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [understood, setUnderstood] = useState(false)
  const preview = useQuery({
    queryKey: adminKey(server, 'designer-relation', db, ask),
    queryFn: async () => {
      const got = await designerApi.relation(server, db, false, ask)
      return { sql: statementsText(got), plan: parsePlan(got.statements) }
    },
    retry: false,
    gcTime: 0,
  })
  const drop = ask.action === 'drop'
  const cancel = () =>
    onDone({
      success: false,
      // i18n-new: Designer: a relation change was closed without running it
      message: { type: 'notice', text: escapeHtml(t('The relation was not changed.')) },
    })
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      await designerApi.relation(server, db, true, ask)
      onDone({
        success: true,
        message: {
          type: 'success',
          text: escapeHtml(
            drop
              ? t('FOREIGN KEY relationship has been removed.')
              : t('FOREIGN KEY relationship has been added.'),
          ),
        },
      })
      // after the dialog is gone: its preview is not asked for again
      refresh()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={cancel}
      title={drop ? t('Delete relationship') : t('Create relationship')}
      closeLabel={t('Close')}
      footer={
        <>
          <Button onClick={cancel} data-testid="erd-relation-cancel">
            {t('Cancel')}
          </Button>
          <Button
            variant={drop ? 'destructive' : 'primary'}
            disabled={busy || !preview.isSuccess || (isDestructive(preview.data.plan) && !understood)}
            onClick={() => void go()}
            data-testid="erd-relation-go"
          >
            {t('Go')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="erd-relation-dialog">
        {preview.isSuccess &&
          (preview.data.plan.classed ? (
            <PlanView
              plan={preview.data.plan}
              editor={editorLanguageOf(scope.data)}
              understood={understood}
              onUnderstood={setUnderstood}
            />
          ) : (
            <EngineCode
              text={preview.data.sql}
              editor={editorLanguageOf(scope.data)}
              className="rounded-(--radius) border border-border bg-bg-subtle p-2"
            />
          ))}
        {preview.isError && <EngineErrorBox error={preview.error} />}
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}
