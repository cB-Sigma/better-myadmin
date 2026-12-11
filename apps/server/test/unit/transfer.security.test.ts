import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { UploadLimitError, attachment, expandFilename, uploadBody } from '../../src/engines/transfer.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), areas 3 and 6: the name of
 * a file that is sent, and the reader of a file that is received.
 */
const at = new Date('2026-01-02T03:04:05Z')
const name = (
  template: string,
  values: Partial<Record<'host' | 'verbose' | 'database' | 'table', string>> = {},
) => expandFilename(template, { host: 'h', verbose: '', database: 'd', table: 't', ...values }, at, 'UTC')

const stream = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })
const read = async (
  body: ReadableStream<Uint8Array> | null,
  limits: { maxSize: number; maxDecompressed: number; gzip: boolean },
) => {
  let n = 0
  for await (const chunk of uploadBody(body, limits)) n += chunk.length
  return n
}

describe('the name of a file to download', () => {
  it('has no path, no control character and no quote, whatever the database and the table are called', () => {
    const hostile = [
      '../../etc/passwd',
      '..\\..\\windows\\system32',
      'a/b',
      'a\\b',
      'C:evil',
      'x\r\nSet-Cookie: a=b',
      'x\u0000y',
      '"quoted"',
      '<script>',
      'a|b',
      'a*?b',
      '‮gpj.exe',
      '.',
      '..',
      '',
      ' ',
      'x'.repeat(5000),
      'CON',
      '%2e%2e%2f',
    ]
    for (const value of hostile) {
      for (const template of ['@DATABASE@', '@TABLE@', '@SERVER@-@DATABASE@-@TABLE@', '@VSERVER@', value]) {
        const out = name(template, { database: value, table: value, host: value, verbose: value })
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is looked for
        expect([value.slice(0, 30), /[\u0000-\u001f\u007f/\\:*?"<>|]/.test(out)]).toEqual([
          value.slice(0, 30),
          false,
        ])
        expect(out).not.toBe('')
        expect(out).not.toBe('.')
        expect(out).not.toBe('..')
        expect(out.length).toBeLessThanOrEqual(200)
      }
    }
    // a value is not expanded a second time
    expect(name('@DATABASE@', { database: '@TABLE@', table: 'secret' })).toBe('@TABLE@')
    expect(name('@DATABASE@', { database: '%Y-%m' })).toBe('%Y-%m')
  })

  it('is one header value: no line break, no second parameter', () => {
    for (const filename of [
      'a"; filename="evil.exe',
      'a\r\nX-Evil: 1',
      'a\nb',
      'ünï.sql',
      "a'b;c",
      'a%0d%0ab',
      '\u0000',
    ]) {
      const header = attachment(filename)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is looked for
      expect(/[\u0000-\u001f\u007f]/.test(header)).toBe(false)
      expect(header.startsWith('attachment; filename="')).toBe(true)
      // exactly the two parameters it writes: what a name holds stays inside the quotes
      expect(header).toMatch(/^attachment; filename="[^"\\]*"; filename\*=UTF-8''[^\s;"]*$/)
      const quoted = /filename="([^"]*)"/.exec(header)?.[1] ?? ''
      expect(quoted).not.toContain('"')
      expect(header.endsWith(`filename*=UTF-8''${encodeURIComponent(filename)}`)).toBe(true)
    }
  })
})

describe('the reader of an upload', () => {
  const limits = { maxSize: 1024, maxDecompressed: 4096, gzip: true }

  it('counts the bytes as they come, whatever a header said', async () => {
    expect(await read(stream([new Uint8Array(1024)]), limits)).toBe(1024)
    await expect(read(stream([new Uint8Array(1025)]), limits)).rejects.toBeInstanceOf(UploadLimitError)
    await expect(
      read(stream(Array.from({ length: 2000 }, () => new Uint8Array(1))), limits),
    ).rejects.toMatchObject({
      limit: 'upload',
    })
    expect(await read(null, limits)).toBe(0)
    expect(await read(stream([]), limits)).toBe(0)
  })

  it('stops a compressed file at the decompressed limit, however small it was sent', async () => {
    const bomb = gzipSync(Buffer.alloc(1024 * 1024))
    expect(bomb.length).toBeLessThan(limits.maxSize + 1024)
    const big = { ...limits, maxSize: bomb.length }
    await expect(read(stream([bomb]), big)).rejects.toMatchObject({ limit: 'decompressed' })
    // sent a byte at a time, so that the magic bytes come in two pieces
    const pieces = [...bomb].map((b) => new Uint8Array([b]))
    await expect(read(stream(pieces), big)).rejects.toMatchObject({ limit: 'decompressed' })
    // a file within both limits is read
    const fine = gzipSync(Buffer.alloc(4096, 0x61))
    expect(await read(stream([fine]), limits)).toBe(4096)
  })

  it('a compressed file is not unpacked when compression is off, and a broken one ends with an error', async () => {
    const packed = gzipSync(Buffer.alloc(2048))
    expect(await read(stream([packed]), { ...limits, gzip: false })).toBe(packed.length)
    const broken = packed.subarray(0, packed.length - 6)
    await expect(read(stream([broken]), limits)).rejects.toThrow()
    const garbage = new Uint8Array([0x1f, 0x8b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    await expect(read(stream([garbage]), limits)).rejects.toThrow()
  })
})
