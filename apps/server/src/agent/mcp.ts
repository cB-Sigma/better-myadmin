import { AGENT_MAX_ROWS, type AgentOps, type AgentProfile } from './ops.ts'

/**
 * The agent API as an MCP server (Model Context Protocol, Streamable HTTP transport, stateless):
 * one JSON-RPC request per POST, answered with JSON. Its tools are the agent API's operations, and
 * which tools and arguments a server has follows from its profile: a tool or an argument is listed
 * only where the server can keep what it says.
 * https://modelcontextprotocol.io/specification
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } }

const str = (description: string) => ({ type: 'string', description })

/**
 * The tools a MySQL or MariaDB server always had. `mysqlFace` adds the ones that read what a
 * database holds beside its tables.
 */
export const MCP_TOOLS = [
  {
    name: 'list_databases',
    description: 'The databases this MySQL user can see.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_tables',
    description: 'The tables and views of a database, with engine, estimated row count and comment.',
    inputSchema: {
      type: 'object',
      properties: { database: str('The database name.') },
      required: ['database'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'describe_table',
    description:
      "A table's columns (type, nullability, key, default, comment), indexes, foreign keys (its own and those that reference it), check constraints, triggers and CREATE TABLE statement.",
    inputSchema: {
      type: 'object',
      properties: { database: str('The database name.'), table: str('The table or view name.') },
      required: ['database', 'table'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'query',
    description:
      'Runs SQL (one or more statements separated by ";") with this MySQL user\'s privileges and returns each statement\'s rows or affected-row count. A SELECT without LIMIT returns at most max_rows rows ("truncated" says when there were more). Execution stops at the first error.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: str('The SQL to run.'),
        database: str('The default database for unqualified table names.'),
        max_rows: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Row limit per result (default: MaxRows).',
        },
      },
      required: ['sql'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'explain',
    description: "The server's EXPLAIN plan of one statement.",
    inputSchema: {
      type: 'object',
      properties: { sql: str('The statement to explain.'), database: str('The default database.') },
      required: ['sql'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
] as const

interface Tool {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
    additionalProperties: false
  }
  annotations: Record<string, boolean>
}

/**
 * The tools that read what a database holds beside its tables, and the statements that make an
 * object: `list_objects` where the connection has such kinds, `get_definition` where the server
 * writes definitions. The same on every engine; `schema`: the argument of a server with schemas.
 */
function objectTools(p: AgentProfile, schema: Record<string, unknown>): Tool[] {
  const database = str('The database name.')
  const tools: Tool[] = []
  if (p.objectKinds.length > 0)
    tools.push({
      name: 'list_objects',
      description: `What a database${p.schemas ? ', or one of its schemas,' : ''} holds beside its tables and views: ${p.objectKinds.join(', ')}. Each with its kind, name and comment.`,
      inputSchema: {
        type: 'object',
        properties: {
          database,
          ...schema,
          kind: {
            type: 'string',
            enum: [...p.objectKinds],
            description: 'Only objects of this kind. Without it: every kind.',
          },
        },
        required: ['database'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    })
  if (p.definitions) {
    const kinds = [...p.kinds, ...p.objectKinds]
    tools.push({
      name: 'get_definition',
      description: `The statements that create an object (${kinds.join(', ')}), as the server writes them: the body of a view or a routine, the DDL of a table. Nothing is run.`,
      inputSchema: {
        type: 'object',
        properties: {
          database,
          ...(p.schemas
            ? {
                schema: str(
                  'The schema name. Without it the object is looked up in every schema, and must be in one only.',
                ),
              }
            : {}),
          kind: { type: 'string', enum: kinds, description: 'What the object is.' },
          name: str('The name of the object, as list_tables or list_objects gives it.'),
        },
        required: ['database', 'kind', 'name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    })
  }
  return tools
}

/** The words that name the exploring tools a server has, for its instructions. */
function exploring(tools: readonly { name: string }[]): string {
  const has = (name: string) => tools.some((t) => t.name === name)
  const names = ['list_databases', 'list_schemas', 'list_tables', 'describe_table'].filter(has)
  const more = [
    has('list_objects') ? 'list_objects for what a database holds beside tables' : '',
    has('get_definition') ? 'get_definition for the statements that create an object' : '',
  ].filter((x) => x !== '')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} to explore${more.map((m) => `, ${m}`).join('')}`
}

/** The face of a MySQL or MariaDB server: its own tools, with the object tools after describe_table. */
export function mysqlFace(p: AgentProfile): McpFace {
  const tools: Tool[] = []
  for (const tool of MCP_TOOLS as unknown as readonly Tool[]) {
    tools.push(tool)
    if (tool.name === 'describe_table') tools.push(...objectTools(p, {}))
  }
  return {
    tools,
    instructions: `Tools for one MySQL / MariaDB server, as the signed-in MySQL user: ${exploring(tools)}, query to run SQL (with that user's privileges), explain for query plans. ${VALUES}`,
  }
}

/**
 * The tools of a server served through the engine interface: the same names as on MySQL, with what
 * the engine has between a database and a table (schemas), and what its connection can promise
 * (a read-only run, a plan of a statement that ran).
 */
function neutralTools(p: AgentProfile): Tool[] {
  const who = p.accounts ? `this ${p.label} user` : 'you'
  const grants = p.accounts ? `with this ${p.label} user's privileges` : 'with what you may do on this server'
  const database = str('The database name.')
  const schema = p.schemas
    ? { schema: str('The schema name. Without it: every schema you can see.') }
    : ({} as Record<string, unknown>)
  const defaultSchema = p.querySchema
    ? { schema: str('The schema unqualified names are looked up in first (needs database).') }
    : ({} as Record<string, unknown>)
  const tools: Tool[] = [
    {
      name: 'list_databases',
      description: `The databases ${who} can see.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
  ]
  if (p.schemas)
    tools.push({
      name: 'list_schemas',
      description: 'The schemas of a database, with owner and comment.',
      inputSchema: {
        type: 'object',
        properties: { database },
        required: ['database'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    })
  tools.push(
    {
      name: 'list_tables',
      description: `The tables and other relations (${p.kinds.join(', ')}) of a database${p.schemas ? ', or of one of its schemas' : ''}, with kind, estimated row count and comment.`,
      inputSchema: {
        type: 'object',
        properties: { database, ...schema },
        required: ['database'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'describe_table',
      description:
        "A table's columns (type, nullability, default, comment), primary key and unique keys, indexes, foreign keys (its own and those that reference it), check constraints, triggers and, where the server gives one, its CREATE statement.",
      inputSchema: {
        type: 'object',
        properties: {
          database,
          ...(p.schemas
            ? {
                schema: str(
                  'The schema name. Without it the table is looked up in every schema, and must be in one only.',
                ),
              }
            : {}),
          table: str('The name of the table, view or other relation.'),
        },
        required: ['database', 'table'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    ...objectTools(p, schema),
    {
      name: 'query',
      description: `Runs SQL (one or more statements) ${grants} and returns each statement's rows or affected-row count. A query without a row limit returns at most max_rows rows ("truncated" says when there were more). Execution stops at the first error.${
        p.readOnly
          ? ' With read_only the server itself refuses every statement that would change data or structure.'
          : ''
      }`,
      inputSchema: {
        type: 'object',
        properties: {
          sql: str('The SQL to run.'),
          database: str(
            `The database to run it in.${p.schemas ? " Without it: the server's default database." : ''}`,
          ),
          ...defaultSchema,
          max_rows: {
            type: 'integer',
            minimum: 1,
            maximum: AGENT_MAX_ROWS,
            description: 'Row limit per result (default: MaxRows).',
          },
          ...(p.readOnly
            ? {
                read_only: {
                  type: 'boolean',
                  description:
                    'Run every statement so that the server refuses a change (default false). Each statement then runs on its own: nothing a statement sets, and no transaction, carries over to the next.',
                },
              }
            : {}),
        },
        required: ['sql'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
  )
  if (p.explain)
    tools.push({
      name: 'explain',
      description: "The server's plan of one statement.",
      inputSchema: {
        type: 'object',
        properties: {
          sql: str('The statement to explain.'),
          database: str('The database to plan it in.'),
          ...defaultSchema,
          ...(p.analyze
            ? {
                analyze: {
                  type: 'boolean',
                  description:
                    'Run the statement and report actual times and row counts (default false). What a statement that changes data did is rolled back.',
                },
              }
            : {}),
        },
        required: ['sql'],
        additionalProperties: false,
      },
      // with analyze the statement runs: its changes are rolled back, what its functions did elsewhere is not
      annotations: { readOnlyHint: !p.analyze },
    })
  return tools
}

/** How values come back, on every server. */
const VALUES =
  'Values come back as text (numbers exactly as the server sent them), NULL as null, binary data as {"base64": …}.'

/** What an MCP client is told of a server: its tools, and how to use them. */
export interface McpFace {
  tools: readonly Tool[]
  instructions: string
}

/** The face of a server: the one its service gives (MySQL's own), or the one its profile makes. */
export function mcpFace(ops: Pick<AgentOps, 'profile' | 'mcp'>): McpFace {
  if (ops.mcp !== undefined) return ops.mcp as McpFace
  const p = ops.profile
  const tools = neutralTools(p)
  const has = (name: string) => tools.some((t) => t.name === name)
  const instructions = [
    `Tools for one ${p.label} server, ${p.accounts ? `as the signed-in ${p.label} user` : 'as the person this request signs in as'}:`,
    `${exploring(tools)},`,
    `query to run SQL (${p.accounts ? "with that user's privileges" : "with that person's access to each database"})${has('explain') ? ', explain for query plans' : ''}.`,
    p.schemas
      ? 'Tables are in schemas inside a database: pass schema where a name could be in more than one.'
      : '',
    p.schemas && !p.querySchema ? 'In SQL, write a table with its schema: schema.table.' : '',
    p.readOnly
      ? 'Pass read_only: true to query whenever you only mean to read: the server then refuses any change.'
      : '',
    VALUES,
  ]
    .filter((line) => line !== '')
    .join(' ')
  return { tools, instructions }
}

class ToolInputError extends Error {}

function arg(args: Record<string, unknown>, name: string, required: true): string
function arg(args: Record<string, unknown>, name: string, required?: false): string | undefined
function arg(args: Record<string, unknown>, name: string, required = false): string | undefined {
  const v = args[name]
  if (v === undefined || v === null) {
    if (required) throw new ToolInputError(`Missing argument: ${name}`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolInputError(`Argument ${name} must be a string`)
  return v
}

function flag(args: Record<string, unknown>, name: string): boolean | undefined {
  const v = args[name]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw new ToolInputError(`Argument ${name} must be true or false`)
  return v
}

/**
 * The arguments a tool of this server does not list are refused, never dropped: `read_only` must
 * not be. Nor is a value outside the ones the tool lists for an argument.
 */
function checkArguments(tool: Tool, args: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(args)) {
    if (!(name in tool.inputSchema.properties))
      throw new ToolInputError(`Unknown argument for ${tool.name} on this server: ${name}`)
    const allowed = (tool.inputSchema.properties[name] as { enum?: readonly unknown[] }).enum
    if (allowed !== undefined && value !== undefined && value !== null && !allowed.includes(value))
      throw new ToolInputError(`Argument ${name} of ${tool.name} is one of: ${allowed.join(', ')}`)
  }
}

async function callTool(ops: AgentOps, name: string, args: Record<string, unknown>) {
  const schema = arg(args, 'schema')
  switch (name) {
    case 'list_databases':
      return { databases: await ops.listDatabases() }
    case 'list_schemas':
      return { schemas: await ops.listSchemas(arg(args, 'database', true)) }
    case 'list_tables':
      return ops.listTables(arg(args, 'database', true), schema)
    case 'describe_table':
      return ops.describeTable(arg(args, 'database', true), arg(args, 'table', true), schema)
    case 'list_objects':
      return ops.listObjects(arg(args, 'database', true), schema, arg(args, 'kind'))
    case 'get_definition':
      return ops.definition(
        arg(args, 'database', true),
        arg(args, 'kind', true),
        arg(args, 'name', true),
        schema,
      )
    case 'query': {
      const max = args.max_rows
      if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < 1))
        throw new ToolInputError('Argument max_rows must be a positive integer')
      const db = arg(args, 'database')
      const readOnly = flag(args, 'read_only')
      return ops.query({
        sql: arg(args, 'sql', true),
        ...(db !== undefined ? { db } : {}),
        ...(schema !== undefined ? { schema } : {}),
        ...(max !== undefined ? { maxRows: max as number } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
      })
    }
    case 'explain': {
      const db = arg(args, 'database')
      const analyze = flag(args, 'analyze')
      return ops.explain({
        sql: arg(args, 'sql', true),
        ...(db !== undefined ? { db } : {}),
        ...(schema !== undefined ? { schema } : {}),
        ...(analyze !== undefined ? { analyze } : {}),
      })
    }
    default:
      return undefined
  }
}

/** The result of tools/call: the JSON as text (and structured), isError for a failed statement. */
function toolResult(value: unknown) {
  const failed =
    typeof value === 'object' &&
    value !== null &&
    ((value as { error?: unknown }).error !== undefined ||
      ((value as { statements?: Array<{ error?: unknown }> }).statements ?? []).some(
        (s) => s.error !== undefined,
      ))
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
    isError: failed,
  }
}

/**
 * One JSON-RPC message. `face` is what the request's login found the server to offer (the route
 * authenticates every message); `connect` runs the operations for the methods that need the
 * database (tools/call).
 */
export async function handleMcp(
  msg: unknown,
  version: string,
  face: McpFace,
  connect: <T>(fn: (ops: AgentOps) => Promise<T>) => Promise<T>,
): Promise<JsonRpcResponse | null> {
  if (typeof msg !== 'object' || msg === null || (msg as JsonRpcRequest).jsonrpc !== '2.0')
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  const req = msg as JsonRpcRequest
  const id = req.id ?? null
  // a notification (no id): nothing to answer
  if (req.id === undefined) return null
  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  })
  const { tools } = face
  switch (req.method) {
    case 'initialize': {
      const asked = String(req.params?.protocolVersion ?? '')
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : MCP_PROTOCOL_VERSIONS[0]
      return ok({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bettermyadmin', title: 'BetterMyAdmin', version },
        instructions: face.instructions,
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools })
    case 'tools/call': {
      const name = String(req.params?.name ?? '')
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>
      const tool = tools.find((t) => t.name === name)
      if (tool === undefined) return fail(-32602, `Unknown tool: ${name}`)
      if (typeof args !== 'object' || args === null || Array.isArray(args))
        return fail(-32602, 'arguments must be an object')
      try {
        checkArguments(tool, args)
        return ok(toolResult(await connect((ops) => callTool(ops, name, args))))
      } catch (e) {
        if (e instanceof ToolInputError) return fail(-32602, e.message)
        // an error of the database (unknown database, a privilege): the tool's result, not the protocol's
        const message = e instanceof Error ? e.message : String(e)
        if ((e as { status?: number }).status === 401) throw e
        return ok({ content: [{ type: 'text', text: message }], isError: true })
      }
    }
    default:
      return fail(-32601, `Method not found: ${req.method}`)
  }
}
