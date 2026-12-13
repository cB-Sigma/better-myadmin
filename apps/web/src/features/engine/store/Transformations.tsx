import type { EngineTransformations } from '@bettermyadmin/contracts'
import { type Cell, type ObjectRef, isBinaryCell } from '@bettermyadmin/engine-api'
import {
  applyOutputTransformation,
  findTransformationPlugin,
  parseTransformationOptions,
} from '@bettermyadmin/transformations'
import {
  Button,
  Input,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  SafeHtml,
  Table,
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useMemo, useState } from 'react'
import { queryLanguagesOf } from '../../../lib/engine/language.ts'
import { storeApi } from '../../../lib/engine/store.ts'
import { t, translator } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, errorParts } from '../common.tsx'

type Stored = EngineTransformations['columns'][string]

const bytesOf = (b64: string): Uint8Array => {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * A cell as its column's display transformation shows it; null where the value is not one a
 * transformation reads (NULL, a value of another kind) and the grid shows it as it would anyway.
 * `editor` is the dialect a statement is highlighted in (the SQL plugins).
 */
export function transformCell(
  stored: Stored,
  value: Cell,
  column: { rep: string },
  editor: string,
): ReactNode | null {
  const plugin = findTransformationPlugin(stored.transformation)
  if (plugin === null || plugin.kind === 'input') return null
  let input: string | Uint8Array
  if (typeof value === 'string') {
    // the plugins read a boolean as phpMyAdmin's grid has it: 1 and 0
    input =
      column.rep === 'boolean' ? (value === 't' || value === 'true' || value === '1' ? '1' : '0') : value
  } else if (isBinaryCell(value)) input = bytesOf(value.b64)
  else return null
  const out = applyOutputTransformation(plugin.file, input, stored.options, {
    meta: { isInt: column.rep === 'integer', isBinary: column.rep === 'bytes' },
    t: (s) => translator().gettext(s),
  })
  if ('sql' in out) return <EngineCode text={out.sql} editor={editor} />
  return <SafeHtml profile="transformation" html={out.html} />
}

/**
 * The display transformations of a container's columns for a grid of its records: a function
 * that renders a cell, or undefined while nothing is stored, the feature is off (`BrowseMIME`) or
 * the grid shows no container.
 */
export function useGridTransform(
  container: ObjectRef | null,
): ((column: { name: string; rep: string }, value: Cell) => ReactNode | null) | undefined {
  const scope = useServerScope(container?.server ?? 0)
  const editor = queryLanguagesOf(scope.data)[0]?.editor ?? 'sql'
  const q = useQuery({
    queryKey: qk.storeTransformations(container ?? { server: 0, path: [] }),
    queryFn: () => storeApi.transformations(container as ObjectRef),
    enabled: container !== null && container.path.length > 1,
    staleTime: 60_000,
    retry: false,
  })
  return useMemo(() => {
    const d = q.data
    if (d === undefined || !d.available || !d.enabled) return undefined
    const active = Object.entries(d.columns).filter(([, x]) => x.transformation !== '')
    if (active.length === 0) return undefined
    const by = new Map(active)
    return (column, value) => {
      const stored = by.get(column.name)
      if (stored === undefined || value === null) return null
      try {
        const node = transformCell(stored, value, column, editor)
        return node === null ? null : (
          <span className="transformed" data-transformed={stored.transformation}>
            {node}
          </span>
        )
      } catch {
        // a value the plugin cannot read is shown as it is
        return null
      }
    }
  }, [q.data, editor])
}

const NONE = ''

/**
 * On the Structure page of a table: per column its media type, its display transformation and its
 * input transformation (pma: the column form's "Media type" part), and the central list of columns
 * (pma: "Add to central columns"). Both are kept in BetterMyAdmin's own store; without one the
 * section is not shown.
 */
export function StoreColumns({ container }: { container: ObjectRef }) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: qk.storeTransformations(container),
    queryFn: () => storeApi.transformations(container),
    retry: false,
  })
  const [open, setOpen] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, Partial<Stored>>>({})
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const d = q.data
  if (d === undefined || !d.available) return null
  const stateOf = (column: string): Stored => ({
    mimetype: '',
    transformation: '',
    transformationOptions: '',
    inputTransformation: '',
    inputTransformationOptions: '',
    options: [],
    inputOptions: [],
    ...d.columns[column],
    ...drafts[column],
  })
  const set = (column: string, patch: Partial<Stored>) =>
    setDrafts((all) => ({ ...all, [column]: { ...all[column], ...patch } }))
  const run = async (fn: () => Promise<{ message: string; ok?: boolean }>): Promise<boolean> => {
    setBusy(true)
    try {
      const r = await fn()
      showMessage(r.message, null, r.ok === false ? 'error' : 'success')
      return r.ok !== false
    } catch (e) {
      showMessage(errorParts(e).message, null, 'error')
      return false
    } finally {
      setBusy(false)
    }
  }
  const save = async (column: string) => {
    const v = stateOf(column)
    const ok = await run(() =>
      storeApi.transformationSave(container, column, {
        mimetype: v.mimetype,
        transformation: v.transformation,
        transformationOptions: v.transformationOptions,
        inputTransformation: v.inputTransformation,
        inputTransformationOptions: v.inputTransformationOptions,
      }),
    )
    if (!ok) return
    setDrafts(({ [column]: _saved, ...rest }) => rest)
    await qc.invalidateQueries({ queryKey: qk.storeTransformations(container) })
  }
  const central = async (action: 'add' | 'remove') => {
    const ok = await run(() => storeApi.centralColumnsOf(container, action, [...picked]))
    if (ok) setPicked(new Set())
    await qc.invalidateQueries({ queryKey: qk.storeCentralColumnsAll(container) })
  }
  const stored = Object.keys(d.columns).length
  return (
    <section data-testid="engine-store-columns">
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer select-none">
          <PageHeader className="inline-flex">
            {/* i18n-new: heading on a table's Structure page of the part that sets media types and transformations of columns and puts columns on the central list */}
            {t('Media types, transformations and central columns')}
            {stored > 0 && <span className="text-xs font-normal text-fg-muted">{stored}</span>}
          </PageHeader>
        </summary>
        {open && (
          <div className="space-y-3">
            {!d.enabled && (
              <MessageBox type="notice">
                {/* i18n-new: on the transformations part of a table's Structure page when the BrowseMIME directive is off */}
                {t('Display transformations are switched off (the BrowseMIME directive).')}
              </MessageBox>
            )}
            <Table zebra data-testid="store-columns">
              <thead>
                <tr>
                  <th />
                  <th>{t('Column')}</th>
                  <th>{t('Media type')}</th>
                  <th>{t('Browser display transformation')}</th>
                  <th>{t('Browser display transformation options')}</th>
                  <th>{t('Input transformation')}</th>
                  <th>{t('Input transformation options')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.fields.map((f) => {
                  const v = stateOf(f.name)
                  const changed = drafts[f.name] !== undefined
                  const id = `tf_${f.name}`
                  return (
                    <tr key={f.name} data-column={f.name} data-changed={changed ? 'true' : undefined}>
                      <td>
                        <NativeCheckbox
                          aria-label={f.name}
                          checked={picked.has(f.name)}
                          onChange={(e) => {
                            const next = new Set(picked)
                            if (e.target.checked) next.add(f.name)
                            else next.delete(f.name)
                            setPicked(next)
                          }}
                        />
                      </td>
                      <th scope="row" className="text-left font-normal">
                        {f.name} <span className="font-mono text-fg-muted text-xs">{f.type}</span>
                      </th>
                      <td>
                        <NativeSelect
                          aria-label={`${t('Media type')}: ${f.name}`}
                          value={v.mimetype.replace('_', '/')}
                          onChange={(e) => set(f.name, { mimetype: e.target.value })}
                          data-testid="tf-mimetype"
                        >
                          <option value={NONE} />
                          {d.mimeTypes.map((m) => (
                            <option key={m} value={m.toLowerCase()}>
                              {m.toLowerCase()}
                            </option>
                          ))}
                        </NativeSelect>
                      </td>
                      <td>
                        <NativeSelect
                          aria-label={`${t('Browser display transformation')}: ${f.name}`}
                          value={v.transformation}
                          onChange={(e) => set(f.name, { transformation: e.target.value })}
                          data-testid="tf-display"
                        >
                          <option value={NONE} />
                          {d.display.map((p) => (
                            <option key={p.file} value={p.file} title={p.info}>
                              {p.label}
                            </option>
                          ))}
                        </NativeSelect>
                      </td>
                      <td>
                        <Input
                          id={`${id}_options`}
                          aria-label={`${t('Browser display transformation options')}: ${f.name}`}
                          className="w-40"
                          value={v.transformationOptions}
                          onChange={(e) =>
                            set(f.name, {
                              transformationOptions: e.target.value,
                              options: parseTransformationOptions(e.target.value),
                            })
                          }
                          data-testid="tf-display-options"
                        />
                      </td>
                      <td>
                        <NativeSelect
                          aria-label={`${t('Input transformation')}: ${f.name}`}
                          value={v.inputTransformation}
                          onChange={(e) => set(f.name, { inputTransformation: e.target.value })}
                          data-testid="tf-input"
                        >
                          <option value={NONE} />
                          {d.input.map((p) => (
                            <option key={p.file} value={p.file} title={p.info}>
                              {p.label}
                            </option>
                          ))}
                        </NativeSelect>
                      </td>
                      <td>
                        <Input
                          id={`${id}_input_options`}
                          aria-label={`${t('Input transformation options')}: ${f.name}`}
                          className="w-40"
                          value={v.inputTransformationOptions}
                          onChange={(e) => set(f.name, { inputTransformationOptions: e.target.value })}
                          data-testid="tf-input-options"
                        />
                      </td>
                      <td>
                        <Button
                          size="sm"
                          variant={changed ? 'primary' : 'secondary'}
                          disabled={busy || !changed || !d.editable}
                          onClick={() => void save(f.name)}
                          data-testid="tf-save"
                        >
                          {t('Save')}
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </Table>
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-fg-muted">{t('With selected:')}</span>
              <Button
                size="sm"
                disabled={busy || picked.size === 0}
                onClick={() => void central('add')}
                data-testid="central-of-add"
              >
                {t('Add to central columns')}
              </Button>
              <Button
                size="sm"
                disabled={busy || picked.size === 0}
                onClick={() => void central('remove')}
                data-testid="central-of-remove"
              >
                {t('Remove from central columns')}
              </Button>
            </div>
            <p className="max-w-[60rem] text-fg-muted text-xs">
              {/* i18n-new: under the transformations part of a table's Structure page on a server without a configuration storage */}
              {t(
                'Kept by BetterMyAdmin for everyone who opens this table, not in the database. Options are written as in phpMyAdmin: values in single quotes, separated by commas.',
              )}
            </p>
          </div>
        )}
      </details>
    </section>
  )
}
