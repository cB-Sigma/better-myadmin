import { describe, expect, it } from 'vitest'
import { PgEngineError, kindOfSqlState, normalisePgError } from '../src/server/errors.ts'
import { atLeast, identityOf, major, pgFlavor } from '../src/server/version.ts'

/** A server error as node-postgres raises it. */
const serverError = (code: string, message: string, extra: Record<string, string> = {}) =>
  Object.assign(new Error(message), { code, severity: 'ERROR', ...extra })

describe('kindOfSqlState', () => {
  it('maps states to kinds', () => {
    const cases: [string, string][] = [
      ['28P01', 'auth'],
      ['28000', 'auth'],
      ['42501', 'permission'],
      ['42601', 'syntax'],
      ['42P01', 'not-found'],
      ['42703', 'not-found'],
      ['3D000', 'not-found'],
      ['3F000', 'not-found'],
      ['42P07', 'conflict'],
      ['40001', 'conflict'],
      ['40P01', 'conflict'],
      ['55P03', 'conflict'],
      ['23505', 'constraint'],
      ['23503', 'constraint'],
      ['23502', 'constraint'],
      ['57014', 'cancelled'],
      ['57P01', 'connection'],
      ['53300', 'connection'],
      ['08006', 'connection'],
      ['25P03', 'timeout'],
      ['22P02', 'invalid-value'],
      ['XX000', 'other'],
    ]
    for (const [state, kind] of cases) expect(kindOfSqlState(state), state).toBe(kind)
  })
})

describe('normalisePgError', () => {
  it('keeps state, zero-based position, detail and hint of a server error', () => {
    const e = normalisePgError(
      serverError('42703', 'column "lable" does not exist', {
        position: '8',
        hint: 'Perhaps you meant "label".',
      }),
      'SELECT lable FROM t',
    )
    expect(e).toEqual({
      engine: 'postgresql',
      kind: 'not-found',
      message: 'column "lable" does not exist',
      detail: null,
      hint: 'Perhaps you meant "label".',
      code: '42703',
      sqlState: '42703',
      position: 7,
      line: null,
      statement: 'SELECT lable FROM t',
      docUrl: 'https://www.postgresql.org/docs/current/errcodes-appendix.html',
    })
    const d = normalisePgError(
      serverError('23505', 'duplicate key', { detail: 'Key (id)=(1) already exists.' }),
    )
    expect(d?.message).toBe('duplicate key')
    expect(d?.detail).toBe('Key (id)=(1) already exists.')
    expect(d?.hint).toBeNull()
    expect(d?.position).toBeNull()
    expect(d?.statement).toBeNull()
  })

  it('normalises the ways a connection is refused', () => {
    const cases: [unknown, string][] = [
      [serverError('28P01', 'password authentication failed for user "x"', { severity: 'FATAL' }), 'auth'],
      [
        serverError(
          '28000',
          'no pg_hba.conf entry for host "10.0.0.1", user "x", database "y", no encryption',
          { severity: 'FATAL' },
        ),
        'auth',
      ],
      [serverError('3D000', 'database "nope" does not exist', { severity: 'FATAL' }), 'not-found'],
      [serverError('53300', 'sorry, too many clients already', { severity: 'FATAL' }), 'connection'],
      [serverError('57P03', 'the database system is starting up', { severity: 'FATAL' }), 'connection'],
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }), 'connection'],
      [Object.assign(new Error('getaddrinfo ENOTFOUND nope'), { code: 'ENOTFOUND' }), 'connection'],
      [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'timeout'],
      [new Error('The server does not support SSL connections'), 'connection'],
      [new Error('self-signed certificate'), 'connection'],
      [new Error('timeout exceeded when trying to connect'), 'timeout'],
      [new Error('Connection terminated unexpectedly'), 'connection'],
      [new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'), 'auth'],
      [new Error('SASL: unsupported mechanism'), 'connection'],
    ]
    for (const [error, kind] of cases) {
      const e = normalisePgError(error)
      expect(e?.kind, (error as Error).message).toBe(kind)
      expect(e?.engine).toBe('postgresql')
    }
  })

  it('passes its own errors through and leaves other things alone', () => {
    const own = new PgEngineError('conflict', 'changed elsewhere', { statement: 'UPDATE …' })
    expect(normalisePgError(own)).toBe(own.engineError)
    expect(own.engineError).toMatchObject({
      engine: 'postgresql',
      kind: 'conflict',
      message: 'changed elsewhere',
      sqlState: null,
    })
    expect(normalisePgError(own.engineError)).toBe(own.engineError)
    expect(normalisePgError(new TypeError('x is not a function'))).toBeNull()
    expect(normalisePgError(null)).toBeNull()
    expect(normalisePgError('text')).toBeNull()
    // a state without a severity is not a server error
    expect(normalisePgError(Object.assign(new Error('odd'), { code: '42601' }))).toBeNull()
  })
})

describe('version', () => {
  it('compares through one helper', () => {
    expect(major(18)).toBe(180000)
    expect(atLeast(180003, major(18))).toBe(true)
    expect(atLeast(170009, major(18))).toBe(false)
    expect(
      atLeast({ flavor: 'postgresql', version: '19.0', versionInt: 190000, comment: '' }, major(19)),
    ).toBe(true)
  })

  it('reads the identity and flavour', () => {
    expect(
      identityOf('17.2 (Debian 17.2-1.pgdg120+1)', '170002', 'PostgreSQL 17.2 on x86_64-pc-linux-gnu'),
    ).toEqual({
      flavor: 'postgresql',
      version: '17.2 (Debian 17.2-1.pgdg120+1)',
      versionInt: 170002,
      comment: 'PostgreSQL 17.2 on x86_64-pc-linux-gnu',
    })
    expect(identityOf('x', 'not a number', '').versionInt).toBe(0)
    expect(pgFlavor('CockroachDB CCL v24.1.0')).toBe('cockroachdb')
    expect(pgFlavor('PostgreSQL 11.2-YB-2.20.1.0-b0 on x86_64')).toBe('yugabytedb')
    expect(pgFlavor('PostgreSQL 8.0.2 on i686-pc-linux-gnu, Redshift 1.0.63269')).toBe('redshift')
    expect(pgFlavor('PostgreSQL 16.4 (EnterpriseDB Advanced Server 16.4.1)')).toBe('edb')
  })
})
