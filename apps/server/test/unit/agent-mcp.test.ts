import { resolveConfig } from '@bettermyadmin/config'
import { PoolManager } from '@bettermyadmin/engine-mysql'
import { describe, expect, it } from 'vitest'
import { MCP_TOOLS, mcpFace } from '../../src/agent/mcp.ts'
import type { AgentProfile } from '../../src/agent/ops.ts'
import { mysqlHost } from '../../src/engines/mysql-host.ts'
import { ServerEngines } from '../../src/engines/registry.ts'

const profile = (over: Partial<AgentProfile> = {}): AgentProfile => ({
  label: 'Example',
  accounts: true,
  schemas: false,
  readOnly: false,
  explain: false,
  analyze: false,
  kinds: ['table', 'view'],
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
    expect(properties(p, 'query')).toEqual(['sql', 'database', 'schema', 'max_rows'])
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
    expect(properties(profile({ explain: true, analyze: true, schemas: true }), 'explain')).toEqual([
      'sql',
      'database',
      'schema',
      'analyze',
    ])
  })

  it('every tool has a closed object schema, a description and annotations', () => {
    const face = mcpFace({
      profile: profile({ schemas: true, readOnly: true, explain: true, analyze: true }),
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

  it('a service that brings its own face keeps it (MySQL: the tools as they always were)', () => {
    const own = { tools: MCP_TOOLS, instructions: 'x' }
    expect(mcpFace({ profile: profile({ schemas: true }), mcp: own })).toBe(own)
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      'list_databases',
      'list_tables',
      'describe_table',
      'query',
      'explain',
    ])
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
