import { describe, expect, it } from 'vitest'
import type { CopyInSink, DumpConnection } from '../src/conn.ts'
import { LoadError, copyDirection, load } from '../src/load.ts'

/** A connection that records what it is sent; a statement containing FAIL is refused. */
function recorder() {
  const log: string[] = []
  const conn: DumpConnection = {
    async query(text) {
      if (text.includes('FAIL')) throw Object.assign(new Error('refused'), { code: 'XX000', position: '3' })
      log.push(`Q ${text}`)
      return []
    },
    copyOut() {
      throw new Error('not used')
    },
    copyIn(sql): CopyInSink {
      let data = ''
      const failing = sql.includes('FAIL')
      return {
        async write(chunk) {
          if (failing) throw new Error('COPY refused')
          data += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        },
        async end() {
          if (failing) throw new Error('COPY refused')
          log.push(`C ${sql} <${data}>`)
          return null
        },
        async abort(reason) {
          log.push(`A ${sql} (${reason})`)
        },
      }
    },
  }
  return { conn, log }
}

const DUMP = [
  '--',
  '-- PostgreSQL database dump',
  '--',
  '',
  '\\restrict AbC123',
  '',
  "SET client_encoding = 'UTF8';",
  "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT 'a;b'; $$;",
  'CREATE TABLE t (a integer, b text);',
  'COPY t (a, b) FROM stdin;',
  '1\tx;y',
  '2\t\\\\.',
  '\\.',
  '',
  "INSERT INTO t VALUES (3, 'semi;colon'), (4, E'back\\\\slash');",
  'COPY empty (a) FROM stdin;',
  '\\.',
  '',
  '\\unrestrict AbC123',
  '',
].join('\n')

const EXPECTED = [
  // the comment before a backslash command belongs to nothing
  "Q SET client_encoding = 'UTF8'",
  "Q CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT 'a;b'; $$",
  'Q CREATE TABLE t (a integer, b text)',
  'C COPY t (a, b) FROM stdin <1\tx;y\n2\t\\\\.\n>',
  "Q INSERT INTO t VALUES (3, 'semi;colon'), (4, E'back\\\\slash')",
  'C COPY empty (a) FROM stdin <>',
]

describe('copyDirection', () => {
  it('tells COPY from and to the client from everything else', () => {
    expect(copyDirection('COPY t (a, b) FROM stdin')).toBe('in')
    expect(copyDirection('/* c */ copy "t" from STDIN with (format csv)')).toBe('in')
    expect(copyDirection('COPY t TO STDOUT')).toBe('out')
    expect(copyDirection('COPY (SELECT 1 FROM stdin) TO STDOUT')).toBe('out')
    expect(copyDirection("COPY t FROM '/tmp/file'")).toBeNull()
    expect(copyDirection('SELECT 1 FROM stdin')).toBeNull()
    expect(copyDirection('INSERT INTO copy VALUES (1)')).toBeNull()
  })
})

