import { crc32, deflateRawSync } from 'node:zlib'

const DOS_TIME = (now: Date) => {
  const year = Math.max(now.getFullYear(), 1980)
  return (
    (((year - 1980) << 25) |
      ((now.getMonth() + 1) << 21) |
      (now.getDate() << 16) |
      (now.getHours() << 11) |
      (now.getMinutes() << 5) |
      (now.getSeconds() >> 1)) >>>
    0
  )
}

/** The most text deflated at once: a file larger than this becomes several entries' worth of work, not memory. */
const BLOCK = 4 * 1024 * 1024

/**
 * A ZIP archive written as it is produced: `file(name)` starts an entry, `data(text)` adds to it,
 * `end()` closes the archive. An entry's text is deflated in blocks and its sizes follow it in a
 * data descriptor, so no entry is held whole in memory. Entries and the archive stay below 4 GB
 * (no ZIP64).
 */
export class ZipStream {
  readonly #time: number
  #offset = 0
  #central: Buffer[] = []
  #entry: { name: Buffer; offset: number; crc: number; size: number; csize: number } | null = null
  #pending: Buffer[] = []
  #pendingSize = 0

  constructor(now = new Date()) {
    this.#time = DOS_TIME(now)
  }

  #emit(b: Buffer): Buffer {
    this.#offset += b.length
    return b
  }

  /** Deflates what is pending as one or more non-final stored-or-deflated blocks. */
  #drain(final: boolean): Buffer[] {
    const e = this.#entry
    if (e === null) return []
    const raw = Buffer.concat(this.#pending)
    this.#pending = []
    this.#pendingSize = 0
    e.crc = crc32(raw, e.crc) >>> 0
    e.size += raw.length
    // each block is a complete deflate stream cut before its final marker: Z_SYNC_FLUSH keeps the
    // stream open (an empty stored block follows), Z_FINISH ends it
    const z = deflateRawSync(raw, { finishFlush: final ? 4 : 2 })
    e.csize += z.length
    return [this.#emit(z)]
  }

  /** Starts the entry `name` (closing the one before). */
  file(name: string): Buffer[] {
    const out = this.#close()
    const n = Buffer.from(name.replaceAll('\\', '/'), 'utf8')
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(0x0808, 6) // sizes in the data descriptor; UTF-8 name
    h.writeUInt16LE(8, 8)
    h.writeUInt32LE(this.#time, 10)
    h.writeUInt16LE(n.length, 26)
    this.#entry = { name: n, offset: this.#offset, crc: 0, size: 0, csize: 0 }
    out.push(this.#emit(h), this.#emit(n))
    return out
  }

  data(text: string): Buffer[] {
    if (this.#entry === null) throw new Error('ZipStream: no entry is open')
    const b = Buffer.from(text, 'utf8')
    this.#pending.push(b)
    this.#pendingSize += b.length
    return this.#pendingSize >= BLOCK ? this.#drain(false) : []
  }

  #close(): Buffer[] {
    const e = this.#entry
    if (e === null) return []
    const out = this.#drain(true)
    const d = Buffer.alloc(16)
    d.writeUInt32LE(0x08074b50, 0)
    d.writeUInt32LE(e.crc, 4)
    d.writeUInt32LE(e.csize, 8)
    d.writeUInt32LE(e.size, 12)
    out.push(this.#emit(d))
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x0808, 8)
    c.writeUInt16LE(8, 10)
    c.writeUInt32LE(this.#time, 12)
    c.writeUInt32LE(e.crc, 16)
    c.writeUInt32LE(e.csize, 20)
    c.writeUInt32LE(e.size, 24)
    c.writeUInt16LE(e.name.length, 28)
    c.writeUInt32LE(0x20, 38)
    c.writeUInt32LE(e.offset, 42)
    this.#central.push(c, e.name)
    this.#entry = null
    return out
  }

  end(): Buffer[] {
    const out = this.#close()
    const start = this.#offset
    const dir = Buffer.concat(this.#central)
    const entries = this.#central.length / 2
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries, 8)
    eocd.writeUInt16LE(entries, 10)
    eocd.writeUInt32LE(dir.length, 12)
    eocd.writeUInt32LE(start, 16)
    out.push(dir, eocd)
    return out
  }
}
