import { resolveConfig } from '@bettermyadmin/config'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { describe, expect, it } from 'vitest'
import { MCP_TOOLS, handleMcp, mcpFace, mysqlFace } from '../../src/agent/mcp.ts'
import type { AgentOps, AgentProfile } from '../../src/agent/ops.ts'
import { mysqlHost } from '../../src/engines/mysql-host.ts'
import { ServerEngines } from '../../src/engines/registry.ts'

const profile = (over: Partial<AgentProfile> = {}): AgentProfile => ({
  label: 'Example',
  accounts: true,
  schemas: false,
  querySchema: false,
  readOnly: false,
  explain: false,
  analyze: false,
  kinds: ['table', 'view'],
  objectKinds: [],
  definitions: false,
  ...over,
})
const names = (p: AgentProfile) => mcpFace({ profile: p }).tools.map((t) => t.name)
const properties = (p: AgentProfile, tool: string) =>
  Object.keys(mcpFace({ profile: p }).tools.find((t) => t.name === tool)?.inputSchema.properties ?? {})

/** The tools of a server follow from what the server has, never from which engine it is. */
describe('the MCP tools of an engine', () => {
  it('the least a server has: databases, tables, describe, query', () => {
    expect(names(profile())).toEqual(['list_databases', 'list_tables', 'describe_table', 'query'])
    expect(properties(profile(), 'query')).toEqual(['sql', 'database', 'max_rows'])
    expect(properties(profile(), 'list_tables')).toEqual(['database'])
    expect(properties(profile(), 'describe_table')).toEqual(['database', 'table'])
  })

  it('schemas add a tool and an argument wherever a table is named', () => {
    const p = profile({ schemas: true })
    expect(names(p)).toEqual(['list_databases', 'list_schemas', 'list_tables', 'describe_table', 'query'])
    expect(properties(p, 'list_tables')).toEqual(['database', 'schema'])
    expect(properties(p, 'describe_table')).toEqual(['database', 'schema', 'table'])
    // in a statement only where a session can be told where to look names up
    expect(properties(p, 'query')).toEqual(['sql', 'database', 'max_rows'])
    expect(mcpFace({ profile: p }).instructions).toContain('schema.table')
    const q = profile({ schemas: true, querySchema: true, explain: true })
    expect(properties(q, 'query')).toEqual(['sql', 'database', 'schema', 'max_rows'])
    expect(properties(q, 'explain')).toEqual(['sql', 'database', 'schema'])
    expect(properties({ ...q, querySchema: false }, 'explain')).toEqual(['sql', 'database'])
    expect(mcpFace({ profile: q }).instructions).not.toContain('schema.table')
  })

  it('read_only is an argument only where the server can keep the promise', () => {
    expect(properties(profile({ readOnly: true }), 'query')).toEqual([
      'sql',
      'database',
      'max_rows',
      'read_only',
    ])
    expect(mcpFace({ profile: profile({ readOnly: true }) }).instructions).toContain('read_only')
    expect(mcpFace({ profile: profile() }).instructions).not.toContain('read_only')
  })

  it('explain, and analyze, where the server has them', () => {
    expect(names(profile({ explain: true }))).toContain('explain')
    expect(properties(profile({ explain: true }), 'explain')).toEqual(['sql', 'database'])
    expect(
      properties(profile({ explain: true, analyze: true, schemas: true, querySchema: true }), 'explain'),
    ).toEqual(['sql', 'database', 'schema', 'analyze'])
  })

  it('list_objects where a database holds other kinds, with those kinds and no other', () => {
    expect(names(profile())).not.toContain('list_objects')
    const p = profile({ objectKinds: ['function', 'sequence'] })
    expect(names(p)).toEqual(['list_databases', 'list_tables', 'describe_table', 'list_objects', 'query'])
    expect(properties(p, 'list_objects')).toEqual(['database', 'kind'])
    expect(properties(profile({ objectKinds: ['function'], schemas: true }), 'list_objects')).toEqual([
      'database',
      'schema',
      'kind',
    ])
    const kind = mcpFace({ profile: p }).tools.find((t) => t.name === 'list_objects')?.inputSchema.properties
      .kind as { enum: string[] }
    expect(kind.enum).toEqual(['function', 'sequence'])
    expect(mcpFace({ profile: p }).instructions).toContain('list_objects')
    expect(mcpFace({ profile: profile() }).instructions).not.toContain('list_objects')
  })

  it('get_definition where the server writes definitions, of tables and of the other kinds', () => {
    expect(names(profile())).not.toContain('get_definition')
    const p = profile({ definitions: true, objectKinds: ['function'], schemas: true })
    expect(names(p)).toEqual([
      'list_databases',
      'list_schemas',
      'list_tables',
      'describe_table',
      'list_objects',
      'get_definition',
      'query',
    ])
    const schema = mcpFace({ profile: p }).tools.find((t) => t.name === 'get_definition')?.inputSchema
    expect(Object.keys(schema?.properties ?? {})).toEqual(['database', 'schema', 'kind', 'name'])
    expect(schema?.required).toEqual(['database', 'kind', 'name'])
    expect((schema?.properties.kind as { enum: string[] }).enum).toEqual(['table', 'view', 'function'])
    // a server whose databases hold tables and views only still has their definitions
    expect(names(profile({ definitions: true }))).toContain('get_definition')
    expect(mcpFace({ profile: p }).instructions).toContain('get_definition')
  })

  it('a tool a server does not list is an error of the protocol, and so is an argument', async () => {
    const calls: string[] = []
    const ops = {
      listObjects: async (db: string, schema?: string, kind?: string) => {
        calls.push(`objects ${db} ${schema} ${kind}`)
        return { objects: [] }
      },
      definition: async (db: string, kind: string, name: string, schema?: string) => {
        calls.push(`definition ${db} ${kind} ${name} ${schema}`)
        return { definition: 'CREATE …' }
      },
    } as unknown as AgentOps
    const connect = <T>(fn: (o: AgentOps) => Promise<T>) => fn(ops)
    const call = (p: AgentProfile, name: string, args: Record<string, unknown>) =>
      handleMcp(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        '0',
        mcpFace({ profile: p }),
        connect,
      ) as Promise<{ error?: { code: number; message: string }; result?: { structuredContent: unknown } }>

    const none = await call(profile(), 'list_objects', { database: 'd' })
    expect(none.error).toMatchObject({ code: -32602, message: 'Unknown tool: list_objects' })
    expect(
      (await call(profile(), 'get_definition', { database: 'd', kind: 'table', name: 't' })).error?.code,
    ).toBe(-32602)
    const p = profile({ objectKinds: ['function'], definitions: true })
    // no schemas on this server: the argument is refused, not dropped
    expect((await call(p, 'list_objects', { database: 'd', schema: 's' })).error?.message).toMatch(
      /Unknown argument for list_objects/,
    )
    expect((await call(p, 'get_definition', { database: 'd', kind: 'table' })).error?.message).toMatch(
      /Missing argument: name/,
    )
    expect((await call(p, 'list_objects', { database: 'd', kind: 7 })).error?.message).toMatch(/is one of: /)
    expect((await call(p, 'list_objects', { database: 'd', kind: 'event' })).error?.message).toMatch(
      /is one of: /,
    )
    expect((await call(p, 'list_objects', { database: 7 })).error?.message).toMatch(/must be a string/)
    expect(calls).toEqual([])
    expect(
      (await call(p, 'list_objects', { database: 'd', kind: 'function' })).result?.structuredContent,
    ).toEqual({ objects: [] })
    await call(p, 'get_definition', { database: 'd', kind: 'table', name: 't' })
    const withSchemas = profile({ objectKinds: ['function'], definitions: true, schemas: true })
    await call(withSchemas, 'get_definition', { database: 'd', schema: 's', kind: 'function', name: 'f()' })
    expect(calls).toEqual([
      'objects d undefined function',
      'definition d table t undefined',
      'definition d function f() s',
    ])
  })

  it('every tool has a closed object schema, a description and annotations', () => {
    const face = mcpFace({
      profile: profile({
        schemas: true,
        readOnly: true,
        explain: true,
        analyze: true,
        objectKinds: ['function'],
        definitions: true,
      }),
    })
    for (const tool of face.tools) {
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.description.length).toBeGreaterThan(20)
      for (const required of tool.inputSchema.required ?? [])
        expect(Object.keys(tool.inputSchema.properties)).toContain(required)
    }
    expect(face.tools.find((t) => t.name === 'query')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    })
    expect(face.instructions).toContain('Example')
  })

  it('a server without accounts speaks of the person, not of a database user', () => {
    const text = mcpFace({ profile: profile({ accounts: false }) }).instructions
    expect(text).toContain('person')
    expect(text).not.toContain('signed-in Example user')
  })

  it('a service that brings its own face keeps it (MySQL: its own words for the tools it always had)', () => {
    const own = { tools: MCP_TOOLS, instructions: 'x' }
    expect(mcpFace({ profile: profile({ schemas: true }), mcp: own })).toBe(own)
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      'list_databases',
      'list_tables',
      'describe_table',
      'query',
      'explain',
    ])
    const mysql = mysqlFace(
      profile({
        label: 'MySQL',
        explain: true,
        objectKinds: ['function', 'procedure', 'event'],
        definitions: true,
      }),
    )
    expect(mysql.tools.map((t) => t.name)).toEqual([
      'list_databases',
      'list_tables',
      'describe_table',
      'list_objects',
      'get_definition',
      'query',
      'explain',
    ])
    expect(mysql.tools.find((t) => t.name === 'query')).toBe(MCP_TOOLS.find((t) => t.name === 'query'))
    expect(mysql.instructions).toMatch(
      /list_databases, list_tables and describe_table to explore, list_objects/,
    )
  })
})

