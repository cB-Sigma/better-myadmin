import { englishTranslator } from '@bettermyadmin/i18n'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppDeps } from '../app.ts'
import { BmaError, ValidationError } from '../http/errors.ts'
import { APP_VERSION } from '../shell/scope.ts'
import { AgentAuthRequired, checkAgentRequest, withAgent } from './auth.ts'
import { MCP_PROTOCOL_VERSIONS, handleMcp, mcpFace } from './mcp.ts'
import { AGENT_MAX_ROWS, type AgentOps } from './ops.ts'

/**
 * The agent API (docs/features/16-agent-api.md), mounted at /api/agent before the session and
 * CSRF middlewares: plain JSON for AI agents and scripts, every request authenticated on its own.
 *
 *   GET  /v1/servers/:s                                        what this server's API has
 *   GET  /v1/servers/:s/databases
 *   GET  /v1/servers/:s/databases/:db/schemas                  on an engine with schemas
 *   GET  /v1/servers/:s/databases/:db/tables[?schema=]
 *   GET  /v1/servers/:s/databases/:db/schemas/:schema/tables
 *   GET  /v1/servers/:s/databases/:db/tables/:table[?schema=]
 *   GET  /v1/servers/:s/databases/:db/schemas/:schema/tables/:table
 *   GET  /v1/servers/:s/databases/:db[/schemas/:schema]/objects[?kind=][&schema=]
 *        what a database holds beside its tables, where it holds any
 *   GET  /v1/servers/:s/databases/:db[/schemas/:schema]/definitions/:kind/:name[?schema=]
 *        the statements that make an object, where the server writes them
 *   POST /v1/servers/:s/query     {sql, db?, schema?, maxRows?, readOnly?}
 *   POST /v1/servers/:s/explain   {sql, db?, schema?, analyze?}
 *   POST /v1/servers/:s/mcp       MCP (Streamable HTTP, JSON responses)
 *
 * The bodies are strict: a member a server does not take is refused, never dropped, so that
 * `readOnly` is not read as absent anywhere.
 */
const QueryBody = z
  .object({
    sql: z.string().min(1),
    db: z.string().optional(),
    schema: z.string().min(1).optional(),
    maxRows: z.number().int().min(1).max(AGENT_MAX_ROWS).optional(),
    readOnly: z.boolean().optional(),
  })
  .strict()
const ExplainBody = z
  .object({
    sql: z.string().min(1),
    db: z.string().optional(),
    schema: z.string().min(1).optional(),
    analyze: z.boolean().optional(),
  })
  .strict()

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  let json: unknown
  try {
    json = await req.json()
  } catch {
    throw new ValidationError('The request body is not valid JSON.')
  }
  const r = schema.safeParse(json)
  if (!r.success)
    throw new ValidationError(
      'Invalid request body.',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  return r.data
}

