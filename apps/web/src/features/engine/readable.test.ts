import { describe, expect, it } from 'vitest'
import { readableName, readableValue } from './readable.ts'

describe('names of the server, as labels', () => {
  it('knows the keys of the replication state however they are spelled', () => {
    expect(readableName('inRecovery')).toBe('In recovery')
    expect(readableName('in_recovery')).toBe('In recovery')
    expect(readableName('currentLsn')).toBe('Current write position')
    expect(readableName('walLevel')).toBe('WAL level')
  })

  it('knows the columns of the table sizes', () => {
    expect(readableName('total_bytes')).toBe('Total size')
    expect(readableName('last_autovacuum')).toBe('Last autovacuum')
    expect(readableName('xid_age')).toBe('Transaction ID age')
  })

  it('makes words of a name it does not know', () => {
    expect(readableName('toast_bytes')).toBe('Toast size')
    expect(readableName('someNewCounter')).toBe('Some new counter')
    expect(readableName('blks_read')).toBe('Blks read')
  })
})

describe('values of the server, readable', () => {
  it('prints -1 of a connection limit as no limit', () => {
    expect(readableValue('connectionLimit', '-1')).toBe('No limit')
    expect(readableValue('rolconnlimit', '-1')).toBe('No limit')
    expect(readableValue('connection_limit', '10')).toBeNull()
  })

  it('prints -1 of a row estimate as not analysed', () => {
    expect(readableValue('reltuples', '-1')).toBe('Not analysed yet')
    expect(readableValue('estimated_rows', '-1')).toBe('Not analysed yet')
    expect(readableValue('reltuples', '120')).toBeNull()
    // -1 of anything else is a number
    expect(readableValue('xid_age', '-1')).toBeNull()
  })

  it('prints a switch as Yes or No', () => {
    expect(readableValue('in_recovery', 'f')).toBe('No')
    expect(readableValue('inRecovery', 'true')).toBe('Yes')
    expect(readableValue('replayPaused', 't')).toBe('Yes')
    expect(readableValue('autovacuum', 't')).toBe('Yes')
    // a one-letter value of something that is no switch stays
    expect(readableValue('kind', 't')).toBeNull()
    expect(readableValue('index_bytes', 'f')).toBeNull()
  })

  it('prints a count of bytes as a size', () => {
    expect(readableValue('total_bytes', '172032')).toBe('168 kB')
    expect(readableValue('tableBytes', '0')).toBe('0 B')
    expect(readableValue('live_rows', '172032')).toBeNull()
  })
})