describe('the pools of agent logins', () => {
  const cfg = resolveConfig({ blowfish_secret: 'x'.repeat(32), DataDir: '', Servers: [{ host: 'my' }] })
  const make = () => {
    const engines = new ServerEngines(cfg, new PoolManager(cfg, mysqlHost))
    const dropped: string[] = []
    engines.dropSession = async (id: string) => {
      dropped.push(id)
    }
    return { engines, dropped }
  }

  it('are dropped once no request has used them for a while, never while one does', async () => {
    const { engines, dropped } = make()
    const t0 = 1_000_000
    const done = engines.agentInUse('agent:a', t0)
    engines.agentInUse('agent:b', t0)()
    // long after, but a request of `a` is still running
    await engines.dropIdleAgents(60_000, Date.now() + 3_600_000)
    expect(dropped).toEqual(['agent:b'])
    done()
    done()
    await engines.dropIdleAgents(60_000, Date.now() + 30_000)
    expect(dropped).toEqual(['agent:b'])
    await engines.dropIdleAgents(60_000, Date.now() + 3_600_000)
    expect(dropped).toEqual(['agent:b', 'agent:a'])
    // gone from the list: not dropped twice
    await engines.dropIdleAgents(60_000, Date.now() + 7_200_000)
    expect(dropped).toHaveLength(2)
  })

  it('the session sweep leaves agent logins to their idle time', async () => {
    const { engines, dropped } = make()
    engines.agentInUse('agent:c')()
    await engines.dropSessionsExcept(() => false)
    expect(dropped).toEqual([])
  })
})
