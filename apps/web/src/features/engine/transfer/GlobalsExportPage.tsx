import type { EngineGlobalsResponse } from '@bettermyadmin/contracts'
import { Button, Loading, PageHeader, PmaIcon, showMessage } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { adminKey } from '../../../lib/engine/admin.ts'
import { gapsApi } from '../../../lib/engine/gaps.ts'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { PropertyForm, type Values, cleanValues, defaultValues } from '../objects/forms.tsx'

/** Saves a text as a file of the browser's downloads. */
export function saveScript(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/sql;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/**
 * The export of a server as a whole: what belongs to no database (its roles with their settings
 * and memberships, its tablespaces) as one script. The databases are exported from their own pages.
 */
export default function GlobalsExportPage({ server }: { server: number }) {
  const scope = useServerScope(server)
  const options = useQuery({
    queryKey: adminKey(server, 'globals-options'),
    queryFn: () => gapsApi.globalsOptions(server),
    staleTime: 300_000,
  })
  const [values, setValues] = useState<Values | null>(null)
  useEffect(() => {
    if (options.data !== undefined && values === null) setValues(defaultValues(options.data))
  }, [options.data, values])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [got, setGot] = useState<EngineGlobalsResponse | null>(null)

  const run = async (save: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const r = await gapsApi.globals(server, cleanValues(options.data ?? [], values ?? {}))
      setGot(r)
      if (save) saveScript(r.filename, r.script)
    } catch (e) {
      setGot(null)
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3" data-testid="engine-globals-export">
      <PageHeader>
        {/* i18n-new: title of the server-level export: accounts, roles and what else belongs to no database */}
        <PmaIcon name="b_export" /> {t('Exporting the accounts and roles of the server')}
      </PageHeader>
      <p className="max-w-3xl text-[13px] text-fg-muted">
        {/* i18n-new: explanation on the server-level export page (accounts, roles and the like) */}
        {t(
          'What belongs to the server and to no database, as one script. A database is exported from its own Export page.',
        )}
      </p>
      {options.isPending ? (
        <Loading />
      ) : options.isError ? (
        <EngineErrorBox error={options.error} />
      ) : (
        values !== null && (
          <PropertyForm specs={options.data} values={values} onChange={setValues} disabled={busy} />
        )
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy || values === null}
          onClick={() => void run(true)}
          data-testid="globals-go"
        >
          {t('Go')}
        </Button>
        <Button disabled={busy || values === null} onClick={() => void run(false)} data-testid="globals-show">
          {/* i18n-new: shows the export script on the page instead of saving it as a file */}
          {t('View output as text')}
        </Button>
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {got !== null && (
        <div className="space-y-2" data-testid="globals-result">
          {got.warnings.length > 0 && (
            <ul
              className="list-disc space-y-0.5 rounded-(--radius) border border-warning/60 bg-bg-subtle py-1.5 ps-6 pe-2 text-[13px]"
              data-testid="globals-warnings"
            >
              {got.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => {
                void navigator.clipboard?.writeText(got.script)
                // i18n-new: toast after a value or a definition was copied
                showMessage(t('Copied to clipboard'), null, 'success')
              }}
            >
              {t('Copy to clipboard')}
            </Button>
            <Button onClick={() => saveScript(got.filename, got.script)} data-testid="globals-save">
              {t('Download')}
            </Button>
          </div>
          <EngineCode
            text={got.script}
            editor={editorLanguageOf(scope.data)}
            className="max-h-[32rem] overflow-y-auto rounded-(--radius) border border-border bg-bg-subtle p-2"
          />
        </div>
      )}
    </div>
  )
}
