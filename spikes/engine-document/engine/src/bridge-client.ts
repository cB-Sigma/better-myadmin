import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/**
 * The client side of the bridge protocol: JSON lines over the pipes of a child process. This file
 * and ../../README.md are all the GPL side knows about the other program.
 */

/** What the database (or the bridge) answered instead of a result. */
export class BridgeError extends Error {
  constructor(
    /** The driver's error class: 'MongoServerError', 'MongoNetworkError', 'BridgeError', … */
    readonly errorName: string,
    readonly code: number | null,
    readonly codeName: string | null,
    message: string,
    /** The command that failed, as text, when the caller knows it. */
    public statement: string | null = null,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
}

export interface BridgeOptions {
  /** The bridge program. */
  script: string
  /** The interpreter; this process's own by default. */
  node?: string
}

export class BridgeClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  /** Requests answered so far, for the overhead measurement. */
  calls = 0

  constructor(private readonly opts: BridgeOptions) {}

  private start(): ChildProcessWithoutNullStreams {
    if (this.child !== null) return this.child
    // no shell, no arguments from input, and an environment reduced to what a Node program needs:
    // credentials travel in requests on the pipe, never in argv or the environment
    const child = spawn(this.opts.node ?? process.execPath, [this.opts.script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? '' },
    })
    this.child = child
    createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
      let msg: { id?: number; result?: unknown; error?: BridgeErrorWire }
      try {
        msg = JSON.parse(line) as typeof msg
      } catch {
        return
      }
      const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined
      if (p === undefined) return
      this.pending.delete(msg.id as number)
      this.calls++
      if (msg.error !== undefined) {
        p.reject(new BridgeError(msg.error.name, msg.error.code, msg.error.codeName, msg.error.message))
      } else p.resolve(msg.result)
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000)
    })
    const gone = (why: string) => {
      if (this.child === child) this.child = null
      for (const p of this.pending.values()) {
        p.reject(
          new BridgeError('MongoNetworkError', null, null, `The bridge stopped (${why}). ${stderr}`.trim()),
        )
      }
      this.pending.clear()
    }
    child.on('exit', (code, signal) => gone(signal ?? `exit ${code}`))
    child.on('error', (e) => gone(e.message))
    return child
  }

  call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const child = this.start()
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  /** Closes the bridge's input, which tells it to close its connections and exit. */
  async stop(): Promise<void> {
    const child = this.child
    if (child === null) return
    this.child = null
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      child.stdin.end()
      setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, 3000).unref()
    })
  }
}

interface BridgeErrorWire {
  name: string
  code: number | null
  codeName: string | null
  message: string
}