describe('load', () => {
  it('sends statements one at a time and COPY data through the sink', async () => {
    const { conn, log } = recorder()
    const result = await load(conn, DUMP)
    expect(log).toEqual(EXPECTED)
    expect(result).toEqual({ bytes: Buffer.byteLength(DUMP), statements: 6, rows: 2, errors: 0, issues: [] })
  })

  it('does the same whatever the size of the pieces it is given', async () => {
    for (const size of [1, 2, 3, 5, 8, 13, 64]) {
      const { conn, log } = recorder()
      const parts: string[] = []
      for (let i = 0; i < DUMP.length; i += size) parts.push(DUMP.slice(i, i + size))
      await load(conn, parts)
      expect(log).toEqual(EXPECTED)
    }
    const { conn, log } = recorder()
    await load(conn, Buffer.from(`\uFEFF${DUMP.replaceAll('\n', '\r\n')}`))
    expect(log.map((l) => l.replaceAll('\r\n', '\n'))).toEqual(EXPECTED)
  })

  it('runs a last statement that has no semicolon and data that has no end marker', async () => {
    const { conn, log } = recorder()
    await load(conn, 'SELECT 1;\nSELECT 2')
    expect(log).toEqual(['Q SELECT 1', 'Q SELECT 2'])
    log.length = 0
    await load(conn, ['COPY t FROM stdin;\n1\n', '2'])
    expect(log).toEqual(['C COPY t FROM stdin <1\n2>'])
  })

  it('stops at the first error with the line it is on', async () => {
    const { conn, log } = recorder()
    const script = 'SELECT 1;\n\n-- a comment\nSELECT FAIL;\nSELECT 3;\n'
    const error = await load(conn, script).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(LoadError)
    expect((error as LoadError).issue).toEqual({
      message: 'refused',
      code: 'XX000',
      position: 3,
      line: 4,
      statement: '-- a comment\nSELECT FAIL',
    })
    expect((error as LoadError).progress.statements).toBe(1)
    expect(log).toEqual(['Q SELECT 1'])
  })

  it('or goes on, skipping the data of a COPY the server refused', async () => {
    const { conn, log } = recorder()
    const script = 'SELECT FAIL;\nCOPY FAIL FROM stdin;\n1\n2\n\\.\nSELECT 2;\n\\gset\nSELECT 3 \\g\n'
    for (const source of [script, script.split('')]) {
      log.length = 0
      const result = await load(conn, source, { onError: 'continue', maxErrors: 2 })
      expect(log).toEqual(['Q SELECT 2', 'Q SELECT 3'])
      expect(result.errors).toBe(3)
      expect(result.issues.map((i) => [i.line, i.message])).toEqual([
        [1, 'refused'],
        [2, 'COPY refused'],
      ])
    }
  })

  it('wraps the script in one transaction and rolls it back on an error', async () => {
    const { conn, log } = recorder()
    await load(conn, 'SELECT 1;', { singleTransaction: true })
    expect(log).toEqual(['Q BEGIN', 'Q SELECT 1', 'Q COMMIT'])
    log.length = 0
    await expect(
      load(conn, 'SELECT 1; SELECT FAIL; SELECT 2;', { singleTransaction: true, onError: 'continue' }),
    ).rejects.toThrow('line 1: refused')
    expect(log).toEqual(['Q BEGIN', 'Q SELECT 1', 'Q ROLLBACK'])
  })

  it('fails the COPY in progress when it is cancelled', async () => {
    const { conn, log } = recorder()
    const stop = new AbortController()
    const source = (async function* () {
      yield 'SELECT 1;\nCOPY t FROM stdin;\n1\n'
      stop.abort(new Error('stop'))
      yield '2\n\\.\nSELECT 2;\n'
    })()
    await expect(load(conn, source, { signal: stop.signal })).rejects.toThrow('stop')
    expect(log).toEqual(['Q SELECT 1', 'A COPY t FROM stdin (the load was stopped)'])
  })

  it('handles the backslash commands a dump can hold', async () => {
    const { conn, log } = recorder()
    await expect(load(conn, '\\connect other\nSELECT 1;')).rejects.toThrow(/changes database/)
    await load(conn, '\\c other\n\\set ON_ERROR_STOP on\n\\echo hello\nSELECT 1;', { connect: 'ignore' })
    expect(log).toEqual(['Q SELECT 1'])
    await expect(load(conn, '\\copy t from stdin\n1\n\\.\nSELECT 2;')).rejects.toThrow(/\\copy/)
    log.length = 0
    const result = await load(conn, '\\copy t from stdin\n1\n\\.\nSELECT 2;', { onError: 'continue' })
    expect(log).toEqual(['Q SELECT 2'])
    expect(result.errors).toBe(1)
    await expect(load(conn, 'COPY t TO STDOUT;')).rejects.toThrow(/nowhere to send/)
  })

  it('reports progress', async () => {
    const { conn } = recorder()
    const seen: Array<[number, number]> = []
    await load(conn, DUMP, { onProgress: (p) => seen.push([p.statements, p.rows]) })
    expect(seen[seen.length - 1]).toEqual([6, 2])
    expect(seen.length).toBeGreaterThan(6)
  })
})
