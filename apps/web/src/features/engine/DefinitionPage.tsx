import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button, Loading, MessageBox, NativeCheckbox, showMessage } from '@bettermyadmin/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { type DefinitionOptions, engineApi } from '../../lib/engine/api.ts'
import { editorLanguageOf } from '../../lib/engine/language.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { EngineCode, EngineErrorBox } from './common.tsx'

const OPTIONS: readonly { key: keyof DefinitionOptions; label: () => string }[] = [
  // i18n-new: option of the Definition page: write DROP statements before the CREATE statements
  { key: 'drop', label: () => t('DROP statements') },
  { key: 'ifNotExists', label: () => 'IF NOT EXISTS' },
  // i18n-new: option of the Definition page: write the statements that set the owner
  { key: 'owner', label: () => t('Owner') },
  { key: 'privileges', label: () => t('Privileges') },
  { key: 'comments', label: () => t('Comments') },
]

/**
 * The Definition page: the statements that recreate a table, a view, a schema or a database, as
 * the server's engine writes them from its catalog. Read-only; the text can be copied or saved.
 */
export function DefinitionPage({ target, of }: { target: ObjectRef; of: 'namespace' | 'container' }) {
  const scope = useServerScope(target.server)
  const [options, setOptions] = useState<DefinitionOptions>({ comments: true })
  const q = useQuery({
    queryKey: qk.engineDefinition(target, options),
    queryFn: () =>
      of === 'container'
        ? engineApi.containerDefinition(target, options)
        : engineApi.namespaceDefinition(target, options),
    placeholderData: keepPreviousData,
    staleTime: 0,
  })
  // the switches this server's engine takes; the others would change nothing
  const offered = scope.data?.neutral?.definitionOptions ?? []
  const text = q.data?.query.text ?? ''
  const name = target.path.map((s) => s.name).join('.') || 'definition'
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/sql;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${name.replace(/[^\w.-]+/g, '_')}.sql`
    a.click()
    URL.revokeObjectURL(url)
  }
  return (
    <div className="space-y-2" data-testid="engine-definition">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        {OPTIONS.filter((o) => offered.includes(o.key)).map((o) => (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label key={o.key} className="flex items-center gap-1">
            <NativeCheckbox
              checked={options[o.key] === true}
              onChange={(e) => setOptions((prev) => ({ ...prev, [o.key]: e.target.checked }))}
              data-option={o.key}
            />
            {o.label()}
          </label>
        ))}
        <span className="ms-auto flex gap-2">
          <Button
            size="sm"
            disabled={text === ''}
            onClick={() => {
              void navigator.clipboard?.writeText(text)
              // i18n-new: toast after a value or a definition was copied
              showMessage(t('Copied to clipboard'), null, 'success')
            }}
            data-testid="engine-definition-copy"
          >
            {t('Copy to clipboard')}
          </Button>
          <Button
            size="sm"
            disabled={text === ''}
            onClick={download}
            data-testid="engine-definition-download"
          >
            {t('Download')}
          </Button>
        </span>
      </div>
      {q.isError ? (
        <EngineErrorBox error={q.error} />
      ) : q.data === undefined ? (
        <Loading />
      ) : (
        <>
          {q.data.warnings.length > 0 && (
            <MessageBox type="notice">
              <ul className="list-disc ps-4" data-testid="engine-definition-warnings">
                {q.data.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </MessageBox>
          )}
          <EngineCode
            text={text}
            editor={editorLanguageOf(scope.data)}
            className={`rounded-(--radius) border border-border bg-bg-subtle p-3 ${q.isPlaceholderData ? 'opacity-60' : ''}`}
          />
        </>
      )}
    </div>
  )
}
