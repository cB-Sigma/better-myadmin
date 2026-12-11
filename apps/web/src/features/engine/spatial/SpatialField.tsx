import type { SpatialTypeFacts } from '@bettermyadmin/engine-api'
import { Button, Input } from '@bettermyadmin/ui'
import { useState } from 'react'
import { t } from '../../../lib/i18n'
import { GisEditor } from '../../gis/GisEditor'
import { editorInput, editorOutput, editorTakes } from './spatialEdit.ts'

/**
 * A spatial value of the insert form (docs/architecture/18-multi-engine.md#postgis): typed as text
 * ('SRID=4326;POINT(1 2)'), or drawn in the geometry editor, whose answer is written in the
 * reference system of the column. What the editor cannot hold whole stays text.
 */
export function SpatialField({
  id,
  name,
  facts,
  value,
  placeholder,
  onChange,
}: {
  id: string
  name: string
  facts: SpatialTypeFacts
  value: string
  placeholder: string
  onChange: (text: string) => void
}) {
  const [open, setOpen] = useState(false)
  const takes = editorTakes(facts, value)
  const input = open ? editorInput(facts, value) : null
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2">
      <Input
        id={id}
        className="inline-block w-96 max-w-full font-mono text-xs"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
      <Button
        size="sm"
        disabled={!takes}
        onClick={() => setOpen(true)}
        data-testid={`${id}-geometry`}
        title={
          takes
            ? undefined
            : // i18n-new: why the geometry editor button of a spatial field is disabled
              t(
                'The geometry editor draws two-dimensional points, lines and polygons. Type this value as text.',
              )
        }
      >
        {t('Edit/Insert')}
      </Button>
      {input !== null && (
        <GisEditor
          field={name}
          columnType={input.columnType}
          value={input.value}
          onClose={() => setOpen(false)}
          onCopy={(v) => {
            onChange(editorOutput(facts, v))
            setOpen(false)
          }}
        />
      )}
    </span>
  )
}
