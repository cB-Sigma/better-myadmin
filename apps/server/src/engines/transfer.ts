import type { Readable, Transform } from 'node:stream'
import { crc32, createDeflateRaw, createGunzip, createGzip } from 'node:zlib'
import { strftimeC } from '@bettermyadmin/i18n'

/**
 * What export and import of the engine-neutral API share, whatever the engine: compression of a
 * download as it is produced, the name of the downloaded file, and the body of an upload read as a
 * stream with its limits. Nothing here holds a whole file in memory.
 */

export type Compression = 'none' | 'gzip' | 'zip'

/** Receives a file in pieces; `write` resolves when the piece is accepted (back-pressure). */
export interface ByteSink {
  write(chunk: Uint8Array): Promise<void>
}

/** A sink in front of another one, with an end that flushes what it holds. */
export interface PackingSink {
  write(chunk: string | Uint8Array): Promise<void>
  end(): Promise<void>
}

const bytes = (chunk: string | Uint8Array): Uint8Array =>
  typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk

/** Resolves when a stream takes more, or will never (closed, failed). */
const writable = (z: Transform): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      for (const ev of ['drain', 'close', 'error']) z.off(ev, done)
      resolve()
    }
    for (const ev of ['drain', 'close', 'error']) z.once(ev, done)
  })

/** Writes into a zlib stream and passes what comes out on, one piece at a time. */
function through(z: Transform, out: ByteSink, onOutput: (n: number) => void = () => {}) {
  let failure: Error | null = null
  // output is handed on in order; the producer waits for it at every write
  let tail: Promise<void> = Promise.resolve()
  z.on('data', (piece: Buffer) => {
    onOutput(piece.length)
    tail = tail
      .then(() => out.write(piece))
      .catch((e: Error) => {
        failure ??= e
      })
  })
  z.on('error', (e: Error) => {
    failure ??= e
  })
  return {
    async write(chunk: Uint8Array): Promise<void> {
      if (failure) throw failure
      if (!z.write(chunk)) await writable(z)
      await tail
      if (failure) throw failure
    },
    async end(): Promise<void> {
      if (failure) throw failure
      await new Promise<void>((resolve) => {
        z.once('end', resolve)
        z.once('error', () => resolve())
        z.end()
      })
      await tail
      if (failure) throw failure
    },
  }
}

const ZIP_LIMIT = 0xffffffff

function dosTime(now: Date): { time: number; date: number } {
  const year = Math.max(1980, now.getFullYear())
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
  }
}

/**
 * A ZIP archive with one deflated entry, written as the data arrives: sizes and checksum follow the
 * data (a data descriptor), as every unzip reads. Without the ZIP64 extension: a file of 4 GiB or
 * more is refused while it is written, and gzip has no such limit.
 */
function zipSink(out: ByteSink, entryName: string, now: Date): PackingSink {
  const name = Buffer.from(entryName, 'utf8')
  const { time, date } = dosTime(now)
  let crc = 0
  let size = 0
  let packed = 0
  let started = false
  const deflate = through(createDeflateRaw(), out, (n) => {
    packed += n
  })
  const localHeader = () => {
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4) // version needed
    h.writeUInt16LE(0x0808, 6) // sizes follow the data; the name is UTF-8
    h.writeUInt16LE(8, 8) // deflate
    h.writeUInt16LE(time, 10)
    h.writeUInt16LE(date, 12)
    h.writeUInt16LE(name.length, 26)
    return Buffer.concat([h, name])
  }
  const start = async () => {
    if (started) return
    started = true
    await out.write(localHeader())
  }
  return {
    async write(chunk) {
      const piece = bytes(chunk)
      await start()
      size += piece.length
      if (size > ZIP_LIMIT) throw new RangeError('The file is too large for a ZIP archive; use gzip')
      crc = crc32(piece, crc)
      await deflate.write(piece)
    },
    async end() {
      await start()
      await deflate.end()
      if (packed > ZIP_LIMIT) throw new RangeError('The file is too large for a ZIP archive; use gzip')
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(crc >>> 0, 4)
      descriptor.writeUInt32LE(packed, 8)
      descriptor.writeUInt32LE(size, 12)
      const central = Buffer.alloc(46)
      central.writeUInt32LE(0x02014b50, 0)
      central.writeUInt16LE(20, 4) // made by
      central.writeUInt16LE(20, 6) // version needed
      central.writeUInt16LE(0x0808, 8)
      central.writeUInt16LE(8, 10)
      central.writeUInt16LE(time, 12)
      central.writeUInt16LE(date, 14)
      central.writeUInt32LE(crc >>> 0, 16)
      central.writeUInt32LE(packed, 20)
      central.writeUInt32LE(size, 24)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt32LE(0x20, 38) // the 'archive' attribute
      central.writeUInt32LE(0, 42) // the entry starts the file
      const centralStart = 30 + name.length + packed + 16
      const end = Buffer.alloc(22)
      end.writeUInt32LE(0x06054b50, 0)
      end.writeUInt16LE(1, 8)
      end.writeUInt16LE(1, 10)
      end.writeUInt32LE(46 + name.length, 12)
      end.writeUInt32LE(centralStart, 16)
      if (centralStart > ZIP_LIMIT) throw new RangeError('The file is too large for a ZIP archive; use gzip')
      await out.write(Buffer.concat([descriptor, central, name, end]))
    },
  }
}

