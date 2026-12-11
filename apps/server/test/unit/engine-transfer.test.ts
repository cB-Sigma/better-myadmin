import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  type ByteSink,
  UploadLimitError,
  attachment,
  expandFilename,
  packingSink,
  uploadBody,
} from '../../src/engines/transfer.ts'

/** The helpers of the neutral export and import routes: packing, file names, the upload reader. */
function collector(): ByteSink & { bytes(): Buffer } {
  const parts: Uint8Array[] = []
  return {
    async write(chunk) {
      parts.push(chunk)
    },
    bytes: () => Buffer.concat(parts),
  }
}

const stream = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })

async function read(body: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = []
  for await (const c of body) parts.push(c)
  return Buffer.concat(parts).toString('utf8')
}

describe('packing an export', () => {
  const text = `-- dump\n${'INSERT INTO t VALUES (1);\n'.repeat(2000)}`

  it('passes the bytes through without compression', async () => {
    const out = collector()
    const sink = packingSink(out, 'none', 'd.sql')
    await sink.write('a')
    await sink.write(Buffer.from('é'))
    await sink.end()
    expect(out.bytes().toString('utf8')).toBe('aé')
  })

  it('writes a gzip stream', async () => {
    const out = collector()
    const sink = packingSink(out, 'gzip', 'd.sql')
    await sink.write(text.slice(0, 100))
    await sink.write(text.slice(100))
    await sink.end()
    expect(gunzipSync(out.bytes()).toString('utf8')).toBe(text)
  })

  it('writes a zip archive with one entry that an unzip reads', async () => {
    const out = collector()
    const sink = packingSink(out, 'zip', 'd.sql', new Date(Date.UTC(2026, 0, 2, 3, 4, 6)))
    await sink.write(text)
    await sink.end()
    const zip = out.bytes()
    // local header, then the central directory, then the end record
    expect(zip.readUInt32LE(0)).toBe(0x04034b50)
    const end = zip.length - 22
    expect(zip.readUInt32LE(end)).toBe(0x06054b50)
    expect(zip.readUInt16LE(end + 10)).toBe(1)
    const central = zip.readUInt32LE(end + 16)
    expect(zip.readUInt32LE(central)).toBe(0x02014b50)
    const compressed = zip.readUInt32LE(central + 20)
    expect(zip.readUInt32LE(central + 24)).toBe(Buffer.byteLength(text))
    const nameLength = zip.readUInt16LE(central + 28)
    expect(zip.subarray(central + 46, central + 46 + nameLength).toString('utf8')).toBe('d.sql')
    const data = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28)
    expect(inflateRawSync(zip.subarray(data, data + compressed)).toString('utf8')).toBe(text)
  })
})

describe('file names', () => {
  const values = { host: 'db1', verbose: 'Main', database: 'shop', table: 'orders' }
  const now = new Date(Date.UTC(2026, 2, 4, 12, 0, 0))

  it('expand the placeholders and the date', () => {
    expect(expandFilename('@DATABASE@_@TABLE@_%Y-%m-%d', values, now, 'UTC')).toBe('shop_orders_2026-03-04')
    expect(expandFilename('@SERVER@', values, now, 'UTC')).toBe('db1')
  })

  it('are sent in a header a browser reads, whatever is in them', () => {
    expect(attachment('a "b" é.sql')).toBe(
      `attachment; filename="a _b_ _.sql"; filename*=UTF-8''${encodeURIComponent('a "b" é.sql')}`,
    )
  })
})

describe('reading an upload', () => {
  const limits = { maxSize: 1 << 20, maxDecompressed: 1 << 20, gzip: true }

  it('yields a plain body as it is, and nothing for none', async () => {
    expect(await read(uploadBody(stream(Buffer.from('select'), Buffer.from(' 1')), limits))).toBe('select 1')
    expect(await read(uploadBody(null, limits))).toBe('')
  })

  it('reads through gzip, recognised by its first bytes even when they arrive apart', async () => {
    const zipped = gzipSync('select 2')
    expect(await read(uploadBody(stream(zipped.subarray(0, 1), zipped.subarray(1)), limits))).toBe('select 2')
  })

  it('stops at the upload limit and at the decompressed limit', async () => {
    await expect(
      read(uploadBody(stream(Buffer.alloc(100)), { ...limits, maxSize: 10 })),
    ).rejects.toMatchObject({
      name: 'UploadLimitError',
      limit: 'upload',
    })
    const bomb = gzipSync(Buffer.alloc(100_000))
    const reading = read(uploadBody(stream(bomb), { ...limits, maxDecompressed: 1000 }))
    await expect(reading).rejects.toBeInstanceOf(UploadLimitError)
    await expect(reading).rejects.toMatchObject({ limit: 'decompressed' })
  })
})