export function agentRoutes(deps: AppDeps) {
  const app = new Hono()
  const tr = englishTranslator()
  const server = (s: string) => {
    const n = Number(s)
    if (!Number.isInteger(n) || n < 1) throw new ValidationError(`Invalid server: ${s}`)
    return n
  }

  // errors as JSON; a 401 of a Basic auth server asks for credentials
  app.onError((err, c) => {
    if (err instanceof BmaError) {
      const res = c.json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status as 400)
      if (err instanceof AgentAuthRequired && err.basic)
        res.headers.set('WWW-Authenticate', 'Basic realm="BetterMyAdmin", charset="UTF-8"')
      return res
    }
    console.error('agent API:', err)
    return c.json({ error: { code: 'INTERNAL', message: 'Internal error.' } }, 500)
  })

  const run = <T>(c: Parameters<typeof withAgent>[0], fn: (ops: AgentOps) => Promise<T>) =>
    withAgent(c, deps, server(c.req.param('s') ?? ''), tr, fn)
  /** `?schema=`: absent and empty are the same. */
  const schemaOf = (c: Parameters<typeof withAgent>[0]): string | undefined => {
    const schema = c.req.param('schema') ?? c.req.query('schema')
    return schema === undefined || schema === '' ? undefined : schema
  }

  app.get('/v1/servers/:s', async (c) => c.json(await run(c, async (ops) => ({ ...ops.profile }))))
  app.get('/v1/servers/:s/databases', async (c) =>
    c.json({ databases: await run(c, (ops) => ops.listDatabases()) }),
  )
  app.get('/v1/servers/:s/databases/:db/schemas', async (c) =>
    c.json({ schemas: await run(c, (ops) => ops.listSchemas(c.req.param('db'))) }),
  )
  for (const ns of ['/v1/servers/:s/databases/:db', '/v1/servers/:s/databases/:db/schemas/:schema']) {
    app.get(`${ns}/tables`, async (c) =>
      c.json(await run(c, (ops) => ops.listTables(c.req.param('db') ?? '', schemaOf(c)))),
    )
    app.get(`${ns}/tables/:table`, async (c) =>
      c.json(
        await run(c, (ops) =>
          ops.describeTable(c.req.param('db') ?? '', c.req.param('table') ?? '', schemaOf(c)),
        ),
      ),
    )
    app.get(`${ns}/objects`, async (c) => {
      const kind = c.req.query('kind')
      return c.json(
        await run(c, (ops) =>
          ops.listObjects(
            c.req.param('db') ?? '',
            schemaOf(c),
            kind === undefined || kind === '' ? undefined : kind,
          ),
        ),
      )
    })
    app.get(`${ns}/definitions/:kind/:name`, async (c) =>
      c.json(
        await run(c, (ops) =>
          ops.definition(
            c.req.param('db') ?? '',
            c.req.param('kind') ?? '',
            c.req.param('name') ?? '',
            schemaOf(c),
          ),
        ),
      ),
    )
  }
  app.post('/v1/servers/:s/query', async (c) => {
    checkAgentRequest(c)
    const b = await body(c.req.raw, QueryBody)
    return c.json(await run(c, (ops) => ops.query(b)))
  })
  app.post('/v1/servers/:s/explain', async (c) => {
    checkAgentRequest(c)
    const b = await body(c.req.raw, ExplainBody)
    return c.json(await run(c, (ops) => ops.explain(b)))
  })

  // MCP, Streamable HTTP without sessions or server-sent events: POST only
  app.get('/v1/servers/:s/mcp', (c) => c.body(null, 405, { Allow: 'POST' }))
  app.delete('/v1/servers/:s/mcp', (c) => c.body(null, 405, { Allow: 'POST' }))
  app.post('/v1/servers/:s/mcp', async (c) => {
    const s = server(c.req.param('s'))
    if (!deps.cfg.AgentApi)
      return c.json(
        { error: { code: 'NOT_FOUND', message: 'The agent API is not enabled (AgentApi).' } },
        404,
      )
    checkAgentRequest(c)
    const asked = c.req.header('MCP-Protocol-Version')
    if (asked !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked))
      return c.json(
        { error: { code: 'VALIDATION', message: `Unsupported MCP-Protocol-Version: ${asked}` } },
        400,
      )
    let msg: unknown
    try {
      msg = await c.req.json()
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    }
    const connect = <T>(fn: Parameters<typeof withAgent<T>>[4]) => withAgent(c, deps, s, tr, fn)
    // every message authenticates (tools/list too): an MCP client learns of missing credentials at
    // once, and the tools it is shown are those of the server as this login finds it
    const face = await withAgent(c, deps, s, tr, async (ops) => mcpFace(ops))
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => handleMcp(m, APP_VERSION, face, connect)))).filter(
        (r) => r !== null,
      )
      return out.length === 0 ? c.body(null, 202) : c.json(out)
    }
    const r = await handleMcp(msg, APP_VERSION, face, connect)
    return r === null ? c.body(null, 202) : c.json(r)
  })

  app.all('*', (c) => c.json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404))
  return app
}
