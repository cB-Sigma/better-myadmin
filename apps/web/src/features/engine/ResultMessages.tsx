import type { EngineMessage, EngineResultSet } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import { ngettext, t } from '../../lib/i18n'
import { type GridRecord, RecordGrid } from './RecordGrid.tsx'
import { fill } from './common.tsx'
import { cutByRow } from './results.ts'

/** How many rows a result has, or that only its first rows are here. */
export const rowsText = (rows: number, hasMore: boolean): string =>
  hasMore
    ? fill(
        // i18n-new: a result of a batch has more rows than the page shows; %1$d is how many are shown
        ngettext('first %1$d row', 'first %1$d rows', rows),
        rows,
      )
    : fill(
        // i18n-new: how many rows a query result has
        ngettext('%1$d row', '%1$d rows', rows),
        rows,
      )

/**
 * What the server said while a unit of a script ran, in its order (`EngineStatementResult.messages`,
 * for an engine with the capability `query.messages`): what the script printed, how many rows each
 * statement changed, where each result came, and every failure under the heading the server's own
 * tools give it. A failure that names a line of the script is a button that goes there.
 */
export function ResultMessages({
  messages,
  onGoToLine,
  onShowResult,
}: {
  messages: readonly EngineMessage[]
  onGoToLine?: ((line: number) => void) | undefined
  /** Shows the result a message stands for; absent: the entry is text. */
  onShowResult?: ((set: number) => void) | undefined
}) {
  const failed = messages.some((m) => m.kind === 'error')
  return (
    <ol
      className={`divide-y divide-border rounded-(--radius) border font-mono text-[12.5px] ${
        failed ? 'border-error/40' : 'border-border'
      }`}
      data-testid="engine-messages"
      // i18n-new: name of the list of what the server said while a batch ran (as the Messages tab of SQL Server's tools)
      aria-label={t('Messages')}
    >
      {messages.length === 0 && (
        <li className="px-3 py-1.5 text-fg-muted" data-testid="engine-message" data-kind="done">
          {/* i18n-new: a batch ran and the server said nothing (SQL Server's tools print the same words) */}
          {t('Commands completed successfully.')}
        </li>
      )}
      {messages.map((m, i) => {
        // messages are positional
        const key = i
        if (m.kind === 'affected')
          return (
            <li key={key} className="px-3 py-1.5" data-testid="engine-message" data-kind="affected">
              {fill(ngettext('%1$d row affected.', '%1$d rows affected.', m.rows), m.rows)}
            </li>
          )
        if (m.kind === 'result') {
          // i18n-new: in the messages of a batch, where one of its results came; %1$d is its number, %2$s how many rows
          const text = t('Result %1$d: %2$s', m.set + 1, rowsText(m.rows, m.hasMore))
          return (
            <li
              key={key}
              className="px-3 py-1.5 text-fg-muted"
              data-testid="engine-message"
              data-kind="result"
            >
              {onShowResult !== undefined ? (
                <button
                  type="button"
                  className="cursor-pointer text-accent hover:underline"
                  onClick={() => onShowResult(m.set)}
                >
                  {text}
                </button>
              ) : (
                text
              )}
            </li>
          )
        }
        if (m.kind === 'error') {
          const line = m.scriptLine ?? null
          const heading = (
            <>
              {m.label ?? (m.code !== undefined ? `[${m.code}]` : '')}
              {line !== null && line !== m.line && (
                <span className="opacity-80">
                  {' — '}
                  {/* i18n-new: after the heading of an error of a batch: the line of the whole script it is on */}
                  {t('line %d of the script', line)}
                </span>
              )}
            </>
          )
          const body = (
            <>
              <span className="block text-xs">{heading}</span>
              <span className="block whitespace-pre-wrap break-words">{m.text}</span>
            </>
          )
          return (
            <li
              key={key}
              className="border-error border-s-4 px-3 py-1.5 text-error"
              data-testid="engine-message"
              data-kind="error"
              data-line={line ?? undefined}
            >
              {line !== null && onGoToLine !== undefined ? (
                <button
                  type="button"
                  className="block w-full cursor-pointer text-start hover:underline"
                  // i18n-new: tooltip of an error in the messages of a batch: a click selects its line in the editor
                  title={t('Go to line %d in the editor', line)}
                  onClick={() => onGoToLine(line)}
                  data-testid="engine-message-goto"
                >
                  {body}
                </button>
              ) : (
                body
              )}
            </li>
          )
        }
        return (
          <li
            key={key}
            className={`px-3 py-1.5 ${m.kind === 'warning' ? 'border-warning border-s-4' : ''}`}
            data-testid="engine-message"
            data-kind={m.kind}
          >
            {m.label !== undefined && <span className="block text-fg-muted text-xs">{m.label}</span>}
            <span className="block whitespace-pre-wrap break-words">{m.text === '' ? ' ' : m.text}</span>
          </li>
        )
      })}
    </ol>
  )
}

/**
 * One of the results a unit returned before its last (`EngineStatementResult.earlier`): shown as it
 * came, not paged, sorted or edited — the statement that made it is somewhere in the batch.
 */
export function EarlierResult({
  set,
  number,
  of,
}: {
  set: EngineResultSet
  /** From 1. */
  number: number
  of: number
}) {
  const cut = set.truncated !== undefined ? cutByRow(set.truncated, set.rows.length) : null
  const records: GridRecord[] = set.rows.map((values, i) => ({
    id: null,
    values: values as Cell[],
    truncated: cut?.[i]?.flatMap((c) => (set.columns[c] !== undefined ? [[set.columns[c].name]] : [])),
  }))
  return (
    <section className="space-y-1" data-testid="engine-result-set" data-set={number - 1}>
      <ResultHeading number={number} of={of} rows={set.rows.length} hasMore={set.hasMore} />
      <RecordGrid
        columns={set.columns as readonly ColumnMeta[]}
        records={records}
        container={null}
        can={{ update: false, delete: false, insert: false }}
        cutLocked
        testId="engine-result-grid"
      />
    </section>
  )
}

/** "Result 2 of 3", and its rows when the result has no bar of its own that says so. */
export function ResultHeading({
  number,
  of,
  rows,
  hasMore = false,
}: {
  number: number
  of: number
  rows?: number
  hasMore?: boolean
}) {
  return (
    <h4 className="flex items-baseline gap-2 font-semibold text-[13px]" data-testid="engine-result-heading">
      {/* i18n-new: heading of one of several results a batch returned: its number and how many there are */}
      {t('Result %1$d of %2$d', number, of)}
      {rows !== undefined && (
        <span className="font-normal text-fg-muted" data-testid="engine-result-set-count">
          {rowsText(rows, hasMore)}
        </span>
      )}
    </h4>
  )
}