/** The sink a producer writes plain text or bytes to; what reaches `out` is the packed file. */
export function packingSink(
  out: ByteSink,
  compression: Compression,
  entryName: string,
  now = new Date(),
): PackingSink {
  if (compression === 'zip') return zipSink(out, entryName, now)
  if (compression === 'gzip') {
    const gz = through(createGzip(), out)
    return { write: (chunk) => gz.write(bytes(chunk)), end: () => gz.end() }
  }
  return { write: (chunk) => out.write(bytes(chunk)), end: async () => {} }
}

export const COMPRESSION_SUFFIX: Record<Compression, string> = { none: '', gzip: '.gz', zip: '.zip' }
export const COMPRESSION_MIME: Record<Compression, string | null> = {
  none: null,
  gzip: 'application/gzip',
  zip: 'application/zip',
}

/**
 * A file name from a template: strftime sequences, then `@SERVER@`, `@VERBOSE@`, `@VSERVER@`,
 * `@DATABASE@` and `@TABLE@` (the placeholders of the MySQL export's templates that mean something
 * for every engine). What a file system or a header cannot carry is replaced.
 */
export function expandFilename(
  template: string,
  values: { host: string; verbose: string; database: string; table: string },
  now: Date,
  timeZone: string,
): string {
  const replace: Record<string, string> = {
    '@SERVER@': values.host,
    '@VERBOSE@': values.verbose,
    '@VSERVER@': values.verbose === '' ? values.host : values.verbose,
    '@DATABASE@': values.database,
    '@TABLE@': values.table,
  }
  const expanded = strftimeC(template, Math.floor(now.getTime() / 1000), timeZone).replace(
    /@(?:SERVER|VERBOSE|VSERVER|DATABASE|TABLE)@/g,
    (m) => replace[m] ?? m,
  )
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const safe = expanded.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim()
  return (safe === '' || safe === '.' || safe === '..' ? 'export' : safe).slice(0, 200)
}

export const attachment = (filename: string): string =>
  `attachment; filename="${filename.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`

/** An upload ended before its end: over a limit. */
export class UploadLimitError extends Error {
  readonly limit: 'upload' | 'decompressed'
  constructor(limit: 'upload' | 'decompressed') {
    super(limit === 'upload' ? 'The upload is too large' : 'The decompressed upload is too large')
    this.name = 'UploadLimitError'
    this.limit = limit
  }
}

async function* limited(
  source: AsyncIterable<Uint8Array>,
  max: number,
  limit: 'upload' | 'decompressed',
): AsyncIterable<Uint8Array> {
  let seen = 0
  for await (const chunk of source) {
    seen += chunk.length
    if (seen > max) throw new UploadLimitError(limit)
    yield chunk
  }
}

async function* webStream(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value.length > 0) yield value
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

/**
 * The body of an upload as it arrives: at most `maxSize` bytes are read, and a gzip file (known by
 * its first two bytes) is read through, up to `maxDecompressed` bytes of content.
 */
export async function* uploadBody(
  body: ReadableStream<Uint8Array> | null,
  limits: { maxSize: number; maxDecompressed: number; gzip: boolean },
): AsyncIterable<Uint8Array> {
  if (body === null) return
  const raw = limited(webStream(body), limits.maxSize, 'upload')[Symbol.asyncIterator]()
  // the first bytes decide; a first piece of one byte is joined with the next
  let head: Uint8Array = new Uint8Array(0)
  let ended = false
  while (head.length < 2 && !ended) {
    const next = await raw.next()
    if (next.done) ended = true
    else head = head.length === 0 ? next.value : Buffer.concat([head, next.value])
  }
  const first = head
  const rest: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: () => (ended ? Promise.resolve({ done: true, value: undefined }) : raw.next()),
      return: async () => {
        await raw.return?.()
        return { done: true, value: undefined }
      },
    }),
  }
  async function* whole(): AsyncIterable<Uint8Array> {
    if (first.length > 0) yield first
    yield* rest
  }
  if (!(limits.gzip && first.length >= 2 && first[0] === 0x1f && first[1] === 0x8b)) {
    yield* whole()
    return
  }
  const gunzip = createGunzip()
  const feeding = (async () => {
    try {
      for await (const chunk of whole()) {
        if (gunzip.destroyed) return
        if (!gunzip.write(chunk)) await writable(gunzip)
      }
      if (!gunzip.destroyed) gunzip.end()
    } catch (e) {
      gunzip.destroy(e as Error)
    }
  })()
  try {
    yield* limited(gunzip as Readable as AsyncIterable<Uint8Array>, limits.maxDecompressed, 'decompressed')
  } finally {
    gunzip.destroy()
    await feeding
  }
}
