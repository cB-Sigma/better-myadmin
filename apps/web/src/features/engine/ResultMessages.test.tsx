import type { EngineMessage } from '@bettermyadmin/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ResultHeading, ResultMessages, rowsText } from './ResultMessages.tsx'

const entries = (html: string) =>
  [...html.matchAll(/<li[^>]*data-kind="([a-z]+)"[^>]*>([\s\S]*?)<\/li>/g)].map((m) => [
    m[1],
    (m[2] ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#x27;/g, "'")
      .replace(/\s+/g, ' ')
      .trim(),
  ])

const messages: EngineMessage[] = [
  { kind: 'info', text: 'starting' },
  { kind: 'affected', rows: 3 },
  { kind: 'result', set: 0, rows: 2, hasMore: false },
  {
    kind: 'error',
    text: "Invalid object name 'nope'.",
    code: '208',
    label: 'Msg 208, Level 16, State 1, Line 3',
    line: 3,
    scriptLine: 12,
  },
  { kind: 'warning', text: 'careful', label: 'Msg 50000, Level 5, State 1, Line 4' },
  { kind: 'result', set: 1, rows: 250, hasMore: true },
  { kind: 'affected', rows: 1 },
]

describe('the messages of a batch', () => {
  it('lists what the server said in its order, failures under the heading of its tools', () => {
    const html = renderToStaticMarkup(<ResultMessages messages={messages} onGoToLine={() => {}} />)
    expect(entries(html)).toEqual([
      ['info', 'starting'],
      ['affected', '3 rows affected.'],
      ['result', 'Result 1: 2 rows'],
      ['error', "Msg 208, Level 16, State 1, Line 3 — line 12 of the script Invalid object name 'nope'."],
      ['warning', 'Msg 50000, Level 5, State 1, Line 4 careful'],
      ['result', 'Result 2: first 250 rows'],
      ['affected', '1 row affected.'],
    ])
    // the failure names a line of the script: a button goes there
    expect(html).toMatch(/data-kind="error" data-line="12"/)
    expect(html).toMatch(/data-testid="engine-message-goto"/)
  })

  it('does not repeat a line that is the same in the batch and in the script', () => {
    const html = renderToStaticMarkup(
      <ResultMessages
        messages={[
          { kind: 'error', text: 'boom', label: 'Msg 1, Level 16, State 1, Line 2', line: 2, scriptLine: 2 },
        ]}
      />,
    )
    expect(entries(html)).toEqual([['error', 'Msg 1, Level 16, State 1, Line 2 boom']])
    // nowhere to go without an editor
    expect(html).not.toMatch(/engine-message-goto/)
  })

  it('shows a failure without a place as text', () => {
    const html = renderToStaticMarkup(
      <ResultMessages
        messages={[{ kind: 'error', text: 'in a procedure', code: '50000', line: null, scriptLine: null }]}
        onGoToLine={() => {}}
      />,
    )
    expect(entries(html)).toEqual([['error', '[50000] in a procedure']])
    expect(html).not.toMatch(/engine-message-goto/)
  })

  it('says that the batch completed when the server said nothing', () => {
    const html = renderToStaticMarkup(<ResultMessages messages={[]} />)
    expect(entries(html)).toEqual([['done', 'Commands completed successfully.']])
  })

  it('counts rows', () => {
    expect(rowsText(1, false)).toBe('1 row')
    expect(rowsText(1000, true)).toBe('first 1,000 rows')
  })
})

describe('the heading of one of several results', () => {
  it('has its number and its rows', () => {
    const html = renderToStaticMarkup(<ResultHeading number={1} of={3} rows={2} />)
    expect(
      html
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Result 1 of 3 2 rows')
    // the last result has a bar of its own that counts its rows
    const last = renderToStaticMarkup(<ResultHeading number={3} of={3} />)
    expect(
      last
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Result 3 of 3')
  })
})
