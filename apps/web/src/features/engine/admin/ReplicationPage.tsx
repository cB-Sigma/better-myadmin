import { Loading, PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { CellTable, PropertyValue, Section } from '../objects/forms.tsx'
import { readableName } from '../readable.ts'

/** Replication as the server reports it: its state, then the engine's own tables. Nothing is changed here. */
export default function ReplicationPage({ server }: { server: number }) {
  const root = useMemo(() => ({ server, path: [] }), [server])
  const q = useQuery({ queryKey: adminKey(server, 'replication'), queryFn: () => adminApi.replication(root) })
  return (
    <div className="space-y-4" data-testid="engine-replication">
      <PageHeader>
        <PmaIcon name="s_replication" /> {t('Replication')}
      </PageHeader>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <EngineErrorBox error={q.error} />
      ) : (
        <>
          <Table zebra data-testid="replication-state">
            <tbody>
              {Object.entries(q.data.state).map(([name, value]) => (
                <tr key={name} data-key={name}>
                  <th scope="row" className="text-[13px] font-normal">
                    {readableName(name)}
                  </th>
                  <td className="font-mono text-[13px]">
                    <PropertyValue name={name} cell={value} />
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {q.data.sections.map((s) => (
            <Section key={s.id} title={s.label} testId={`replication-${s.id}`}>
              {/* i18n-new: a replication table (standbys, slots, publications) has no rows */}
              <CellTable columns={s.table.columns} rows={s.table.rows} empty={t('None.')} />
            </Section>
          ))}
        </>
      )}
    </div>
  )
}
