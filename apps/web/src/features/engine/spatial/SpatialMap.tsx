import type { Cell, ColumnMeta, ObjectRef, SpatialNote } from '@bettermyadmin/engine-api'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Label,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
} from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { engineApi } from '../../../lib/engine/api.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { SvgPlot } from '../../gis/GisVisualizationPage'
import { OlPlot } from '../../gis/OlPlot'
import { olDataset, svgShapes } from '../../gis/visualization'
import { EngineErrorBox, fill } from '../common.tsx'
import { MAP_VALUE_LIMIT, labelOf, mapData, mapValues, spatialColumns } from './spatialMap.ts'

const WIDTH = 600
const HEIGHT = 400

interface Row {
  values: readonly Cell[]
}

/** What is said about values that are not drawn exactly as they are stored. */
function noteText(note: SpatialNote, n: number): string {
  switch (note) {
    case 'reprojected': {
      // i18n-new: under a map of spatial values; %1$d is how many values were converted for display
      const text = t(
        '%1$d value(s) converted to WGS 84 (EPSG:4326) by the server for this map. The stored values are not changed.',
      )
      return fill(text, n)
    }
    case 'curves-approximated':
      // i18n-new: under a map of spatial values; curved geometries are drawn as short straight segments
      return fill(t('%1$d curved value(s) drawn as straight segments.'), n)
    case 'dimensions-dropped':
      // i18n-new: under a map of spatial values; Z (height) and M (measure) coordinates are not drawn
      return fill(t('%1$d value(s) drawn without their Z or M coordinates.'), n)
    case 'unknown-srid': {
      // i18n-new: under a map of spatial values; the reference system (SRID) is not in spatial_ref_sys
      const text = t(
        '%1$d value(s) in a reference system the server does not know: drawn as plain coordinates.',
      )
      return fill(text, n)
    }
    case 'not-drawable':
      // i18n-new: under a map of spatial values; surface types such as TIN cannot be drawn here
      return fill(t('%1$d value(s) of a type this map cannot draw (surfaces, triangles).'), n)
  }
}

/**
 * The spatial values of the rows shown, drawn (docs/architecture/18-multi-engine.md#postgis). The
 * action exists when a column of the page holds spatial values as the text of their bytes; the
 * server prepares them for display and nothing stored is changed.
 */
