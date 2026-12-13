import { Button, showMessage } from '@bettermyadmin/ui'
import { useRef, useState } from 'react'
import { t } from '../../lib/i18n'
import {
  type IntervalParts,
  type Temporal,
  bytesOfHex,
  fromPicker,
  inputTypeOf,
  intervalText,
  nowText,
  saveBytes,
  toPicker,
} from './valueText.ts'

/**
 * Beside the editor of a date, a time, a timestamp or an interval: the browser's picker (or a
 * builder of an interval) and "now", which put the server's text of the value in the editor.
 */
export function TemporalTool({
  kind,
  nativeType,
  value,
  onChange,
}: {
  kind: Temporal
  nativeType: string
  value: string
  onChange: (text: string) => void
}) {
  if (kind === 'interval') return <IntervalTool onChange={onChange} />
  return (
    <span className="inline-flex items-center gap-1 align-top" data-testid="value-temporal">
      <input
        type={inputTypeOf(kind)}
        step={1}
        className="rounded-(--radius) border border-border bg-bg px-1 py-0.5 text-xs text-fg"
        // i18n-new: label of the date/time picker beside a field
        aria-label={t('Pick a date or time')}
        value={toPicker(kind, value)}
        onChange={(e) => onChange(fromPicker(kind, nativeType, e.target.value))}
        data-testid="value-picker"
      />
      <button
        type="button"
        className="cursor-pointer text-accent text-xs hover:underline"
        onClick={() => onChange(nowText(kind, nativeType))}
        data-testid="value-now"
      >
        {/* i18n-new: button beside a date/time field that puts the current date and time in it */}
        {t('Now')}
      </button>
    </span>
  )
}

const UNITS: { key: keyof IntervalParts; label: () => string }[] = [
  // i18n-new: the parts of an interval in its builder
  { key: 'years', label: () => t('Years') },
  // i18n-new: the parts of an interval in its builder
  { key: 'months', label: () => t('Months') },
  // i18n-new: the parts of an interval in its builder
  { key: 'days', label: () => t('Days') },
  // i18n-new: the parts of an interval in its builder
  { key: 'hours', label: () => t('Hours') },
  // i18n-new: the parts of an interval in its builder
  { key: 'minutes', label: () => t('Minutes') },
  // i18n-new: the parts of an interval in its builder
  { key: 'seconds', label: () => t('Seconds') },
]

function IntervalTool({ onChange }: { onChange: (text: string) => void }) {
  const [parts, setParts] = useState<IntervalParts>({
    years: 0,
    months: 0,
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 0,
  })
  return (
    <details className="inline-block align-top text-xs" data-testid="value-interval">
      {/* i18n-new: opens the builder of an interval value (years, months, days, hours, minutes, seconds) */}
      <summary className="cursor-pointer text-accent">{t('Build')}</summary>
      <div className="mt-1 flex flex-wrap items-end gap-2 rounded-(--radius) border border-border bg-bg-subtle p-2">
        {UNITS.map((u) => (
          <label key={u.key} className="flex flex-col gap-0.5">
            {u.label()}
            <input
              type="number"
              step={u.key === 'seconds' ? 'any' : 1}
              className="w-16 rounded-(--radius) border border-border bg-bg px-1 py-0.5"
              value={parts[u.key]}
              onChange={(e) => setParts({ ...parts, [u.key]: Number(e.target.value) || 0 })}
              data-unit={u.key}
            />
          </label>
        ))}
        <Button size="sm" onClick={() => onChange(intervalText(parts))} data-testid="value-interval-apply">
          {t('Apply')}
        </Button>
      </div>
    </details>
  )
}

/**
 * Beside the editor of a binary value: a file read into it, and the value saved to a file. A file
 * larger than `maxBytes` (the server's MaxUploadSize) is refused before it is read.
 */
export function BytesTool({
  name,
  hex,
  maxBytes,
  onBytes,
}: {
  /** The name of the file a value is saved as. */
  name: string
  /** The value as hexadecimal digits, where there is one to save. */
  hex: string | null
  maxBytes: number | null
  onBytes: (bytes: Uint8Array) => void
}) {
  const file = useRef<HTMLInputElement>(null)
  const saved = hex !== null && hex !== '' ? bytesOfHex(hex) : null
  return (
    <span className="inline-flex items-center gap-2 align-top text-xs" data-testid="value-bytes">
      <input
        ref={file}
        type="file"
        className="hidden"
        data-testid="value-upload"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (f === undefined) return
          if (maxBytes !== null && f.size > maxBytes) {
            showMessage(
              // i18n-new: a file chosen for a binary value is larger than the upload limit; %1$s the file, %2$d the limit in bytes
              t('%1$s is larger than the upload limit of %2$d bytes.', f.name, maxBytes),
              null,
              'error',
            )
            return
          }
          onBytes(new Uint8Array(await f.arrayBuffer()))
        }}
      />
      <button
        type="button"
        className="cursor-pointer text-accent hover:underline"
        onClick={() => file.current?.click()}
      >
        {t('Upload a file')}
      </button>
      {saved !== null && (
        <button
          type="button"
          className="cursor-pointer text-accent hover:underline"
          onClick={() => saveBytes(name, saved)}
          data-testid="value-download"
        >
          {t('Download')}
        </button>
      )}
    </span>
  )
}
