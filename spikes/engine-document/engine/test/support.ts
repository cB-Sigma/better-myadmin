import { fileURLToPath } from 'node:url'
import type { OpenRequest, Scope } from '@bettermyadmin/engine-api/server'
import { BridgeClient, type Ejson, canonical } from '../src/index.ts'

export const HOST = process.env.BMA_MONGO_HOST ?? '127.0.0.1'
export const PORT = Number(process.env.BMA_MONGO_PORT ?? 27117)
export const USER = process.env.BMA_MONGO_USER ?? 'root'
export const PASSWORD = process.env.BMA_MONGO_PASSWORD ?? 'spike'
export const SERVER = { index: 1, engine: 'document', host: HOST, port: PORT }

export const named = (what: string) => `bma_spike_${what}_${process.pid}`

export const request = (scope: Scope, loginKey = `spike-${process.pid}`): OpenRequest => ({
  loginKey,
  server: SERVER,
  creds: { user: USER, password: PASSWORD },
  scope,
  log: { record() {} },
})

/** A bridge of the test's own, for what a loader does outside the engine. */
export class Admin {
  readonly bridge = new BridgeClient({
    script: fileURLToPath(new URL('../../bridge/bridge.mjs', import.meta.url)),
  })
  private conn: string | null = null

  async command(db: string, command: Record<string, unknown>): Promise<Record<string, Ejson>> {
    if (this.conn === null) {
      const c = await this.bridge.call<{ conn: string }>('connect', {
        host: HOST,
        port: PORT,
        user: USER,
        password: PASSWORD,
      })
      this.conn = c.conn
    }
    const res = await this.bridge.call<{ result?: Record<string, Ejson> }>('command', {
      conn: this.conn,
      db,
      command: canonical(command as Ejson),
    })
    const errors = res.result?.writeErrors
    if (Array.isArray(errors) && errors.length > 0) throw new Error(JSON.stringify(errors[0]))
    return res.result ?? {}
  }

  stop() {
    this.conn = null
    return this.bridge.stop()
  }
}
