import { engineError } from '@bettermyadmin/engine-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ApiError } from '../../lib/api.ts'
import { EngineErrorBox, errorParts, isBusy } from './common.tsx'

const locked = engineError({ engine: 'sqlite', kind: 'busy', message: 'database is locked', code: '5' })
const syntax = engineError({ engine: 'sqlite', kind: 'syntax', message: 'near "FORM": syntax error' })

describe('an error that says the database is locked', () => {
  it('is told from any other, as an error of a statement and as the answer of a request', () => {
    expect(isBusy(locked)).toBe(true)
    expect(isBusy(syntax)).toBe(false)
    expect(isBusy(new Error('database is locked'))).toBe(false)
    const refused = new ApiError(503, {
      code: 'ENGINE_ERROR',
      message: 'database is locked',
      kind: 'busy',
    } as ApiError['envelope'])
    expect(isBusy(refused)).toBe(true)
    expect(errorParts(refused).kind).toBe('busy')
    expect(errorParts(new Error('x')).kind).toBeNull()
  })

  it('is said in plain words over the engine own message, with a way to try again', () => {
    const html = renderToStaticMarkup(<EngineErrorBox error={locked} onRetry={() => {}} />)
    expect(html).toContain('data-testid="engine-busy"')
    expect(html).toContain('The database is busy (locked by another connection); try again.')
    expect(html).toContain('database is locked')
    expect(html).toContain('data-testid="engine-retry"')
    expect(html).toContain('data-kind="busy"')
  })

  it('offers no button where the page gave no way to make the request again', () => {
    const html = renderToStaticMarkup(<EngineErrorBox error={locked} />)
    expect(html).toContain('data-testid="engine-busy"')
    expect(html).not.toContain('engine-retry')
  })

  it('leaves every other error as it was', () => {
    const html = renderToStaticMarkup(<EngineErrorBox error={syntax} onRetry={() => {}} />)
    expect(html).not.toContain('engine-busy')
    expect(html).not.toContain('engine-retry')
    expect(html).toContain('syntax error')
  })
})