export function SpatialMapButton({
  ns,
  columns,
  records,
}: {
  ns: ObjectRef
  columns: readonly ColumnMeta[]
  records: readonly Row[]
}) {
  const [open, setOpen] = useState(false)
  const candidates = useMemo(() => spatialColumns(columns, records), [columns, records])
  if (candidates.length === 0) return null
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} data-testid="engine-spatial-map">
        {t('Visualize GIS data')}
      </Button>
      {open && (
        <SpatialMapDialog
          ns={ns}
          columns={columns}
          records={records}
          candidates={candidates}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function SpatialMapDialog({
  ns,
  columns,
  records,
  candidates,
  onClose,
}: {
  ns: ObjectRef
  columns: readonly ColumnMeta[]
  records: readonly Row[]
  candidates: readonly number[]
  onClose: () => void
}) {
  const [picked, setPicked] = useState(candidates[0] ?? 0)
  const column = candidates.includes(picked) ? picked : (candidates[0] ?? 0)
  const [label, setLabel] = useState(-1)
  const values = useMemo(() => mapValues(records, column), [records, column])
  const q = useQuery({
    queryKey: qk.engineSpatialDisplay(ns, values),
    queryFn: () => engineApi.spatialDisplay(ns, values),
    staleTime: 0,
    gcTime: 0,
  })
  const data = useMemo(
    () =>
      q.data === undefined
        ? null
        : mapData(
            q.data.items,
            records.map((r) => (label < 0 ? '' : labelOf(r.values[label]))),
          ),
    [q.data, records, label],
  )
  const shapes = useMemo(() => (data === null ? [] : svgShapes(data.rows, WIDTH, HEIGHT)), [data])
  const olData = useMemo(() => (data === null ? null : olDataset(data.rows, WIDTH, HEIGHT)), [data])
  // the base map only when every value drawn is in a reference system it knows
  const [wanted, setWanted] = useState(true)
  const base = wanted && data !== null && data.mappable
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" aria-describedby={undefined} closeLabel={t('Close')}>
        <DialogHeader>
          <DialogTitle>{t('Display GIS Visualization')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-3 text-sm" data-testid="engine-spatial-dialog">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label className="mb-1 block" htmlFor="engine-spatial-column">
                  {t('Spatial column')}
                </label>
                <NativeSelect
                  id="engine-spatial-column"
                  value={String(column)}
                  onChange={(e) => setPicked(Number(e.target.value))}
                >
                  {candidates.map((i) => (
                    <option key={i} value={i}>
                      {columns[i]?.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div>
                <label className="mb-1 block" htmlFor="engine-spatial-label">
                  {t('Label column')}
                </label>
                <NativeSelect
                  id="engine-spatial-label"
                  value={String(label)}
                  onChange={(e) => setLabel(Number(e.target.value))}
                >
                  <option value="-1">{t('-- None --')}</option>
                  {columns.map((c, i) =>
                    c.rep === 'geometry' || c.rep === 'bytes' ? null : (
                      // biome-ignore lint/suspicious/noArrayIndexKey: the columns of a result are positional and may share a name
                      <option key={i} value={i}>
                        {c.name}
                      </option>
                    ),
                  )}
                </NativeSelect>
              </div>
              <Label className="flex items-center gap-2 pb-1">
                <NativeCheckbox
                  role="switch"
                  checked={base}
                  disabled={data === null || !data.mappable}
                  onChange={(e) => setWanted(e.target.checked)}
                  data-testid="engine-spatial-base"
                />
                {t('Use OpenStreetMaps as Base Layer')}
              </Label>
            </div>
            {q.isError ? (
              <EngineErrorBox error={q.error} />
            ) : data === null || olData === null ? (
              <p className="text-fg-muted">{t('Loading…')}</p>
            ) : (
              <>
                {data.drawn === 0 ? (
                  // i18n-new: the map of spatial values has nothing to draw (all values null, empty or undrawable)
                  <MessageBox type="notice">{t('None of the values shown can be drawn.')}</MessageBox>
                ) : (
                  <div className="relative" style={{ height: HEIGHT }} data-testid="engine-spatial-plot">
                    <SvgPlot shapes={shapes} width={WIDTH} height={HEIGHT} hidden={base} />
                    <OlPlot key={JSON.stringify(olData)} data={olData} visible={base} />
                  </div>
                )}
                <ul className="list-disc ps-5 text-fg-muted text-xs" data-testid="engine-spatial-notes">
                  <li>
                    {/* i18n-new: under a map of spatial values; how many values of the rows shown are drawn */}
                    {fill(t('%1$d value(s) of the rows shown are drawn.'), data.drawn)}
                  </li>
                  {records.length > MAP_VALUE_LIMIT && (
                    <li>
                      {/* i18n-new: under a map of spatial values; only the first %1$d rows are sent to the server */}
                      {fill(t('Only the first %1$d rows are considered.'), MAP_VALUE_LIMIT)}
                    </li>
                  )}
                  {[...data.notes].map(([note, n]) => (
                    <li key={note} data-note={note}>
                      {noteText(note, n)}
                    </li>
                  ))}
                  {!data.mappable && data.drawn > 0 && (
                    <li data-note="no-base-map">
                      {/* i18n-new: under a map of spatial values; why the OpenStreetMap layer is not offered */}
                      {t('Some values have no known reference system, so the base map is not offered.')}
                    </li>
                  )}
                </ul>
              </>
            )}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  )
}
