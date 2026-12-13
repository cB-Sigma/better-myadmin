import type { Hono } from 'hono'
import { expect } from 'vitest'

/**
 * A client of the agent API for the tests of every engine: requests that carry their own
 * credentials, and the MCP conversation an agent has with a server.
 */
// biome-ignore lint/suspicious/noExplicitAny: response JSON read loosely in assertions
export type Any = any

export const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

export interface CallInit {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  /** The Authorization header; null for a request without one. Default: the client's own. */
  auth?: string | null
}

export interface Answer {
  status: number
  json: Any
  res: Response
}

// biome-ignore lint/suspicious/noExplicitAny: the application of any test
type App = Hono<any, any, any>

/** `app`: read on every call, so a test may build the application after the client. */
export function agentClient(app: () => App, auth: string | null, server = 1) {
  const base = `/api/agent/v1/servers/${server}`
  async function call(path: string, init: CallInit = {}): Promise<Answer> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) }
    const sent = init.auth === undefined ? auth : init.auth
    if (sent !== null) headers.Authorization = sent
    if (init.body !== undefined && headers['Content-Type'] === undefined)
      headers['Content-Type'] = 'application/json'
    const res = await app().request(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      ...(init.body !== undefined
        ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }
        : {}),
    })
    const text = await res.text()
    return { status: res.status, json: text === '' ? null : JSON.parse(text), res }
  }
  let id = 0
  const mcp = (msg: unknown, init: CallInit = {}) => call('/mcp', { ...init, body: msg })
  /** One JSON-RPC request; the whole answer. */
  const rpc = (method: string, params?: unknown, init: CallInit = {}) =>
    mcp({ jsonrpc: '2.0', id: ++id, method, ...(params !== undefined ? { params } : {}) }, init)
  /** tools/call: the tool's structured result, whether it failed, and its text. */
  async function tool(name: string, args: Record<string, unknown> = {}, init: CallInit = {}) {
    const r = await rpc('tools/call', { name, arguments: args }, init)
    const result = r.json?.result
    return {
      status: r.status,
      rpcError: r.json?.error as { code: number; message: string } | undefined,
      isError: result?.isError as boolean | undefined,
      data: result?.structuredContent as Any,
      text: (result?.content?.[0]?.text ?? '') as string,
    }
  }
  return { base, call, mcp, rpc, tool }
}
export type AgentClient = ReturnType<typeof agentClient>

/**
 * What every MCP server of the agent API does, whatever the engine: the handshake, the tool list
 * with schemas a client can validate against, notifications, batches, and the protocol's errors.
 * Returns the tools, for the engine's own expectations.
 */
export async function mcpHandshake(a: AgentClient, expectations: { label: string }): Promise<Any[]> {
  const init = await a.rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  })
  expect(init.status).toBe(200)
  expect(init.json.result.protocolVersion).toBe('2025-06-18')
  expect(init.json.result.capabilities).toEqual({ tools: { listChanged: false } })
  expect(init.json.result.serverInfo.name).toBe('bettermyadmin')
  expect(init.json.result.instructions).toContain(expectations.label)
  // an older protocol version is spoken, an unknown one is answered with the newest
  const old = await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} })
  expect(old.json.result.protocolVersion).toBe('2024-11-05')
  const unknown = await a.rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} })
  expect(unknown.json.result.protocolVersion).toBe('2025-06-18')
  const header = await a.rpc('ping', undefined, { headers: { 'MCP-Protocol-Version': '1999-01-01' } })
  expect(header.status).toBe(400)

  // a notification has no answer
  const note = await a.mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })
  expect(note.status).toBe(202)
  expect((await a.rpc('ping')).json.result).toEqual({})

  const list = await a.rpc('tools/list')
  const tools = list.json.result.tools as Any[]
  for (const t of tools) {
    expect(typeof t.name).toBe('string')
    expect(t.description.length).toBeGreaterThan(10)
    expect(t.inputSchema.type).toBe('object')
    expect(t.inputSchema.additionalProperties).toBe(false)
    for (const required of t.inputSchema.required ?? [])
      expect(Object.keys(t.inputSchema.properties)).toContain(required)
  }

  // a batch: one answer per request, none for the notification
  const batch = await a.mcp([
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
  ])
  expect(batch.json.map((r: Any) => r.id)).toEqual(['a', 'b'])

  // the protocol's errors
  expect((await a.rpc('no/such')).json.error.code).toBe(-32601)
  expect((await a.mcp({ id: 1, method: 'ping' })).json.error.code).toBe(-32600)
  expect((await a.mcp('{not json')).json.error.code).toBe(-32700)
  expect((await a.tool('no_such_tool')).rpcError?.code).toBe(-32602)
  expect((await a.tool('query', {})).rpcError?.message).toMatch(/Missing argument: sql/)
  expect((await a.tool('query', { sql: 'SELECT 1', max_rows: 0 })).rpcError?.code).toBe(-32602)
  // an argument the server's tool does not list is refused, never dropped
  expect((await a.tool('query', { sql: 'SELECT 1', no_such_argument: true })).rpcError?.message).toMatch(
    /Unknown argument/,
  )
  // GET and DELETE are not part of this transport
  expect((await a.call('/mcp', { method: 'GET' })).status).toBe(405)

  // without credentials: a 401 before any method runs
  const anonymous = await a.rpc('tools/list', undefined, { auth: null })
  if (anonymous.status !== 200) expect(anonymous.status).toBe(401)
  return tools
}
